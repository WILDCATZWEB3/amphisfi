import { describe, expect, it } from "bun:test";

import { prepareMigrationSql, splitSqlStatements } from "@/db/migrate.server";

describe("Postgres migration SQL preparation", () => {
  it("splits dollar-quoted DO blocks and functions intact", () => {
    const sql = `
      CREATE TABLE public.foo (id int);
      DO $$ BEGIN PERFORM 1; END $$;
      CREATE POLICY "x" ON public.foo FOR SELECT USING (auth.uid() IS NOT NULL);
      ALTER TABLE public.foo ENABLE ROW LEVEL SECURITY;
      GRANT ALL ON public.foo TO service_role;
    `;
    const stmts = splitSqlStatements(sql);
    expect(stmts.length).toBe(5);
    const prepared = prepareMigrationSql(sql, "amphis");
    expect(prepared.length).toBe(2);
    expect(prepared[0]).toContain('"amphis".foo');
    expect(prepared[1]).toContain("DO $$");
  });

  it("rewrites regclass and search_path to target schema", () => {
    const sql = `
      CREATE OR REPLACE FUNCTION public.f() RETURNS void LANGUAGE sql SET search_path = public AS $$ SELECT 1; $$;
      SELECT 'public.protocol_contracts'::regclass;
    `;
    const prepared = prepareMigrationSql(sql, "amphis");
    expect(prepared[0]).toContain("SET search_path = amphis");
    expect(prepared[0]).toContain('"amphis".f');
    expect(prepared[1]).toContain("'amphis.protocol_contracts'::regclass");
  });
});
