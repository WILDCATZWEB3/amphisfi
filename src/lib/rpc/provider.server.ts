/**
 * Server-only Solana Mainnet RPC provider.
 * Prefers SOLANA_RPC_URL (Helius, QuickNode, Triton, or custom Mainnet RPC).
 * Falls back to the public Solana Mainnet RPC with retry/backoff on HTTP 429.
 * Never expose keys or this module to the client bundle.
 */
import { Connection, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";

import {
  describeRpcConfig,
  publicSolanaRpcFallback,
  resolveSolanaRpcUrl,
} from "@/lib/rpc/resolve-url";
import { isSolanaAddress } from "@/lib/solana/address";

export type RpcProviderId = "configured_rpc" | "public_fallback";

export type SolBalanceResult =
  | {
      available: true;
      balanceLamports: string;
      balanceSol: string;
      provider: RpcProviderId;
    }
  | {
      available: false;
      reason: string;
      provider: RpcProviderId | null;
    };

function primaryUrl(): string | null {
  return resolveSolanaRpcUrl(process.env["SOLANA_RPC_URL"]);
}

function fallbackUrl(): string {
  return publicSolanaRpcFallback();
}

export function createSolanaConnection(url: string): Connection {
  return new Connection(url, {
    commitment: "confirmed",
    confirmTransactionInitialTimeout: 15_000,
  });
}

/** Ordered providers: configured Mainnet RPC first, then public fallback. */
export function listRpcEndpoints(): Array<{ id: RpcProviderId; url: string }> {
  const out: Array<{ id: RpcProviderId; url: string }> = [];
  const primary = primaryUrl();
  if (primary) out.push({ id: "configured_rpc", url: primary });
  out.push({ id: "public_fallback", url: fallbackUrl() });
  return out;
}

export async function withRpcRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
  baseDelayMs = 350,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = /429|too many requests|rate.?limit|timeout|ECONNRESET|503|502/i.test(msg);
      if (!retryable || i === attempts - 1) throw err;
      const delay = baseDelayMs * 2 ** i + Math.floor(Math.random() * 150);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

export async function getNativeSolBalance(address: string): Promise<SolBalanceResult> {
  if (!isSolanaAddress(address)) {
    return { available: false, reason: "Invalid Solana address.", provider: null };
  }

  const pubkey = new PublicKey(address.trim());
  const endpoints = listRpcEndpoints();
  let lastError = "No Solana RPC endpoint available.";

  for (const ep of endpoints) {
    try {
      const connection = createSolanaConnection(ep.url);
      const lamports = await withRpcRetry(() => connection.getBalance(pubkey, "confirmed"), 2);
      const sol = (Number(lamports) / LAMPORTS_PER_SOL).toString();
      return {
        available: true,
        balanceLamports: String(lamports),
        balanceSol: sol,
        provider: ep.id,
      };
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }

  return {
    available: false,
    reason: `Solana RPC unavailable: ${lastError.slice(0, 140)}`,
    provider: null,
  };
}

export async function getLatestSlot(): Promise<
  { ok: true; slot: number; provider: RpcProviderId } | { ok: false; reason: string }
> {
  const endpoints = listRpcEndpoints();
  let lastError = "No Solana RPC endpoint available.";
  for (const ep of endpoints) {
    try {
      const connection = createSolanaConnection(ep.url);
      const slot = Number(await withRpcRetry(() => connection.getSlot("confirmed"), 2));
      return { ok: true, slot, provider: ep.id };
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: false, reason: lastError.slice(0, 140) };
}

/** Health-check helper returning the latest Solana slot as blockNumber. */
export async function getLatestBlockNumber(): Promise<
  { ok: true; blockNumber: number; provider: RpcProviderId } | { ok: false; reason: string }
> {
  const res = await getLatestSlot();
  if (!res.ok) return res;
  return { ok: true, blockNumber: res.slot, provider: res.provider };
}

export function rpcConfigStatus() {
  const info = describeRpcConfig(process.env["SOLANA_RPC_URL"]);
  return {
    ...info,
    chain: "solana-mainnet",
    fallbackHost: new URL(fallbackUrl()).host,
  };
}
