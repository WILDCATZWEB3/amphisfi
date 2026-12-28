import { ensureMigrationsOnce } from "./migrate.server";
import { getPgSchema, getPgSql } from "./postgres.server";

type PgError = { message: string; code?: string; details?: string };
type QueryResult<T = any> = {
  data: T;
  error: PgError | null;
  count?: number | null;
};

type EmbeddedRelation = {
  table: string;
  columns: string[];
  kind: "belongsTo" | "hasMany";
  localKey: string;
  foreignKey: string;
};

const VALID_IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function quoteIdent(name: string): string {
  const trimmed = name.trim();
  if (!VALID_IDENT.test(trimmed)) {
    throw new Error(`Invalid SQL identifier: "${name}"`);
  }
  return `"${trimmed}"`;
}

// Known FK relationships used in embedded PostgREST .select() calls across Amphis
const RELATION_MAP: Record<string, Record<string, Omit<EmbeddedRelation, "table" | "columns">>> = {
  wallets: {
    profiles: { kind: "belongsTo", localKey: "profile_id", foreignKey: "id" },
  },
  wallet_transactions: {
    evm_transactions: { kind: "belongsTo", localKey: "transaction_id", foreignKey: "id" },
    wallets: { kind: "belongsTo", localKey: "wallet_id", foreignKey: "id" },
  },
  watchlists: {
    watchlist_items: { kind: "hasMany", localKey: "id", foreignKey: "watchlist_id" },
  },
  protocol_contracts: {
    protocols: { kind: "belongsTo", localKey: "protocol_id", foreignKey: "id" },
  },
  protocols: {
    protocol_contracts: { kind: "hasMany", localKey: "id", foreignKey: "protocol_id" },
  },
};

function parseSelectClause(
  baseTable: string,
  selectStr: string,
): { columns: string[]; embeds: EmbeddedRelation[] } {
  const trimmed = selectStr.trim();
  if (!trimmed || trimmed === "*") {
    return { columns: ["*"], embeds: [] };
  }

  const parts: string[] = [];
  let depth = 0;
  let buf = "";
  for (const ch of trimmed) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      if (buf.trim()) parts.push(buf.trim());
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());

  const columns: string[] = [];
  const embeds: EmbeddedRelation[] = [];

  for (const part of parts) {
    const embedMatch = part.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\((.*)\)$/s);
    if (embedMatch) {
      const relTable = embedMatch[1] ?? "";
      const innerCols = (embedMatch[2] ?? "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
      const spec = RELATION_MAP[baseTable]?.[relTable] ?? {
        kind: "belongsTo" as const,
        localKey: `${relTable.replace(/s$/, "")}_id`,
        foreignKey: "id",
      };
      embeds.push({
        table: relTable,
        columns: innerCols.length ? innerCols : ["*"],
        ...spec,
      });
    } else {
      columns.push(part);
    }
  }

  return { columns: columns.length ? columns : ["*"], embeds };
}

type FilterClause = {
  build: (params: unknown[]) => string;
};

type OrderClause = {
  column: string;
  ascending: boolean;
  nullsFirst?: boolean | undefined;
};

function parseOrExpr(expr: string, params: unknown[]): string {
  // Supports PostgREST syntax like: symbol.ilike.%foo%,name.ilike.%foo%
  const clauses: string[] = [];
  for (const item of expr.split(",")) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const firstDot = trimmed.indexOf(".");
    if (firstDot === -1) continue;
    const col = trimmed.slice(0, firstDot);
    const rest = trimmed.slice(firstDot + 1);
    const secondDot = rest.indexOf(".");
    if (secondDot === -1) continue;
    const op = rest.slice(0, secondDot).toLowerCase();
    const val = rest.slice(secondDot + 1);
    const qCol = quoteIdent(col);

    if (op === "eq") {
      params.push(val);
      clauses.push(`${qCol} = $${params.length}`);
    } else if (op === "neq") {
      params.push(val);
      clauses.push(`${qCol} <> $${params.length}`);
    } else if (op === "ilike") {
      params.push(val);
      clauses.push(`${qCol} ILIKE $${params.length}`);
    } else if (op === "like") {
      params.push(val);
      clauses.push(`${qCol} LIKE $${params.length}`);
    } else if (op === "gt") {
      params.push(val);
      clauses.push(`${qCol} > $${params.length}`);
    } else if (op === "gte") {
      params.push(val);
      clauses.push(`${qCol} >= $${params.length}`);
    } else if (op === "lt") {
      params.push(val);
      clauses.push(`${qCol} < $${params.length}`);
    } else if (op === "lte") {
      params.push(val);
      clauses.push(`${qCol} <= $${params.length}`);
    } else if (op === "is" && val.toLowerCase() === "null") {
      clauses.push(`${qCol} IS NULL`);
    }
  }
  return clauses.length ? `(${clauses.join(" OR ")})` : "TRUE";
}

