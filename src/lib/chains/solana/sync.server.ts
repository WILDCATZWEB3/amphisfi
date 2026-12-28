/**
 * Solana Mainnet wallet indexer (server-only). Resumable and idempotent.
 *
 * Fetches confirmed signatures via getSignaturesForAddress (incremental forward cursor
 * via last_indexed_transaction and bounded backfill), fetches parsed transactions with
 * maxSupportedTransactionVersion: 0, records per-wallet SOL/SPL deltas and invoked DEX
 * program IDs, and feeds the FIFO PnL + reputation pipeline.
 */
import { PublicKey, type ConfirmedSignatureInfo } from "@solana/web3.js";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { createSolanaConnection, withRpcRetry } from "@/lib/rpc/provider.server";
import { publicSolanaRpcFallback, resolveSolanaRpcUrl } from "@/lib/rpc/resolve-url";
import { isSolanaAddress } from "@/lib/solana/address";
import { CHAIN_KEY, KNOWN_SOLANA_TOKENS, WRAPPED_SOL_MINT } from "./config";
import { parseSolanaSwapFromParsedTx, type SolanaParsedTxLike } from "./trades.server";

const TIME_BUDGET_MS = 20_000;
const MAX_SIGS_PER_BATCH = 30;
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(`[sol-sync] ${msg}`, JSON.stringify(extra));

export function rpcEndpoint() {
  return resolveSolanaRpcUrl(process.env["SOLANA_RPC_URL"]) || publicSolanaRpcFallback();
}

export type SyncResult = {
  status: "completed" | "partial" | "failed";
  processed: number;
  stored: number;
  blocksScanned: number;
  error?: string;
};

