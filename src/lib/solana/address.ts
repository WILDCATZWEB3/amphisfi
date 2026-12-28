import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BASE58_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

/** Strict Solana Mainnet Base58 public key check (case-sensitive, 32 bytes). */
export function isSolanaAddress(value: string): boolean {
  const trimmed = value.trim();
  if (!BASE58_RE.test(trimmed)) return false;
  try {
    const bytes = bs58.decode(trimmed);
    if (bytes.length !== 32) return false;
    return new PublicKey(bytes).toBase58() === trimmed;
  } catch {
    return false;
  }
}

/** Strict Solana transaction signature check (Base58, 64 bytes). */
export function isSolanaSignature(value: string): boolean {
  const trimmed = value.trim();
  if (!BASE58_SIG_RE.test(trimmed)) return false;
  try {
    return bs58.decode(trimmed).length === 64;
  } catch {
    return false;
  }
}

/**
 * Canonical Solana address form for storage, lookups, and uniqueness.
 * Solana addresses are case-sensitive Base58 — NEVER lowercase them.
 */
export function normalizeAddress(value: string): string {
  return value.trim();
}

export function shortenAddress(address: string, chars = 4): string {
  const trimmed = address.trim();
  if (trimmed.length <= chars * 2 + 3) return trimmed;
  return `${trimmed.slice(0, chars)}...${trimmed.slice(-chars)}`;
}

/** Decode an Ed25519 signature encoded as Base58, Base64, or 128-char hex. */
export function decodeSignatureBytes(signature: string): Uint8Array | null {
  const trimmed = signature.trim();
  if (!trimmed) return null;

  // 1. Base58 (standard Solana wallet encoding)
  if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(trimmed)) {
    try {
      const bytes = bs58.decode(trimmed);
      if (bytes.length === 64) return bytes;
    } catch {
      // fall through
    }
  }

  // 2. Hex (optional 0x prefix)
  const hex = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]{128}$/.test(hex)) {
    const out = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  // 3. Base64
  try {
    const bin = atob(trimmed);
    if (bin.length === 64) {
      const out = new Uint8Array(64);
      for (let i = 0; i < 64; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
  } catch {
    // invalid base64
  }

  return null;
}

/** Verify an Ed25519 detached signature over a UTF-8 message for a Solana public key. */
export function verifySolanaMessageSignature(input: {
  address: string;
  message: string;
  signature: string;
}): boolean {
  if (!isSolanaAddress(input.address)) return false;
  const sigBytes = decodeSignatureBytes(input.signature);
  if (!sigBytes || sigBytes.length !== 64) return false;
  try {
    const pubkeyBytes = bs58.decode(input.address.trim());
    if (pubkeyBytes.length !== 32) return false;
    const msgBytes = new TextEncoder().encode(input.message);
    return nacl.sign.detached.verify(msgBytes, sigBytes, pubkeyBytes);
  } catch {
    return false;
  }
}
