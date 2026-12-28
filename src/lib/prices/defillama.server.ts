/**
 * Historical & current USD prices from DefiLlama for Solana Mainnet (server-only).
 * Every historical lookup, including misses, is cached in evm_price_snapshots with chain='solana'.
 * Missing prices stay null — never guessed.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { WRAPPED_SOL_MINT } from "@/lib/chains/solana/config";

export const DEFILLAMA_CHAIN_SLUG = "solana";
const SOURCE = "defillama";

/** Format a Solana token mint as a DefiLlama coins API key (preserves Base58 case). */
export function formatDefiLlamaCoinKey(mint: string): string {
  const trimmed = mint.trim();
  const resolved =
    !trimmed || trimmed === "SOL" || trimmed === "native" ? WRAPPED_SOL_MINT : trimmed;
  return `${DEFILLAMA_CHAIN_SLUG}:${resolved}`;
}

/** Prices for `tokens` at unix timestamp `ts` (seconds). Missing prices return null. */
export async function historicalPrices(
  tokens: string[],
  ts: number,
): Promise<Map<string, { price: number | null; observedTs: number | null }>> {
  const unique = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))];
  const out = new Map<string, { price: number | null; observedTs: number | null }>();
  if (!unique.length) return out;

  const { data: cached } = await supabaseAdmin
    .from("evm_price_snapshots")
    .select("token,price_usd,observed_ts")
    .eq("chain", DEFILLAMA_CHAIN_SLUG)
    .eq("requested_ts", ts)
    .in("token", unique);

  for (const c of cached ?? []) {
    out.set(c.token, {
      price: c.price_usd === null ? null : Number(c.price_usd),
      observedTs: c.observed_ts,
    });
  }

  const missing = unique.filter((t) => !out.has(t));
  if (!missing.length) return out;

  const coins = missing.map((t) => formatDefiLlamaCoinKey(t)).join(",");
  const res = await fetch(`https://coins.llama.fi/prices/historical/${ts}/${coins}?searchWidth=2h`);
  if (!res.ok) throw new Error(`Price feed unavailable (${res.status})`);
  const body = (await res.json()) as {
    coins?: Record<string, { price: number; timestamp: number }>;
  };

  const rows = missing.map((t) => {
    const key = formatDefiLlamaCoinKey(t);
    const hit = body.coins?.[key];
    const p =
      hit && Number.isFinite(hit.price)
        ? { price: hit.price, observedTs: hit.timestamp }
        : { price: null, observedTs: null };
    out.set(t, p);
    return {
      chain: DEFILLAMA_CHAIN_SLUG,
      token: t,
      requested_ts: ts,
      price_usd: p.price,
      observed_ts: p.observedTs,
      status: p.price === null ? "missing" : "ok",
      source: SOURCE,
    };
  });

  await supabaseAdmin
    .from("evm_price_snapshots")
    .upsert(rows, { onConflict: "chain,token,requested_ts", ignoreDuplicates: true });
  return out;
}

/** Current USD prices (not cached; used only for open-position valuation). Missing stay null. */
export async function currentPrices(tokens: string[]): Promise<Map<string, number | null>> {
  const unique = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))];
  const out = new Map<string, number | null>(unique.map((t) => [t, null]));
  if (!unique.length) return out;

  try {
    const coins = unique.map((t) => formatDefiLlamaCoinKey(t)).join(",");
    const res = await fetch(`https://coins.llama.fi/prices/current/${coins}?searchWidth=4h`);
    if (!res.ok) return out;
    const body = (await res.json()) as { coins?: Record<string, { price: number }> };
    for (const t of unique) {
      const hit = body.coins?.[formatDefiLlamaCoinKey(t)];
      if (hit && Number.isFinite(hit.price)) out.set(t, hit.price);
    }
  } catch {
    return out;
  }
  return out;
}
