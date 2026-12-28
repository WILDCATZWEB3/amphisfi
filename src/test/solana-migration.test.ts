import { describe, expect, test } from "bun:test";
import bs58 from "bs58";
import nacl from "tweetnacl";

import { identifySolanaDex, USDC_MINT, WRAPPED_SOL_MINT } from "../lib/chains/solana/config";
import {
  parseSolanaSwapFromParsedTx,
  type SolanaParsedTxLike,
} from "../lib/chains/solana/trades.server";
import { formatDefiLlamaCoinKey } from "../lib/prices/defillama.server";
import {
  isSolanaAddress,
  normalizeAddress,
  shortenAddress,
  verifySolanaMessageSignature,
} from "../lib/solana/address";

describe("Solana Base58 address helpers", () => {
  test("validates real Solana Base58 addresses and preserves exact case", () => {
    expect(isSolanaAddress(WRAPPED_SOL_MINT)).toBe(true);
    expect(isSolanaAddress(USDC_MINT)).toBe(true);
    expect(normalizeAddress(`  ${USDC_MINT}  `)).toBe(USDC_MINT);
    // Lowercasing a mixed-case Solana address must NOT pass validation
    expect(isSolanaAddress(USDC_MINT.toLowerCase())).toBe(false);
    // Reject EVM addresses and invalid strings
    expect(isSolanaAddress("0x0000000000000000000000000000000000000000")).toBe(false);
    expect(isSolanaAddress("not-a-solana-key")).toBe(false);
    expect(shortenAddress(USDC_MINT, 4)).toBe("EPjF...Dt1v");
  });
});

describe("Ed25519 Solana wallet message verification", () => {
  test("accepts valid Base58 and Base64 signatures and rejects tampered message or wrong key", () => {
    const kp = nacl.sign.keyPair();
    const other = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    const otherAddress = bs58.encode(other.publicKey);
    const message = [
      "Amphis wallet link",
      "",
      "Network: Solana Mainnet",
      `Wallet: ${address}`,
    ].join("\n");

    const sigBytes = nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey);
    const sigBase58 = bs58.encode(sigBytes);
    const sigBase64 = Buffer.from(sigBytes).toString("base64");

    expect(verifySolanaMessageSignature({ address, message, signature: sigBase58 })).toBe(true);
    expect(verifySolanaMessageSignature({ address, message, signature: sigBase64 })).toBe(true);
    expect(
      verifySolanaMessageSignature({
        address,
        message: message + " tampered",
        signature: sigBase58,
      }),
    ).toBe(false);
    expect(
      verifySolanaMessageSignature({
        address: otherAddress,
        message,
        signature: sigBase58,
      }),
    ).toBe(false);
  });
});

describe("Solana DEX attribution & swap balance-delta parser", () => {
  const wallet = bs58.encode(nacl.sign.keyPair().publicKey);
  const memeMint = bs58.encode(nacl.sign.keyPair().publicKey);

  const makeSwapTx = (
    programId: string,
    opts?: { inner?: boolean; failed?: boolean },
  ): SolanaParsedTxLike => ({
    slot: 310_000_000,
    blockTime: 1_760_000_000,
    transaction: {
      signatures: [bs58.encode(new Uint8Array(64).fill(7))],
      message: {
        accountKeys: [{ pubkey: wallet }, { pubkey: programId }],
        instructions: opts?.inner ? [] : [{ programId }],
      },
    },
    meta: {
      err: opts?.failed ? { InstructionError: [0, "Custom"] } : null,
      fee: 5_000,
      // Wallet spent 1 SOL (1_000_000_000 lamports) + 5_000 fee
      preBalances: [5_000_000_000, 1],
      postBalances: [3_999_995_000, 1],
      preTokenBalances: [],
      postTokenBalances: [
        {
          accountIndex: 2,
          mint: memeMint,
          owner: wallet,
          uiTokenAmount: { amount: "2500000000", decimals: 6 },
        },
      ],
      innerInstructions: opts?.inner ? [{ instructions: [{ programId }] }] : [],
    },
  });

  test("attributes Jupiter, Raydium, Pump.fun, Meteora, and Orca swaps with exact net deltas", () => {
    const cases: Array<[string, string]> = [
      ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", "jupiter"],
      ["675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", "raydium"],
      ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", "pumpfun"],
      ["LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", "meteora"],
      ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", "orca"],
    ];

    for (const [programId, expectedSlug] of cases) {
      const res = parseSolanaSwapFromParsedTx(makeSwapTx(programId), wallet);
      expect(res.classification).toBe("trade");
      if (res.classification === "trade") {
        expect(res.protocol).toBe(expectedSlug);
        expect(res.routerAddress).toBe(programId);
        expect(res.confidence).toBe("high");
        expect(res.direction).toBe("BUY");
        expect(res.soldMint).toBe(WRAPPED_SOL_MINT);
        expect(res.soldAmountRaw).toBe("1000000000"); // net of 5000 lamport tx fee
        expect(res.boughtMint).toBe(memeMint);
        expect(res.boughtAmountRaw).toBe("2500000000");
        expect(res.boughtDecimals).toBe(6);
      }
    }
  });

  test("ignores small ATA rent SOL delta on SPL-to-SPL swap", () => {
    const tx: SolanaParsedTxLike = {
      slot: 310_000_001,
      blockTime: 1_760_000_010,
      transaction: {
        signatures: [bs58.encode(new Uint8Array(64).fill(9))],
        message: {
          accountKeys: [{ pubkey: wallet }],
          instructions: [{ programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" }],
        },
      },
      meta: {
        err: null,
        fee: 5_000,
        // 0.00203928 SOL spent creating destination ATA + 5000 fee
        preBalances: [2_000_000_000],
        postBalances: [1_997_955_720],
        preTokenBalances: [
          {
            accountIndex: 1,
            mint: USDC_MINT,
            owner: wallet,
            uiTokenAmount: { amount: "500000000", decimals: 6 },
          },
        ],
        postTokenBalances: [
          {
            accountIndex: 1,
            mint: USDC_MINT,
            owner: wallet,
            uiTokenAmount: { amount: "0", decimals: 6 },
          },
          {
            accountIndex: 2,
            mint: memeMint,
            owner: wallet,
            uiTokenAmount: { amount: "1000000000", decimals: 6 },
          },
        ],
      },
    };
    const res = parseSolanaSwapFromParsedTx(tx, wallet);
    expect(res.classification).toBe("trade");
    if (res.classification === "trade") {
      expect(res.soldMint).toBe(USDC_MINT);
      expect(res.boughtMint).toBe(memeMint);
      expect(res.direction).toBe("BUY");
      expect(res.protocol).toBe("jupiter");
    }
  });

  test("marks failed transaction as unclassified and prioritizes Jupiter over inner AMM", () => {
    const failed = parseSolanaSwapFromParsedTx(
      makeSwapTx("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", { failed: true }),
      wallet,
    );
    expect(failed.classification).toBe("unclassified");

    const dex = identifySolanaDex([
      "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
      "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
    ]);
    expect(dex?.slug).toBe("jupiter");
  });
});

describe("DefiLlama Solana price key formatting", () => {
  test("formats solana:<mint> preserving Base58 case and maps native SOL to wSOL", () => {
    expect(formatDefiLlamaCoinKey(USDC_MINT)).toBe(`solana:${USDC_MINT}`);
    expect(formatDefiLlamaCoinKey("SOL")).toBe(`solana:${WRAPPED_SOL_MINT}`);
    expect(formatDefiLlamaCoinKey("native")).toBe(`solana:${WRAPPED_SOL_MINT}`);
  });
});
