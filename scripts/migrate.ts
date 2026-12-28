import { closePgSql, getPgSchema, getPgSql } from "../src/db/postgres.server";
import { ensureMigrations } from "../src/db/migrate.server";

async function main() {
  const result = await ensureMigrations();
  console.log(`Schema: ${result.schema}`);
  console.log(`Applied (${result.applied.length}): ${result.applied.join(", ") || "(none)"}`);
  console.log(`Already applied (${result.skipped.length})`);

  const sql = getPgSql();
  const schema = getPgSchema();

  const [walletDefault] = await sql.unsafe<{ column_default: string | null }[]>(
    `SELECT column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'wallets' AND column_name = 'chain'`,
    [schema],
  );
  const protocols = await sql.unsafe<{ slug: string; name: string; chain_id: number }[]>(
    `SELECT slug, name, chain_id FROM "${schema}".protocols ORDER BY name ASC`,
  );
  const contracts = await sql.unsafe<{ cnt: string }[]>(
    `SELECT count(*)::text AS cnt FROM "${schema}".protocol_contracts WHERE chain_id = 101`,
  );

  console.log(`wallets.chain default: ${walletDefault?.column_default ?? "(none)"}`);
  console.log(`protocols (${protocols.length}):`);
  for (const p of protocols) {
    console.log(`  - ${p.name} (${p.slug}, chain_id=${p.chain_id})`);
  }
  console.log(`protocol_contracts (chain_id=101): ${contracts[0]?.cnt ?? "0"}`);
}

main()
  .catch((err) => {
    console.error("[migrate] Failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePgSql();
  });
