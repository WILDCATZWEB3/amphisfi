/**
 * Solana Mainnet configuration (client-safe; no secrets).
 * The browser only sees the public RPC; server indexing reads SOLANA_RPC_URL.
 */

export const CHAIN_KEY = "solana" as const;
export const SOLANA_CHAIN_ID = 101;
export const SOLANA_NETWORK_LABEL = "Solana Mainnet";
export const SOLANA_PUBLIC_RPC =
  (import.meta.env["VITE_SOLANA_RPC_URL"] as string | undefined) ||
  "https://api.mainnet-beta.solana.com";
export const SOLANA_EXPLORER = "https://solscan.io";
export const SOLANA_NATIVE_EXPLORER = "https://explorer.solana.com";

export function solscanAccountUrl(address: string): string {
  return `${SOLANA_EXPLORER}/account/${address}`;
}

export function solscanTxUrl(signature: string): string {
  return `${SOLANA_EXPLORER}/tx/${signature}`;
}

export function solscanTokenUrl(mint: string): string {
  return `${SOLANA_EXPLORER}/token/${mint}`;
}

/** Canonical mint addresses on Solana Mainnet (case-sensitive Base58). */
export const WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112";
export const NATIVE_SOL_MINT = WRAPPED_SOL_MINT;
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

export const QUOTE_MINTS = new Set<string>([WRAPPED_SOL_MINT, USDC_MINT, USDT_MINT]);

export const KNOWN_SOLANA_TOKENS: Record<
  string,
  { symbol: string; name: string; decimals: number }
> = {
  [WRAPPED_SOL_MINT]: { symbol: "SOL", name: "Solana", decimals: 9 },
  [USDC_MINT]: { symbol: "USDC", name: "USD Coin", decimals: 6 },
  [USDT_MINT]: { symbol: "USDT", name: "Tether USD", decimals: 6 },
};

export type SolanaDexInfo = {
  slug: string;
  name: string;
  role: string;
  programId: string;
};

/**
 * Verified Solana Mainnet DEX & launchpad program IDs.
 * Priority order: aggregators (Jupiter) first when present in a routed swap,
 * followed by direct AMM / bonding curve programs.
 */
export const SOLANA_DEX_PROGRAMS: readonly SolanaDexInfo[] = [
  {
    slug: "jupiter",
    name: "Jupiter",
    role: "aggregator_v6",
    programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  },
  {
    slug: "raydium",
    name: "Raydium",
    role: "amm_v4",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
  },
  {
    slug: "raydium",
    name: "Raydium",
    role: "cpmm",
    programId: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
  },
  {
    slug: "raydium",
    name: "Raydium",
    role: "clmm",
    programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
  },
  {
    slug: "pumpfun",
    name: "Pump.fun",
    role: "bonding_curve",
    programId: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  },
  {
    slug: "pumpfun",
    name: "Pump.fun",
    role: "pumpswap_amm",
    programId: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  },
  {
    slug: "meteora",
    name: "Meteora",
    role: "dlmm",
    programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
  },
  {
    slug: "meteora",
    name: "Meteora",
    role: "dynamic_amm",
    programId: "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB",
  },
  {
    slug: "meteora",
    name: "Meteora",
    role: "damm_v2",
    programId: "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
  },
  {
    slug: "orca",
    name: "Orca Whirlpool",
    role: "whirlpool",
    programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
  },
] as const;

const DEX_BY_PROGRAM = new Map<string, SolanaDexInfo>(
  SOLANA_DEX_PROGRAMS.map((p) => [p.programId, p]),
);

/**
 * Identify the primary Solana DEX protocol from a set of invoked program IDs.
 * If Jupiter routed the swap, returns Jupiter; otherwise returns the first matched DEX.
 */
export function identifySolanaDex(programIds: Iterable<string>): SolanaDexInfo | null {
  const seen = new Set<string>();
  for (const id of programIds) {
    if (id) seen.add(id.trim());
  }
  for (const entry of SOLANA_DEX_PROGRAMS) {
    if (seen.has(entry.programId)) return entry;
  }
  return null;
}

export function lookupSolanaDexByProgramId(programId: string): SolanaDexInfo | null {
  return DEX_BY_PROGRAM.get(programId.trim()) ?? null;
}
