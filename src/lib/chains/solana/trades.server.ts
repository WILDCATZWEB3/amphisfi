/**
 * Solana Mainnet swap detection (server-only).
 * Computes exact per-wallet native SOL (net of fee) and SPL token deltas,
 * collapses wrapped/native SOL into WRAPPED_SOL_MINT, attributes DEX protocols
 * from invoked program IDs (Jupiter, Raydium, Pump.fun, Meteora, Orca),
 * and feeds normalized trades into the FIFO PnL and reputation engine.
 */
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  CHAIN_KEY,
  identifySolanaDex,
  KNOWN_SOLANA_TOKENS,
  QUOTE_MINTS,
  WRAPPED_SOL_MINT,
} from "./config";

export const PARSER_VERSION = 3;
export const NATIVE = WRAPPED_SOL_MINT;

/** Ignore tiny SOL rent deltas (<= 0.003 SOL) when a swap already has 2+ SPL token legs (e.g. ATA creation). */
const ATA_RENT_NOISE_LAMPORTS = 3_000_000n;

export type ParsedTxAccountKey = string | { pubkey: string | { toBase58(): string } };

export type ParsedTxTokenBalance = {
  accountIndex: number;
  mint: string;
  owner?: string | null;
  uiTokenAmount: {
    amount: string;
    decimals: number;
  };
};

export type ParsedTxInstruction = {
  programId: string | { toBase58(): string };
};

export type SolanaParsedTxLike = {
  slot: number;
  blockTime?: number | null;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: ParsedTxAccountKey[];
      instructions: ParsedTxInstruction[];
    };
  };
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: ParsedTxTokenBalance[] | null;
    postTokenBalances?: ParsedTxTokenBalance[] | null;
    innerInstructions?: Array<{ instructions: ParsedTxInstruction[] }> | null;
    computeUnitsConsumed?: number;
    logMessages?: string[] | null;
  } | null;
};

export type ParsedSolanaTradeResult =
  | {
      classification: "trade";
      soldMint: string;
      soldAmountRaw: string;
      soldDecimals: number | null;
      boughtMint: string;
      boughtAmountRaw: string;
      boughtDecimals: number | null;
      direction: "BUY" | "SELL" | "SWAP";
      protocol: string | null;
      routerAddress: string | null;
      confidence: "high" | "medium";
      detectionSource: string;
      feeLamports: string;
      invokedPrograms: string[];
      deltas: Array<{ mint: string; deltaRaw: bigint; decimals: number | null }>;
    }
  | {
      classification: "transfer" | "unclassified";
      protocol: string | null;
      routerAddress: string | null;
      feeLamports: string;
      invokedPrograms: string[];
      deltas: Array<{ mint: string; deltaRaw: bigint; decimals: number | null }>;
    };

function keyToString(key: ParsedTxAccountKey): string {
  if (typeof key === "string") return key;
  return typeof key.pubkey === "string" ? key.pubkey : key.pubkey.toBase58();
}

function programIdToString(pid: string | { toBase58(): string }): string {
  return typeof pid === "string" ? pid : pid.toBase58();
}

/**
 * Extract all invoked program IDs from top-level and inner instructions.
 */
export function extractInvokedProgramIds(tx: SolanaParsedTxLike): string[] {
  const ids = new Set<string>();
  for (const ix of tx.transaction.message.instructions ?? []) {
    if (ix?.programId) ids.add(programIdToString(ix.programId));
  }
  for (const group of tx.meta?.innerInstructions ?? []) {
    for (const ix of group.instructions ?? []) {
      if (ix?.programId) ids.add(programIdToString(ix.programId));
    }
  }
  return [...ids];
}

/**
 * Pure parser: compute a wallet's exact SOL + SPL balance deltas from a parsed Solana transaction
 * and classify it as a DEX trade, simple transfer, or unclassified transaction.
 */
