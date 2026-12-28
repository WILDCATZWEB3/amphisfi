import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { CHAIN_KEY } from "@/lib/chains/solana/config";
import {
  isSolanaAddress,
  normalizeAddress,
  verifySolanaMessageSignature,
} from "@/lib/solana/address";

const MAX_AGE_MS = 10 * 60 * 1000;

/** The exact text the Solana wallet signs. Contains no secrets; nothing is stored. */
export function buildLinkMessage(userId: string, address: string, issuedAt: string) {
  return [
    "Amphis wallet link",
    "",
    "Sign this message to prove you own this Solana wallet.",
    "This is free, sends no transaction and grants no approvals.",
    "",
    "Network: Solana Mainnet",
    `Account: ${userId}`,
    `Wallet: ${address}`,
    `Issued: ${issuedAt}`,
  ].join("\n");
}

export const linkWallet = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) =>
    z
      .object({
        address: z
          .string()
          .min(32)
          .max(44)
          .refine(isSolanaAddress, "Invalid Solana wallet address."),
        issuedAt: z.string().datetime(),
        signature: z.string().min(64).max(256),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const age = Date.now() - new Date(data.issuedAt).getTime();
    if (age < -60_000 || age > MAX_AGE_MS) {
      throw new Error("Signature expired. Please try again.");
    }

    const address = normalizeAddress(data.address);
    const message = buildLinkMessage(context.userId, address, data.issuedAt);
    const ok = verifySolanaMessageSignature({
      address,
      message,
      signature: data.signature,
    });
    if (!ok) throw new Error("Signature does not match this Solana wallet.");

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("user_id", context.userId)
      .maybeSingle();
    if (!profile) throw new Error("Create your Amphis profile first.");

    const { data: existing } = await supabaseAdmin
      .from("wallets")
      .select("id,profile_id")
      .eq("chain", CHAIN_KEY)
      .eq("address_normalized", address)
      .maybeSingle();
    if (existing && existing.profile_id !== profile.id) {
      throw new Error("This wallet is already linked to another Amphis account.");
    }

    await supabaseAdmin
      .from("wallets")
      .update({ is_primary: false })
      .eq("profile_id", profile.id)
      .eq("chain", CHAIN_KEY);

    if (existing) {
      await supabaseAdmin
        .from("wallets")
        .update({
          is_primary: true,
          ownership_verified: true,
          address,
          address_normalized: address,
        })
        .eq("id", existing.id);
    } else {
      const { error } = await supabaseAdmin.from("wallets").insert({
        profile_id: profile.id,
        chain: CHAIN_KEY,
        address,
        address_normalized: address,
        is_primary: true,
        ownership_verified: true,
      });
      if (error) throw new Error("Could not link wallet.");
    }

    const { error: uErr } = await supabaseAdmin
      .from("profiles")
      .update({ wallet_address: address })
      .eq("id", profile.id);
    if (uErr) throw new Error("Could not update profile wallet.");
    return { ok: true, address };
  });
