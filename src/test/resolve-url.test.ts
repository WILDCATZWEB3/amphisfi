import { describe, expect, test } from "bun:test";

import {
  describeRpcConfig,
  publicSolanaRpcFallback,
  resolveSolanaRpcUrl,
} from "../lib/rpc/resolve-url";

describe("resolveSolanaRpcUrl", () => {
  test("passes through https urls", () => {
    const u = "https://mainnet.helius-rpc.com/?api-key=secret12345678901234";
    expect(resolveSolanaRpcUrl(u)).toBe(u);
    const d = describeRpcConfig(u);
    expect(d.configured).toBe(true);
    expect(d.mode).toBe("full_url");
    expect(d.host).toBe("mainnet.helius-rpc.com");
    expect(JSON.stringify(d)).not.toContain("secret");
  });

  test("builds Helius mainnet url from bare api key without exposing it in describe", () => {
    const key = "abcDEF1234567890_xyz-key";
    expect(resolveSolanaRpcUrl(key)).toBe(`https://mainnet.helius-rpc.com/?api-key=${key}`);
    const d = describeRpcConfig(key);
    expect(d.configured).toBe(true);
    expect(d.mode).toBe("helius_key");
    expect(d.host).toBe("mainnet.helius-rpc.com");
    expect(JSON.stringify(d)).not.toContain(key);
  });

  test("rejects empty / junk and exposes public mainnet fallback", () => {
    expect(resolveSolanaRpcUrl("")).toBeNull();
    expect(resolveSolanaRpcUrl("   ")).toBeNull();
    expect(resolveSolanaRpcUrl("not a key with spaces")).toBeNull();
    expect(describeRpcConfig("").mode).toBe("missing");
    expect(describeRpcConfig("bad value").mode).toBe("invalid");
    expect(publicSolanaRpcFallback()).toBe("https://api.mainnet-beta.solana.com");
  });
});
