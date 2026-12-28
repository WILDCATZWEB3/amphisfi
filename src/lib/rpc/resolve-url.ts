/**
 * Resolve SOLANA_RPC_URL env to a usable HTTPS endpoint.
 * Accepts a full HTTPS URL (Helius, QuickNode, Triton, Alchemy, custom) or a bare Helius API key.
 * Never log the raw value.
 */
const HELIUS_MAINNET_PREFIX = "https://mainnet.helius-rpc.com/?api-key=";
const PUBLIC_FALLBACK = "https://api.mainnet-beta.solana.com";

export function isLikelyApiKey(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (/^https?:\/\//i.test(v)) return false;
  // UUID or alphanumeric API key; reject whitespace/path junk.
  return /^[A-Za-z0-9_-]{16,128}$/.test(v);
}

export function resolveSolanaRpcUrl(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) {
    try {
      new URL(v);
      return v;
    } catch {
      return null;
    }
  }
  if (isLikelyApiKey(v)) return `${HELIUS_MAINNET_PREFIX}${v}`;
  return null;
}

export function publicSolanaRpcFallback(): string {
  return PUBLIC_FALLBACK;
}

/** Safe summary for health checks — never includes keys or query params. */
export function describeRpcConfig(raw: string | null | undefined): {
  configured: boolean;
  mode: "full_url" | "helius_key" | "missing" | "invalid";
  host: string | null;
} {
  const v = raw?.trim();
  if (!v) return { configured: false, mode: "missing", host: null };
  if (/^https?:\/\//i.test(v)) {
    try {
      return { configured: true, mode: "full_url", host: new URL(v).host };
    } catch {
      return { configured: false, mode: "invalid", host: null };
    }
  }
  if (isLikelyApiKey(v)) {
    return { configured: true, mode: "helius_key", host: "mainnet.helius-rpc.com" };
  }
  return { configured: false, mode: "invalid", host: null };
}
