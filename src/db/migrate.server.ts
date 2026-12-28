import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { getPgSchema, getPgSql } from "./postgres.server";

const ADVISORY_LOCK_KEY = 8842101;

/**
 * Splits a SQL script into top-level statements while respecting
 * single-quoted strings, double-quoted identifiers, line/block comments,
 * and dollar-quoted blocks ($$...$$ or $tag$...$tag$).
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : "";

    // Line comment
    if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i);
      if (nl === -1) {
        current += sql.slice(i);
        break;
      }
      current += sql.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) {
        current += sql.slice(i);
        break;
      }
      current += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      current += ch;
      i++;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          current += "''";
          i += 2;
        } else if (sql[i] === "'") {
          current += "'";
          i++;
          break;
        } else {
          current += sql[i];
          i++;
        }
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      current += ch;
      i++;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          current += '""';
          i += 2;
        } else if (sql[i] === '"') {
          current += '"';
          i++;
          break;
        } else {
          current += sql[i];
          i++;
        }
      }
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$)
    if (ch === "$") {
      const rest = sql.slice(i);
      const tagMatch = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) {
          current += rest;
          break;
        }
        current += sql.slice(i, end + tag.length);
        i = end + tag.length;
        continue;
      }
    }

    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed) out.push(trimmed);
      current = "";
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  const tail = current.trim();
  if (tail) out.push(tail);
  return out;
}

function stripLeadingComments(stmt: string): string {
  let s = stmt.trim();
  while (s.startsWith("--") || s.startsWith("/*")) {
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1).trim();
    } else {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2).trim();
    }
  }
  return s;
}

function isSupabaseOnlyStatement(stmt: string): boolean {
  const clean = stripLeadingComments(stmt);
  if (!clean) return true;
  if (/^ALTER\s+TABLE\s+[\s\S]+?\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(clean)) {
    return true;
  }
  if (/^(CREATE|DROP)\s+POLICY\b/i.test(clean)) {
    return true;
  }
  if (/^(GRANT|REVOKE)\b[\s\S]+\b(anon|authenticated|service_role)\b/i.test(clean)) {
    return true;
  }
  if (/^REVOKE\s+ALL\s+ON\s+FUNCTION\b/i.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Adapts a Drizzle/Supabase migration file to run cleanly inside an isolated
 * schema on standard PostgreSQL (e.g. Render Postgres 17) without touching public.
 */
export function prepareMigrationSql(rawSql: string, schema: string): string[] {
  const stmts = splitSqlStatements(rawSql);
  const prepared: string[] = [];

  for (const stmt of stmts) {
    if (isSupabaseOnlyStatement(stmt)) continue;

    let rewritten = stmt
      .replace(/\bSET\s+search_path\s*=\s*public\b/gi, `SET search_path = ${schema}`)
      .replace(/'public\./g, `'${schema}.`)
      .replace(/\bpublic\./g, `"${schema}".`)
      .replace(/\bauth\.uid\(\)/gi, "NULL::uuid");

    if (stripLeadingComments(rewritten)) {
      prepared.push(rewritten);
    }
  }

  return prepared;
}

function getMigrationsDir(): string {
  return resolve(process.cwd(), "drizzle", "migrations");
}

let _migrationsPromise: Promise<void> | undefined;
let _migrationsSchema: string | undefined;

export async function ensureMigrations(): Promise<{
  schema: string;
  applied: string[];
  skipped: string[];
}> {
  const schema = getPgSchema();
  const sql = getPgSql();
  const dir = getMigrationsDir();

  const files = readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();

  const applied: string[] = [];
  const skipped: string[] = [];

  await sql.begin(async (tx) => {
    await tx.unsafe(`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_KEY})`);
    await tx.unsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await tx.unsafe(`SET LOCAL search_path TO "${schema}"`);
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS "${schema}"._amphis_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existing = await tx.unsafe<{ name: string }[]>(
      `SELECT name FROM "${schema}"._amphis_migrations`,
    );
    const done = new Set(existing.map((r) => r.name));

    for (const file of files) {
      if (done.has(file)) {
        skipped.push(file);
        continue;
      }

      const raw = readFileSync(resolve(dir, file), "utf8");
      const statements = prepareMigrationSql(raw, schema);
      for (const stmt of statements) {
        await tx.unsafe(stmt);
      }
      await tx.unsafe(`INSERT INTO "${schema}"._amphis_migrations (name) VALUES ($1)`, [file]);
      applied.push(file);
    }
  });

  return { schema, applied, skipped };
}

/**
 * Ensures migrations have run once per process + schema.
 */
export function ensureMigrationsOnce(): Promise<void> {
  const schema = getPgSchema();
  if (_migrationsPromise && _migrationsSchema === schema) {
    return _migrationsPromise;
  }
  _migrationsSchema = schema;
  _migrationsPromise = ensureMigrations()
    .then((res) => {
      if (res.applied.length > 0) {
        console.log(
          `[Postgres] Applied ${res.applied.length} migration(s) to schema "${res.schema}": ${res.applied.join(", ")}`,
        );
      }
    })
    .catch((err) => {
      _migrationsPromise = undefined;
      throw err;
    });
  return _migrationsPromise;
}