function serializeValue(val: unknown): unknown {
  if (val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return val;
}

class PgQueryBuilder implements PromiseLike<QueryResult> {
  private readonly table: string;
  private mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private selectCols = "*";
  private wantsSelect = false;
  private countMode: "exact" | null = null;
  private headOnly = false;
  private payload: Record<string, unknown> | Record<string, unknown>[] | null = null;
  private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
  private filters: FilterClause[] = [];
  private orders: OrderClause[] = [];
  private limitVal: number | null = null;
  private offsetVal: number | null = null;
  private expectSingle: "single" | "maybeSingle" | null = null;

  constructor(table: string) {
    this.table = table;
  }

  select(columns = "*", options?: { count?: "exact" | "planned" | "estimated"; head?: boolean }) {
    this.selectCols = columns;
    this.wantsSelect = true;
    if (options?.count) this.countMode = "exact";
    if (options?.head) this.headOnly = true;
    return this;
  }

  insert(values: Record<string, unknown> | Record<string, unknown>[]) {
    this.mode = "insert";
    this.payload = values;
    return this;
  }

  update(values: Record<string, unknown>) {
    this.mode = "update";
    this.payload = values;
    return this;
  }

  upsert(
    values: Record<string, unknown> | Record<string, unknown>[],
    options?: { onConflict?: string; ignoreDuplicates?: boolean },
  ) {
    this.mode = "upsert";
    this.payload = values;
    this.upsertOpts = options ?? {};
    return this;
  }

  delete() {
    this.mode = "delete";
    return this;
  }

  eq(col: string, val: unknown) {
    this.filters.push({
      build: (params) => {
        params.push(serializeValue(val));
        return `${quoteIdent(col)} = $${params.length}`;
      },
    });
    return this;
  }

  neq(col: string, val: unknown) {
    this.filters.push({
      build: (params) => {
        params.push(serializeValue(val));
        return `${quoteIdent(col)} <> $${params.length}`;
      },
    });
    return this;
  }

  gt(col: string, val: unknown) {
    this.filters.push({
      build: (params) => {
        params.push(serializeValue(val));
        return `${quoteIdent(col)} > $${params.length}`;
      },
    });
    return this;
  }

  gte(col: string, val: unknown) {
    this.filters.push({
      build: (params) => {
        params.push(serializeValue(val));
        return `${quoteIdent(col)} >= $${params.length}`;
      },
    });
    return this;
  }

  lt(col: string, val: unknown) {
    this.filters.push({
      build: (params) => {
        params.push(serializeValue(val));
        return `${quoteIdent(col)} < $${params.length}`;
      },
    });
    return this;
  }

  lte(col: string, val: unknown) {
    this.filters.push({
      build: (params) => {
        params.push(serializeValue(val));
        return `${quoteIdent(col)} <= $${params.length}`;
      },
    });
    return this;
  }

  ilike(col: string, pattern: string) {
    this.filters.push({
      build: (params) => {
        params.push(pattern);
        return `${quoteIdent(col)} ILIKE $${params.length}`;
      },
    });
    return this;
  }

  like(col: string, pattern: string) {
    this.filters.push({
      build: (params) => {
        params.push(pattern);
        return `${quoteIdent(col)} LIKE $${params.length}`;
      },
    });
    return this;
  }

  is(col: string, val: null | boolean) {
    this.filters.push({
      build: () => {
        if (val === null) return `${quoteIdent(col)} IS NULL`;
        return `${quoteIdent(col)} IS ${val ? "TRUE" : "FALSE"}`;
      },
    });
    return this;
  }

  not(col: string, op: string, val: unknown) {
    this.filters.push({
      build: (params) => {
        if (op === "is" && val === null) return `${quoteIdent(col)} IS NOT NULL`;
        params.push(serializeValue(val));
        if (op === "eq") return `${quoteIdent(col)} <> $${params.length}`;
        return `NOT (${quoteIdent(col)} = $${params.length})`;
      },
    });
    return this;
  }

  in(col: string, values: unknown[]) {
    this.filters.push({
      build: (params) => {
        if (!values.length) return "FALSE";
        const placeholders = values.map((v) => {
          params.push(serializeValue(v));
          return `$${params.length}`;
        });
        return `${quoteIdent(col)} IN (${placeholders.join(", ")})`;
      },
    });
    return this;
  }

  or(expr: string) {
    this.filters.push({
      build: (params) => parseOrExpr(expr, params),
    });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) {
    this.orders.push({
      column: col,
      ascending: opts?.ascending ?? true,
      nullsFirst: opts?.nullsFirst,
    });
    return this;
  }

  limit(n: number) {
    this.limitVal = n;
    return this;
  }

  range(from: number, to: number) {
    this.offsetVal = Math.max(0, from);
    this.limitVal = Math.max(0, to - from + 1);
    return this;
  }

  single() {
    this.expectSingle = "single";
    return this;
  }

  maybeSingle() {
    this.expectSingle = "maybeSingle";
    return this;
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private buildWhere(params: unknown[]): string {
    if (!this.filters.length) return "";
    const parts = this.filters.map((f) => f.build(params));
    return ` WHERE ${parts.join(" AND ")}`;
  }

  private buildOrderLimit(): string {
    let sql = "";
    if (this.orders.length) {
      const ord = this.orders.map((o) => {
        const dir = o.ascending ? "ASC" : "DESC";
        const nulls =
          o.nullsFirst === true ? " NULLS FIRST" : o.nullsFirst === false ? " NULLS LAST" : "";
        return `${quoteIdent(o.column)} ${dir}${nulls}`;
      });
      sql += ` ORDER BY ${ord.join(", ")}`;
    }
    if (this.limitVal !== null) {
      sql += ` LIMIT ${Math.max(0, Math.floor(this.limitVal))}`;
    }
    if (this.offsetVal !== null) {
      sql += ` OFFSET ${Math.max(0, Math.floor(this.offsetVal))}`;
    }
    return sql;
  }

  private formatSelectCols(cols: string[], embeds: EmbeddedRelation[]): string {
    if (cols.includes("*")) return "*";
    const needed = new Set(cols);
    for (const e of embeds) {
      needed.add(e.localKey);
    }
    return [...needed].map(quoteIdent).join(", ");
  }

  private async hydrateEmbeds(
    rows: Record<string, unknown>[],
    embeds: EmbeddedRelation[],
    schema: string,
  ): Promise<void> {
    if (!rows.length || !embeds.length) return;
    const sql = getPgSql();

    for (const embed of embeds) {
      const keys = [...new Set(rows.map((r) => r[embed.localKey]).filter((v) => v != null))];
      if (!keys.length) {
        for (const r of rows) {
          r[embed.table] = embed.kind === "hasMany" ? [] : null;
        }
        continue;
      }

      const relCols = embed.columns.includes("*")
        ? "*"
        : [...new Set([...embed.columns, embed.foreignKey])].map(quoteIdent).join(", ");
      const placeholders = keys.map((_, idx) => `$${idx + 1}`).join(", ");
      const relRows = await sql.unsafe<Record<string, unknown>[]>(
        `SELECT ${relCols} FROM "${schema}".${quoteIdent(embed.table)} WHERE ${quoteIdent(embed.foreignKey)} IN (${placeholders})`,
        keys as never[],
      );

      if (embed.kind === "hasMany") {
        const grouped = new Map<unknown, Record<string, unknown>[]>();
        for (const rr of relRows) {
          const k = rr[embed.foreignKey];
          const list = grouped.get(k) ?? [];
          list.push(rr);
          grouped.set(k, list);
        }
        for (const r of rows) {
          r[embed.table] = grouped.get(r[embed.localKey]) ?? [];
        }
      } else {
        const byKey = new Map<unknown, Record<string, unknown>>();
        for (const rr of relRows) {
          byKey.set(rr[embed.foreignKey], rr);
        }
        for (const r of rows) {
          r[embed.table] = byKey.get(r[embed.localKey]) ?? null;
        }
      }
    }
  }

  private finalizeRows(rows: Record<string, unknown>[], count?: number | null): QueryResult {
    if (this.expectSingle === "single") {
      if (rows.length !== 1) {
        return {
          data: null,
          error: {
            message: rows.length === 0 ? "Row not found" : "Multiple rows returned for single()",
            code: "PGRST116",
          },
          count: count ?? null,
        };
      }
      return { data: rows[0], error: null, count: count ?? null };
    }
    if (this.expectSingle === "maybeSingle") {
      if (rows.length > 1) {
        return {
          data: null,
          error: {
            message: "Multiple rows returned for maybeSingle()",
            code: "PGRST116",
          },
          count: count ?? null,
        };
      }
      return { data: rows[0] ?? null, error: null, count: count ?? null };
    }
    return { data: this.headOnly ? null : rows, error: null, count: count ?? null };
  }

  private async execute(): Promise<QueryResult> {
    try {
      await ensureMigrationsOnce();
      const sql = getPgSql();
      const schema = getPgSchema();
      const fqTable = `"${schema}".${quoteIdent(this.table)}`;
      const { columns, embeds } = parseSelectClause(this.table, this.selectCols);

      if (this.mode === "select") {
        const params: unknown[] = [];
        const where = this.buildWhere(params);

        let exactCount: number | null = null;
        if (this.countMode === "exact") {
          const cntRows = await sql.unsafe<{ cnt: string }[]>(
            `SELECT count(*)::text AS cnt FROM ${fqTable}${where}`,
            params as never[],
          );
          exactCount = Number(cntRows[0]?.cnt ?? 0);
          if (this.headOnly) {
            return { data: null, error: null, count: exactCount };
          }
        }

        const sel = this.formatSelectCols(columns, embeds);
        const rows = await sql.unsafe<Record<string, unknown>[]>(
          `SELECT ${sel} FROM ${fqTable}${where}${this.buildOrderLimit()}`,
          params as never[],
        );
        await this.hydrateEmbeds(rows, embeds, schema);
        return this.finalizeRows(rows, exactCount);
      }

      if (this.mode === "insert" || this.mode === "upsert") {
        const rowList = Array.isArray(this.payload)
          ? this.payload
          : this.payload
            ? [this.payload]
            : [];
        if (!rowList.length) {
          return this.finalizeRows([], 0);
        }

        const colSet = new Set<string>();
        for (const r of rowList) {
          for (const k of Object.keys(r)) {
            if (r[k] !== undefined) colSet.add(k);
          }
        }
        const cols = [...colSet];
        const params: unknown[] = [];
        const valueTuples = rowList.map((r) => {
          const placeholders = cols.map((c) => {
            if (!(c in r) || r[c] === undefined) return "DEFAULT";
            params.push(serializeValue(r[c]));
            return `$${params.length}`;
          });
          return `(${placeholders.join(", ")})`;
        });

        let conflictSql = "";
        if (this.mode === "upsert") {
          const conflictCols = (this.upsertOpts.onConflict ?? "id")
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean);
          const quotedConflict = conflictCols.map(quoteIdent).join(", ");
          if (this.upsertOpts.ignoreDuplicates) {
            conflictSql = ` ON CONFLICT (${quotedConflict}) DO NOTHING`;
          } else {
            const updateCols = cols.filter((c) => !conflictCols.includes(c));
            if (updateCols.length) {
              const sets = updateCols.map(
                (c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`,
              );
              conflictSql = ` ON CONFLICT (${quotedConflict}) DO UPDATE SET ${sets.join(", ")}`;
            } else {
              conflictSql = ` ON CONFLICT (${quotedConflict}) DO NOTHING`;
            }
          }
        }

        const returning = this.wantsSelect
          ? ` RETURNING ${this.formatSelectCols(columns, embeds)}`
          : "";
        const rows = await sql.unsafe<Record<string, unknown>[]>(
          `INSERT INTO ${fqTable} (${cols.map(quoteIdent).join(", ")}) VALUES ${valueTuples.join(", ")}${conflictSql}${returning}`,
          params as never[],
        );
        if (this.wantsSelect) {
          await this.hydrateEmbeds(rows, embeds, schema);
          return this.finalizeRows(rows);
        }
        return { data: null, error: null };
      }

      if (this.mode === "update") {
        const vals = (this.payload ?? {}) as Record<string, unknown>;
        const entries = Object.entries(vals).filter(([, v]) => v !== undefined);
        if (!entries.length) {
          return this.finalizeRows([]);
        }
        const params: unknown[] = [];
        const sets = entries.map(([k, v]) => {
          params.push(serializeValue(v));
          return `${quoteIdent(k)} = $${params.length}`;
        });
        const where = this.buildWhere(params);
        const returning = this.wantsSelect
          ? ` RETURNING ${this.formatSelectCols(columns, embeds)}`
          : "";
        const rows = await sql.unsafe<Record<string, unknown>[]>(
          `UPDATE ${fqTable} SET ${sets.join(", ")}${where}${returning}`,
          params as never[],
        );
        if (this.wantsSelect) {
          await this.hydrateEmbeds(rows, embeds, schema);
          return this.finalizeRows(rows);
        }
        return { data: null, error: null };
      }

      if (this.mode === "delete") {
        const params: unknown[] = [];
        const where = this.buildWhere(params);
        const returning = this.wantsSelect
          ? ` RETURNING ${this.formatSelectCols(columns, embeds)}`
          : "";
        const rows = await sql.unsafe<Record<string, unknown>[]>(
          `DELETE FROM ${fqTable}${where}${returning}`,
          params as never[],
        );
        if (this.wantsSelect) {
          await this.hydrateEmbeds(rows, embeds, schema);
          return this.finalizeRows(rows);
        }
        return { data: null, error: null };
      }

      return { data: null, error: { message: `Unsupported query mode: ${this.mode}` } };
    } catch (err: any) {
      return {
        data: null,
        error: {
          message: err?.message ?? String(err),
          code: err?.code,
          details: err?.detail,
        },
      };
    }
  }
}

export function createPgCompatClient(authOverride?: unknown) {
  return {
    from(table: string) {
      return new PgQueryBuilder(table);
    },
    async rpc(fnName: string, args: Record<string, unknown> = {}): Promise<QueryResult> {
      try {
        await ensureMigrationsOnce();
        const sql = getPgSql();
        const schema = getPgSchema();
        const entries = Object.entries(args);
        const params: unknown[] = [];
        const namedArgs = entries.map(([k, v]) => {
          params.push(serializeValue(v));
          return `${quoteIdent(k)} => $${params.length}`;
        });
        const rows = await sql.unsafe<Record<string, unknown>[]>(
          `SELECT * FROM "${schema}".${quoteIdent(fnName)}(${namedArgs.join(", ")})`,
          params as never[],
        );
        // Postgres RETURNS table_row yields a single row with all NULLs if nothing was found
        if (rows.length === 1 && rows[0] && Object.values(rows[0]).every((v) => v === null)) {
          return { data: null, error: null };
        }
        return { data: rows.length === 1 ? rows[0] : rows, error: null };
      } catch (err: any) {
        return {
          data: null,
          error: {
            message: err?.message ?? String(err),
            code: err?.code,
            details: err?.detail,
          },
        };
      }
    },
    auth: authOverride ?? {
      admin: {
        async getUserById(_id: string) {
          return { data: { user: null }, error: null };
        },
        async deleteUser(_id: string) {
          return { data: { user: null }, error: null };
        },
      },
    },
  };
}