export async function syncSolanaWallet(walletId: string): Promise<SyncResult> {
  const db = supabaseAdmin;
  const { data: w } = await db
    .from("wallets")
    .select(
      "id,address,address_normalized,chain,last_indexed_block,oldest_indexed_block,last_indexed_transaction,backfill_complete,txs_discovered,txs_stored,blocks_processed",
    )
    .eq("id", walletId)
    .single();

  if (!w || w.chain !== CHAIN_KEY) throw new Error("Solana wallet not found");
  const walletAddr = (w.address_normalized ?? w.address).trim();
  if (!isSolanaAddress(walletAddr)) throw new Error("Invalid Solana wallet address");

  const pubkey = new PublicKey(walletAddr);
  const connection = createSolanaConnection(rpcEndpoint());
  const started = Date.now();

  await db
    .from("wallets")
    .update({
      sync_status: "syncing",
      sync_error: null,
      sync_started_at: new Date().toISOString(),
    })
    .eq("id", walletId);

  try {
    const currentSlot = Number(await withRpcRetry(() => connection.getSlot("confirmed"), 3));

    // 1. Forward signatures newer than last_indexed_transaction
    const sigInfos: ConfirmedSignatureInfo[] = [];
    const newestKnown = w.last_indexed_transaction ?? undefined;

    const forward = await withRpcRetry(
      () =>
        connection.getSignaturesForAddress(
          pubkey,
          newestKnown
            ? { limit: MAX_SIGS_PER_BATCH, until: newestKnown }
            : { limit: MAX_SIGS_PER_BATCH },
        ),
      3,
    );
    sigInfos.push(...forward);

    // 2. Backfill older signatures if backfill not yet complete and we have room in the batch
    let backfillComplete = Boolean(w.backfill_complete);
    if (!backfillComplete && sigInfos.length < MAX_SIGS_PER_BATCH) {
      // Find the oldest signature we've already stored for this wallet
      const { data: oldestLink } = await db
        .from("wallet_transactions")
        .select("block_number,evm_transactions(hash)")
        .eq("wallet_id", walletId)
        .order("block_number", { ascending: true })
        .limit(1)
        .maybeSingle();

      const oldestTxObj = oldestLink?.evm_transactions as
        { hash?: string } | Array<{ hash?: string }> | null | undefined;
      const beforeSig = Array.isArray(oldestTxObj) ? oldestTxObj[0]?.hash : oldestTxObj?.hash;

      if (beforeSig || (!newestKnown && forward.length === MAX_SIGS_PER_BATCH)) {
        const cursor = beforeSig ?? forward[forward.length - 1]?.signature;
        const remaining = MAX_SIGS_PER_BATCH - sigInfos.length;
        if (cursor && remaining > 0) {
          const older = await withRpcRetry(
            () =>
              connection.getSignaturesForAddress(pubkey, {
                limit: remaining,
                before: cursor,
              }),
            3,
          );
          sigInfos.push(...older);
          if (older.length < remaining) backfillComplete = true;
        }
      } else if (forward.length < MAX_SIGS_PER_BATCH) {
        backfillComplete = true;
      }
    }

    // Deduplicate signatures while preserving order
    const seen = new Set<string>();
    const uniqueSigs = sigInfos.filter((s) => {
      if (seen.has(s.signature)) return false;
      seen.add(s.signature);
      return true;
    });

    let stored = 0;
    let processed = 0;
    let maxSlot = w.last_indexed_block ? Number(w.last_indexed_block) : 0;
    let minSlot = w.oldest_indexed_block ? Number(w.oldest_indexed_block) : currentSlot;
    const newestSig = forward[0]?.signature ?? w.last_indexed_transaction ?? null;

    for (const info of uniqueSigs) {
      if (Date.now() - started > TIME_BUDGET_MS) break;
      processed += 1;
      const infoSlot = Number(info.slot);
      if (infoSlot > maxSlot) maxSlot = infoSlot;
      if (infoSlot < minSlot) minSlot = infoSlot;

      // Skip if already linked to this wallet
      const { data: existingTx } = await db
        .from("evm_transactions")
        .select("id")
        .eq("chain", CHAIN_KEY)
        .eq("hash", info.signature)
        .maybeSingle();

      if (existingTx) {
        await db.from("wallet_transactions").upsert(
          {
            wallet_id: walletId,
            transaction_id: existingTx.id,
            block_number: infoSlot,
            role: "participant",
          },
          { onConflict: "wallet_id,transaction_id", ignoreDuplicates: true },
        );
        continue;
      }

      const parsed = await withRpcRetry(
        () =>
          connection.getParsedTransaction(info.signature, {
            maxSupportedTransactionVersion: 0,
            commitment: "confirmed",
          }),
        3,
      );
      if (!parsed) continue;

      const ok = await storeParsedSolanaTx(
        walletId,
        walletAddr,
        info.signature,
        parsed as unknown as SolanaParsedTxLike,
      );
      if (ok) stored += 1;
    }

    const hitBudget = processed < uniqueSigs.length;
    const status: SyncResult["status"] = hitBudget || !backfillComplete ? "partial" : "completed";
    const slotsScanned = Math.max(0, maxSlot - minSlot);

    await db
      .from("wallets")
      .update({
        sync_status: status,
        sync_error: null,
        last_synced_at: new Date().toISOString(),
        last_indexed_block: maxSlot || currentSlot,
        oldest_indexed_block: minSlot,
        last_indexed_transaction: newestSig,
        backfill_complete: backfillComplete && !hitBudget,
        txs_discovered: (w.txs_discovered ?? 0) + uniqueSigs.length,
        txs_stored: (w.txs_stored ?? 0) + stored,
        blocks_processed: Number(w.blocks_processed ?? 0) + slotsScanned,
      })
      .eq("id", walletId);

    log("sync finished", { walletId, status, processed, stored, slotsScanned });
    return { status, processed, stored, blocksScanned: slotsScanned };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log("sync failed", { walletId, message });
    await db
      .from("wallets")
      .update({
        sync_status: "failed",
        sync_error: message.slice(0, 500),
      })
      .eq("id", walletId);
    return { status: "failed", processed: 0, stored: 0, blocksScanned: 0, error: message };
  }
}