export function parseSolanaSwapFromParsedTx(
  tx: SolanaParsedTxLike,
  walletAddress: string,
): ParsedSolanaTradeResult {
  const wallet = walletAddress.trim();
  const invokedPrograms = extractInvokedProgramIds(tx);
  const dex = identifySolanaDex(invokedPrograms);
  const feeLamports = String(tx.meta?.fee ?? 0);

  if (!tx.meta || tx.meta.err) {
    return {
      classification: "unclassified",
      protocol: dex?.slug ?? null,
      routerAddress: dex?.programId ?? null,
      feeLamports,
      invokedPrograms,
      deltas: [],
    };
  }

  const accountKeys = (tx.transaction.message.accountKeys ?? []).map(keyToString);
  const walletIdx = accountKeys.indexOf(wallet);

  const decimalsMap = new Map<string, number>();
  for (const [mint, info] of Object.entries(KNOWN_SOLANA_TOKENS)) {
    decimalsMap.set(mint, info.decimals);
  }

  // 1. Native SOL delta (excluding tx fee when wallet is fee payer at index 0)
  let nativeSolDelta = 0n;
  if (walletIdx >= 0) {
    const pre = BigInt(tx.meta.preBalances?.[walletIdx] ?? 0);
    const post = BigInt(tx.meta.postBalances?.[walletIdx] ?? 0);
    const fee = walletIdx === 0 ? BigInt(tx.meta.fee ?? 0) : 0n;
    nativeSolDelta = post - pre + fee;
  }

  // 2. SPL token deltas for accounts owned by this wallet
  const splNet = new Map<string, bigint>();
  const addSpl = (mint: string, delta: bigint) => {
    splNet.set(mint, (splNet.get(mint) ?? 0n) + delta);
  };

  for (const b of tx.meta.preTokenBalances ?? []) {
    if (b.owner !== wallet) continue;
    decimalsMap.set(b.mint, b.uiTokenAmount.decimals);
    addSpl(b.mint, -BigInt(b.uiTokenAmount.amount || "0"));
  }
  for (const b of tx.meta.postTokenBalances ?? []) {
    if (b.owner !== wallet) continue;
    decimalsMap.set(b.mint, b.uiTokenAmount.decimals);
    addSpl(b.mint, BigInt(b.uiTokenAmount.amount || "0"));
  }

  // Unify native SOL and wrapped SOL into WRAPPED_SOL_MINT
  const nonSolSplCount = [...splNet.entries()].filter(
    ([mint, d]) => mint !== WRAPPED_SOL_MINT && d !== 0n,
  ).length;
  const wrappedSolDelta = splNet.get(WRAPPED_SOL_MINT) ?? 0n;
  const combinedSolDelta = nativeSolDelta + wrappedSolDelta;

  const net = new Map<string, bigint>();
  for (const [mint, d] of splNet.entries()) {
    if (mint === WRAPPED_SOL_MINT || d === 0n) continue;
    net.set(mint, d);
  }
  const absSol = combinedSolDelta < 0n ? -combinedSolDelta : combinedSolDelta;
  if (combinedSolDelta !== 0n && !(nonSolSplCount >= 2 && absSol <= ATA_RENT_NOISE_LAMPORTS)) {
    net.set(WRAPPED_SOL_MINT, combinedSolDelta);
  }

  const deltas = [...net.entries()].map(([mint, deltaRaw]) => ({
    mint,
    deltaRaw,
    decimals: decimalsMap.get(mint) ?? null,
  }));

  const outs = deltas.filter((d) => d.deltaRaw < 0n);
  const ins = deltas.filter((d) => d.deltaRaw > 0n);

  if (outs.length === 1 && ins.length === 1 && outs[0]!.mint !== ins[0]!.mint) {
    const sold = outs[0]!;
    const bought = ins[0]!;
    const soldIsQuote = QUOTE_MINTS.has(sold.mint);
    const boughtIsQuote = QUOTE_MINTS.has(bought.mint);
    const direction: "BUY" | "SELL" | "SWAP" =
      sold.mint === WRAPPED_SOL_MINT || (soldIsQuote && !boughtIsQuote)
        ? "BUY"
        : bought.mint === WRAPPED_SOL_MINT || (boughtIsQuote && !soldIsQuote)
          ? "SELL"
          : "SWAP";

    return {
      classification: "trade",
      soldMint: sold.mint,
      soldAmountRaw: (-sold.deltaRaw).toString(),
      soldDecimals: sold.decimals,
      boughtMint: bought.mint,
      boughtAmountRaw: bought.deltaRaw.toString(),
      boughtDecimals: bought.decimals,
      direction,
      protocol: dex?.slug ?? null,
      routerAddress: dex?.programId ?? null,
      confidence: dex ? "high" : "medium",
      detectionSource: dex ? "solana-balance-delta+dex-program" : "solana-balance-delta",
      feeLamports,
      invokedPrograms,
      deltas,
    };
  }

  const isSimpleTransfer =
    (outs.length === 1 && ins.length === 0) || (outs.length === 0 && ins.length === 1);

  return {
    classification: isSimpleTransfer ? "transfer" : "unclassified",
    protocol: dex?.slug ?? null,
    routerAddress: dex?.programId ?? null,
    feeLamports,
    invokedPrograms,
    deltas,
  };
}

