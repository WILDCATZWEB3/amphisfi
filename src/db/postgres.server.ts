import postgres from "postgres";

const VALID_SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function hasDatabaseUrl(): boolean {
  return Boolean(process.env["DATABASE_URL"]?.trim());
}

export function getPgSchema(): string {
  const raw = (process.env["PG_SCHEMA"] ?? "amphis").trim();
  if (!VALID_SCHEMA_RE.test(raw)) {
    throw new Error(`Invalid PG_SCHEMA value: "${raw}"`);
  }
  return raw;
}

function shouldUseSsl(url: string): "require" | false {
  const lower = url.toLowerCase();
  if (lower.includes("sslmode=disable")) return false;
  if (
    lower.includes("sslmode=require") ||
    lower.includes("sslmode=verify-full") ||
    lower.includes("sslmode=verify-ca") ||
    lower.includes(".render.com")
  ) {
    return "require";
  }
  return false;
}

let _sql: ReturnType<typeof postgres> | undefined;
let _sqlUrl: string | undefined;
let _sqlSchema: string | undefined;

export function getPgSql(): ReturnType<typeof postgres> {
  const url = process.env["DATABASE_URL"]?.trim();
  if (!url) {
    throw new Error("Missing DATABASE_URL environment variable.");
  }
  const schema = getPgSchema();
  if (_sql && _sqlUrl === url && _sqlSchema === schema) {
    return _sql;
  }

  _sql = postgres(url, {
    ssl: shouldUseSsl(url),
    max: Number(process.env["PG_POOL_MAX"] ?? 5),
    idle_timeout: 20,
    connect_timeout: 15,
    prepare: false,
    onnotice: () => {},
    connection: {
      search_path: schema,
    },
  });
  _sqlUrl = url;
  _sqlSchema = schema;
  return _sql;
}

export async function closePgSql(): Promise<void> {
  if (_sql) {
    const s = _sql;
    _sql = undefined;
    _sqlUrl = undefined;
    _sqlSchema = undefined;
    await s.end({ timeout: 5 });
  }
}