async function storeParsedSolanaTx(
  walletId: string,
  walletAddress: string,
  signature: string,
  tx: SolanaParsedTxLike,
): Promise<boolean> {
  const db = supabaseAdmin;
  const parsed = parseSolanaSwapFromParsedTx(tx, walletAddress);
  const blockTime = tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null;
  const accountKeys = tx.transaction.message.accountKeys.map((k) =>
    typeof k === "string" ? k : typeof k.pubkey === "string" ? k.pubkey : k.pubkey.toBase58(),
  );
  const feePayer = accountKeys[0] ?? walletAddress;

  const { data: txRow, error: txErr } = await db
    .from("evm_transactions")
    .upsert(
      {
        chain: CHAIN_KEY,
        hash: signature,
        block_number: Number(tx.slot),
        block_time: blockTime,
        from_address: feePayer,
        to_address: parsed.routerAddress ?? parsed.invokedPrograms[0] ?? null,
        value_wei: Number(parsed.feeLamports),
        gas_used: tx.meta?.computeUnitsConsumed ? Number(tx.meta.computeUnitsConsumed) : null,
        status: tx.meta?.err ? "reverted" : "success",
        tx_type: parsed.protocol,
        log_count: tx.meta?.logMessages?.length ?? parsed.invokedPrograms.length,
      } as never,
      { onConflict: "chain,hash" },
    )
    .select("id")
    .single();

  if (txErr || !txRow) {
    throw new Error(`Could not store Solana transaction: ${txErr?.message ?? "unknown"}`);
  }

  // Store invoked program IDs in evm_logs so detectTrades can always re-attribute DEX protocols
  if (parsed.invokedPrograms.length) {
    const logRows = parsed.invokedPrograms.map((programId, idx) => ({
      chain: CHAIN_KEY,
      transaction_id: txRow.id,
      transaction_hash: signature,
      log_index: idx,
      block_number: Number(tx.slot),
      address: programId,
      topic0: parsed.protocol ?? "program",
      topics: [programId],
      data: "0x",
    }));
    await db
      .from("evm_logs")
      .upsert(logRows, { onConflict: "chain,transaction_hash,log_index", ignoreDuplicates: true });
  }

  // Store net per-wallet SOL/SPL deltas in token_transfers
  if (parsed.deltas.length) {
    const transferRows = parsed.deltas.map((d, idx) => {
      const isOut = d.deltaRaw < 0n;
      const absAmt = isOut ? -d.deltaRaw : d.deltaRaw;
      const counterparty = parsed.routerAddress ?? parsed.invokedPrograms[0] ?? "solana-program";
      return {
        chain: CHAIN_KEY,
        transaction_id: txRow.id,
        transaction_hash: signature,
        log_index: idx,
        block_number: tx.slot,
        block_time: blockTime,
        token_address: d.mint,
        from_address: isOut ? walletAddress : counterparty,
        to_address: isOut ? counterparty : walletAddress,
        standard: d.mint === WRAPPED_SOL_MINT ? "native" : "spl",
        amount_raw: absAmt.toString(),
      };
    });
    await db.from("token_transfers").upsert(transferRows as never, {
      onConflict: "chain,transaction_hash,log_index",
      ignoreDuplicates: true,
    });

    // Upsert discovered token metadata into evm_tokens (preserving Base58 case)
    const tokenRows = parsed.deltas.map((d) => {
      const known = KNOWN_SOLANA_TOKENS[d.mint];
      return {
        chain: CHAIN_KEY,
        address: d.mint,
        symbol: known?.symbol ?? null,
        name: known?.name ?? null,
        decimals: d.decimals ?? known?.decimals ?? null,
      };
    });
    await db
      .from("evm_tokens")
      .upsert(tokenRows, { onConflict: "chain,address", ignoreDuplicates: true });
  }

  const role = feePayer === walletAddress ? "sender" : "token_participant";
  await db.from("wallet_transactions").upsert(
    {
      wallet_id: walletId,
      transaction_id: txRow.id,
      block_number: tx.slot,
      role,
    },
    { onConflict: "wallet_id,transaction_id", ignoreDuplicates: true },
  );

  return true;
}