type Link = { transaction_id: string };

async function allLinks(walletId: string) {
  const out: Link[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from("wallet_transactions")
      .select("transaction_id")
      .eq("wallet_id", walletId)
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

const big = (v: unknown) => BigInt(String(v ?? "0").split(".")[0] || "0");

/**
 * Re-classify stored Solana transactions for a wallet and upsert normalized trades into evm_trades.
 * Preserves exact Base58 wallet and mint casing.
 */
export async function detectTrades(walletId: string, walletAddress: string) {
  const wallet = walletAddress.trim();
  const db = supabaseAdmin;
  const links = await allLinks(walletId);
  const { data: existing } = await db
    .from("evm_trades")
    .select("transaction_id,parser_version")
    .eq("wallet_id", walletId);
  const done = new Set(
    (existing ?? []).filter((e) => e.parser_version >= PARSER_VERSION).map((e) => e.transaction_id),
  );
  const todo = links.map((l) => l.transaction_id).filter((id) => !done.has(id));
  let detected = 0;

  for (let i = 0; i < todo.length; i += 100) {
    const ids = todo.slice(i, i + 100);
    const [{ data: txs, error: e1 }, { data: transfers, error: e2 }, { data: logs }] =
      await Promise.all([
        db
          .from("evm_transactions")
          .select("id,hash,block_number,block_time,from_address,to_address,status,value_wei::text")
          .in("id", ids),
        db
          .from("token_transfers")
          .select("transaction_id,token_address,from_address,to_address,standard,amount_raw::text")
          .in("transaction_id", ids),
        db.from("evm_logs").select("transaction_id,address,topic0").in("transaction_id", ids),
      ]);
    if (e1 || e2) throw new Error(e1?.message ?? e2?.message);

    const mints = [...new Set((transfers ?? []).map((t) => t.token_address))];
    const { data: meta } = mints.length
      ? await db
          .from("evm_tokens")
          .select("address,decimals")
          .eq("chain", CHAIN_KEY)
          .in("address", mints)
      : { data: [] };

    const decimals = new Map<string, number | null>(
      (meta ?? []).map((m) => [m.address, m.decimals]),
    );
    for (const [mint, info] of Object.entries(KNOWN_SOLANA_TOKENS)) {
      if (!decimals.has(mint)) decimals.set(mint, info.decimals);
    }

    const rows = [];
    const classes: Array<{ id: string; c: string }> = [];

    for (const tx of (txs ?? []) as unknown as Array<{
      id: string;
      hash: string;
      block_number: string;
      block_time: string | null;
      from_address: string;
      to_address: string | null;
      status: string;
      value_wei: string;
    }>) {
      if (tx.status !== "success") {
        classes.push({ id: tx.id, c: "unclassified" });
        continue;
      }

      const tt = (transfers ?? []).filter((x) => x.transaction_id === tx.id);
      const net = new Map<string, bigint>();
      const add = (k: string, v: bigint) => net.set(k, (net.get(k) ?? 0n) + v);

      for (const t of tt) {
        const amt = big(t.amount_raw);
        if (t.from_address === wallet) add(t.token_address, -amt);
        if (t.to_address === wallet) add(t.token_address, amt);
      }

      // Drop ATA rent noise on SOL when 2+ other SPL tokens moved
      const nonSolCount = [...net.entries()].filter(
        ([k, v]) => k !== WRAPPED_SOL_MINT && v !== 0n,
      ).length;
      const solNet = net.get(WRAPPED_SOL_MINT) ?? 0n;
      const absSol = solNet < 0n ? -solNet : solNet;
      if (nonSolCount >= 2 && solNet !== 0n && absSol <= ATA_RENT_NOISE_LAMPORTS) {
        net.delete(WRAPPED_SOL_MINT);
      }

      const outs = [...net.entries()].filter(([, v]) => v < 0n);
      const ins = [...net.entries()].filter(([, v]) => v > 0n);

      if (outs.length !== 1 || ins.length !== 1 || outs[0]![0] === ins[0]![0]) {
        const isTransfer =
          (outs.length === 1 && ins.length === 0) || (outs.length === 0 && ins.length === 1);
        classes.push({ id: tx.id, c: isTransfer ? "transfer" : "unclassified" });
        continue;
      }

      const [sold, soldAmt] = outs[0]!;
      const [bought, boughtAmt] = ins[0]!;
      const invokedPrograms = (logs ?? [])
        .filter((l) => l.transaction_id === tx.id)
        .map((l) => l.address);
      if (tx.to_address) invokedPrograms.push(tx.to_address);
      const dex = identifySolanaDex(invokedPrograms);

      const soldIsQuote = QUOTE_MINTS.has(sold);
      const boughtIsQuote = QUOTE_MINTS.has(bought);
      const direction =
        sold === WRAPPED_SOL_MINT || (soldIsQuote && !boughtIsQuote)
          ? "BUY"
          : bought === WRAPPED_SOL_MINT || (boughtIsQuote && !soldIsQuote)
            ? "SELL"
            : "SWAP";

      classes.push({ id: tx.id, c: "trade" });
      rows.push({
        chain: CHAIN_KEY,
        wallet_id: walletId,
        transaction_id: tx.id,
        transaction_hash: tx.hash,
        block_time: tx.block_time,
        block_number: Number(tx.block_number),
        router_address: dex?.programId ?? tx.to_address,
        protocol: dex?.slug ?? null,
        direction,
        gas_fee_wei: tx.value_wei || null,
        confidence: dex ? "high" : "medium",
        detection_source: dex ? "solana-balance-delta+dex-program" : "solana-balance-delta",
        sold_token: sold,
        sold_amount_raw: (-soldAmt).toString(),
        sold_decimals: decimals.get(sold) ?? null,
        bought_token: bought,
        bought_amount_raw: boughtAmt.toString(),
        bought_decimals: decimals.get(bought) ?? null,
        parser_version: PARSER_VERSION,
        valuation_status: "pending",
      });
    }

    if (rows.length) {
      const { error } = await db
        .from("evm_trades")
        .upsert(rows as never, { onConflict: "wallet_id,transaction_id" });
      if (error) throw new Error(`Trade store failed: ${error.message}`);
      detected += rows.length;
    }

    for (const c of ["trade", "unclassified", "transfer"]) {
      const these = classes.filter((x) => x.c === c).map((x) => x.id);
      if (these.length && c !== "trade") {
        await db.from("evm_trades").delete().eq("wallet_id", walletId).in("transaction_id", these);
      }
      if (these.length) {
        await db
          .from("wallet_transactions")
          .update({ classification: c })
          .eq("wallet_id", walletId)
          .in("transaction_id", these);
      }
    }
  }

  return detected;
}
