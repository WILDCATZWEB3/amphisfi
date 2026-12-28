import { z } from "zod";
import { createServerFn } from "@tanstack/react-start";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { CHAIN_KEY } from "@/lib/chains/solana/config";

export const syncMyWallet = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z.object({ walletId: z.string().uuid().optional() }).optional().parse(d),
  )
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("user_id", context.userId)
      .maybeSingle();
    if (!profile) throw new Error("Create your Amphis profile first.");

    let walletQuery = supabaseAdmin
      .from("wallets")
      .select("id,address,address_normalized")
      .eq("profile_id", profile.id)
      .eq("chain", CHAIN_KEY);
    walletQuery = data?.walletId
      ? walletQuery.eq("id", data.walletId)
      : walletQuery.eq("is_primary", true);
    const { data: wallet } = await walletQuery.maybeSingle();
    if (!wallet) throw new Error("Link a Solana wallet first.");

    const { syncSolanaWallet } = await import("@/lib/chains/solana/sync.server");
    const result = await syncSolanaWallet(wallet.id);
    const { notifyIfEnabled } = await import("@/lib/notifications/notify.server");
    if (result.status === "failed") {
      await notifyIfEnabled({
        profileId: profile.id,
        type: "wallet_sync_failure",
        title: "Wallet sync failed",
        body: result.error ?? "Solana Mainnet sync failed. Try again shortly.",
        dedupeKey: `sync_fail:${wallet.id}:${result.error ?? "unknown"}`,
        payload: { walletId: wallet.id },
      });
      return { ...result, pendingValuations: 0 };
    }
    try {
      const { detectTrades } = await import("@/lib/chains/solana/trades.server");
      const { valueTrades, recalcPnl } = await import("@/lib/pnl/fifo.server");
      await detectTrades(wallet.id, (wallet.address_normalized ?? wallet.address).trim());
      const pendingValuations = await valueTrades(wallet.id);
      await recalcPnl(wallet.id);
      await notifyIfEnabled({
        profileId: profile.id,
        type: "wallet_sync_complete",
        title: "Wallet sync complete",
        body: "Your Solana Mainnet wallet finished this sync batch.",
        dedupeKey: `sync_ok:${wallet.id}:${result.status}:${pendingValuations}`,
        payload: { walletId: wallet.id, status: result.status, pendingValuations },
      });
      return { ...result, pendingValuations };
    } catch (e) {
      console.log("[pnl] failed", e instanceof Error ? e.message : e);
      await notifyIfEnabled({
        profileId: profile.id,
        type: "wallet_sync_failure",
        title: "Trade pricing failed",
        body: "Sync stored chain data but pricing/PnL failed. Try again shortly.",
        dedupeKey: `pnl_fail:${wallet.id}`,
        payload: { walletId: wallet.id },
      });
      return {
        ...result,
        status: "failed" as const,
        error: "Trade pricing failed. Try again shortly.",
        pendingValuations: 0,
      };
    }
  });
