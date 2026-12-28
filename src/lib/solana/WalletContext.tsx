/**
 * Non-custodial Solana wallet connection.
 * Supports Phantom, Solflare, Backpack, and Wallet Standard providers.
 * Connecting never requests a transaction. A message signature is only requested
 * by the explicit wallet-verification flow.
 */
import bs58 from "bs58";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { isSolanaAddress, normalizeAddress } from "./address";

const STORAGE_KEY = "amphis.solana-wallet";

type SolanaPublicKeyLike = {
  toBase58?: () => string;
  toString: () => string;
};

type InjectedSolanaProvider = {
  isPhantom?: boolean;
  isSolflare?: boolean;
  isBackpack?: boolean;
  publicKey?: SolanaPublicKeyLike | null;
  connect: (opts?: {
    onlyIfTrusted?: boolean;
  }) => Promise<{ publicKey?: SolanaPublicKeyLike } | void>;
  disconnect?: () => Promise<void>;
  signMessage?: (
    message: Uint8Array,
    display?: string,
  ) => Promise<{ signature: Uint8Array } | Uint8Array>;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  off?: (event: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
};

type WalletStandardAccount = {
  address: string;
  publicKey?: Uint8Array;
  chains?: readonly string[];
  features?: readonly string[];
};

type WalletStandardWallet = {
  name: string;
  icon?: string;
  chains?: readonly string[];
  accounts: readonly WalletStandardAccount[];
  features: Record<string, unknown>;
};

export type DetectedWallet = {
  id: string;
  name: string;
  icon?: string | undefined;
  kind: "injected" | "standard";
  injected?: InjectedSolanaProvider;
  standard?: WalletStandardWallet;
};

export const INSTALL_LINKS = [
  { name: "Phantom", url: "https://phantom.com/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
  { name: "Backpack", url: "https://backpack.app/download" },
];

type WalletState = {
  address: string | null;
  walletName: string | null;
  connecting: boolean;
  error: string | null;
  wallets: DetectedWallet[];
  connect: (id: string) => Promise<void>;
  disconnect: () => Promise<void>;
  signMessage: (message: string) => Promise<string>;
  clearError: () => void;
};

const Ctx = createContext<WalletState | null>(null);

function friendly(err: unknown, fallback: string): string {
  const e = err as { code?: number; message?: string } | undefined;
  if (
    e?.code === 4001 ||
    /user rejected|rejected the request|cancelled|denied/i.test(e?.message ?? "")
  ) {
    return "Request rejected in your wallet.";
  }
  return e?.message ? e.message.slice(0, 200) : fallback;
}

function extractPubkey(pk?: SolanaPublicKeyLike | null): string | null {
  if (!pk) return null;
  const str = typeof pk.toBase58 === "function" ? pk.toBase58() : pk.toString();
  const normalized = normalizeAddress(str);
  return isSolanaAddress(normalized) ? normalized : null;
}

function isSolanaStandardWallet(w: WalletStandardWallet): boolean {
  if (!w || typeof w !== "object" || !w.features) return false;
  const hasConnect = "standard:connect" in w.features;
  const hasSolanaSign = "solana:signMessage" in w.features;
  const hasSolanaChain = (w.chains ?? []).some((c) => c.startsWith("solana:"));
  return hasConnect && (hasSolanaSign || hasSolanaChain);
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<DetectedWallet[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const found = new Map<string, DetectedWallet>();
    const push = () => setWallets([...found.values()]);

    const registerStandard = (w: WalletStandardWallet) => {
      if (!isSolanaStandardWallet(w)) return;
      const id = `standard:${w.name.toLowerCase().replace(/\s+/g, "-")}`;
      // Prefer Wallet Standard when available; deduplicate by normalized name
      for (const [k, existing] of found.entries()) {
        if (existing.name.toLowerCase() === w.name.toLowerCase() && existing.kind === "injected") {
          found.delete(k);
        }
      }
      found.set(id, { id, name: w.name, icon: w.icon, kind: "standard", standard: w });
      push();
    };

    const scanInjected = () => {
      const win = window as unknown as {
        phantom?: { solana?: InjectedSolanaProvider };
        solana?: InjectedSolanaProvider;
        solflare?: InjectedSolanaProvider;
        backpack?: InjectedSolanaProvider & { solana?: InjectedSolanaProvider };
      };

      const addInjected = (id: string, name: string, provider?: InjectedSolanaProvider) => {
        if (!provider || typeof provider.connect !== "function") return;
        const alreadyByName = [...found.values()].some(
          (w) => w.name.toLowerCase() === name.toLowerCase(),
        );
        if (alreadyByName) return;
        found.set(id, { id, name, kind: "injected", injected: provider });
      };

      addInjected(
        "injected:phantom",
        "Phantom",
        win.phantom?.solana ?? (win.solana?.isPhantom ? win.solana : undefined),
      );
      addInjected("injected:solflare", "Solflare", win.solflare);
      addInjected("injected:backpack", "Backpack", win.backpack?.solana ?? win.backpack);
      if (win.solana && !win.solana.isPhantom && !win.solana.isSolflare && !win.solana.isBackpack) {
        addInjected("injected:solana", "Solana Wallet", win.solana);
      }
      push();
    };

    // Wallet Standard discovery (supported by modern Phantom, Solflare, Backpack, etc.)
    const onRegister = (e: Event) => {
      const register = (e as CustomEvent).detail;
      if (typeof register === "function") {
        register({ register: (...ws: WalletStandardWallet[]) => ws.forEach(registerStandard) });
      }
    };
    window.addEventListener("wallet-standard:register-wallet", onRegister);
    try {
      window.dispatchEvent(
        new CustomEvent("wallet-standard:app-ready", {
          detail: { register: (...ws: WalletStandardWallet[]) => ws.forEach(registerStandard) },
        }),
      );
    } catch {
      // ignore if environment lacks CustomEvent support
    }

    scanInjected();
    const timer = window.setTimeout(scanInjected, 350);

    return () => {
      window.removeEventListener("wallet-standard:register-wallet", onRegister);
      window.clearTimeout(timer);
    };
  }, []);

  const active = useMemo(() => wallets.find((w) => w.id === activeId) ?? null, [wallets, activeId]);

  // Silent reconnect to previously selected wallet if already trusted.
  useEffect(() => {
    if (activeId || !wallets.length) return;
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(STORAGE_KEY);
    } catch {
      return;
    }
    if (!saved) return;
    const w = wallets.find((x) => x.id === saved);
    if (!w) return;

    let cancelled = false;
    (async () => {
      try {
        if (w.kind === "injected" && w.injected) {
          const res = await w.injected.connect({ onlyIfTrusted: true });
          const pk = extractPubkey(res?.publicKey ?? w.injected.publicKey);
          if (!cancelled && pk) {
            setActiveId(w.id);
            setAddress(pk);
          }
        } else if (w.kind === "standard" && w.standard) {
          const conn = w.standard.features["standard:connect"] as
            | {
                connect: (opts?: {
                  silent?: boolean;
                }) => Promise<{ accounts: readonly WalletStandardAccount[] }>;
              }
            | undefined;
          if (!conn) return;
          const res = await conn.connect({ silent: true });
          const addr = res.accounts?.[0]?.address;
          if (!cancelled && addr && isSolanaAddress(addr)) {
            setActiveId(w.id);
            setAddress(normalizeAddress(addr));
          }
        }
      } catch {
        // user revoked trust or wallet locked
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [wallets, activeId]);

  // Listen to account changes / disconnects on injected providers.
  useEffect(() => {
    if (!active || active.kind !== "injected" || !active.injected?.on) return;
    const provider = active.injected;
    const onDisconnect = () => {
      setAddress(null);
      setActiveId(null);
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // ignore
      }
    };
    const onAccountChanged = (next: unknown) => {
      const pk = extractPubkey(next as SolanaPublicKeyLike | null);
      if (!pk) {
        onDisconnect();
      } else {
        setAddress(pk);
      }
    };
    provider.on?.("disconnect", onDisconnect);
    provider.on?.("accountChanged", onAccountChanged);
    return () => {
      const off = provider.off ?? provider.removeListener;
      if (off) {
        off.call(provider, "disconnect", onDisconnect);
        off.call(provider, "accountChanged", onAccountChanged);
      }
    };
  }, [active]);

  const connect = useCallback(
    async (id: string) => {
      const w = wallets.find((x) => x.id === id);
      if (!w) {
        setError("Wallet not found. Refresh after installing a Solana wallet.");
        return;
      }
      setConnecting(true);
      setError(null);
      try {
        let resolved: string | null = null;
        if (w.kind === "injected" && w.injected) {
          const res = await w.injected.connect();
          resolved = extractPubkey(res?.publicKey ?? w.injected.publicKey);
        } else if (w.kind === "standard" && w.standard) {
          const conn = w.standard.features["standard:connect"] as
            { connect: () => Promise<{ accounts: readonly WalletStandardAccount[] }> } | undefined;
          if (!conn) throw new Error("This wallet does not support Wallet Standard connect.");
          const res = await conn.connect();
          const candidate = res.accounts?.[0]?.address ?? w.standard.accounts?.[0]?.address;
          resolved = candidate && isSolanaAddress(candidate) ? normalizeAddress(candidate) : null;
        }
        if (!resolved) {
          setError("No Solana account returned by your wallet.");
          return;
        }
        setActiveId(w.id);
        setAddress(resolved);
        try {
          localStorage.setItem(STORAGE_KEY, w.id);
        } catch {
          // ignore
        }
      } catch (e) {
        setError(friendly(e, "Could not connect Solana wallet."));
      } finally {
        setConnecting(false);
      }
    },
    [wallets],
  );

  const disconnect = useCallback(async () => {
    try {
      if (active?.kind === "injected") {
        await active.injected?.disconnect?.();
      } else if (active?.kind === "standard" && active.standard) {
        const disc = active.standard.features["standard:disconnect"] as
          { disconnect: () => Promise<void> } | undefined;
        await disc?.disconnect();
      }
    } catch {
      // ignore disconnect errors
    }
    setAddress(null);
    setActiveId(null);
    setError(null);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }, [active]);

  const signMessage = useCallback(
    async (message: string): Promise<string> => {
      if (!active || !address) throw new Error("Connect your Solana wallet first.");
      const bytes = new TextEncoder().encode(message);

      if (active.kind === "injected" && active.injected) {
        if (typeof active.injected.signMessage !== "function") {
          throw new Error("Your wallet does not support message signing.");
        }
        const signed = await active.injected.signMessage(bytes, "utf8");
        const sigBytes = signed instanceof Uint8Array ? signed : signed.signature;
        if (!(sigBytes instanceof Uint8Array) || sigBytes.length !== 64) {
          throw new Error("Unexpected signature format returned by wallet.");
        }
        return bs58.encode(sigBytes);
      }

      if (active.kind === "standard" && active.standard) {
        const signer = active.standard.features["solana:signMessage"] as
          | {
              signMessage: (
                ...inputs: Array<{ account: WalletStandardAccount; message: Uint8Array }>
              ) => Promise<Array<{ signature: Uint8Array }>>;
            }
          | undefined;
        const account =
          active.standard.accounts.find((a) => a.address === address) ??
          active.standard.accounts[0];
        if (!signer || !account) {
          throw new Error("Your wallet does not support Solana message signing.");
        }
        const [out] = await signer.signMessage({ account, message: bytes });
        if (!out?.signature || out.signature.length !== 64) {
          throw new Error("Unexpected signature format returned by wallet.");
        }
        return bs58.encode(out.signature);
      }

      throw new Error("No active Solana wallet.");
    },
    [active, address],
  );

  const value = useMemo<WalletState>(
    () => ({
      address,
      walletName: active?.name ?? null,
      connecting,
      error,
      wallets,
      connect,
      disconnect,
      signMessage,
      clearError: () => setError(null),
    }),
    [address, active, connecting, error, wallets, connect, disconnect, signMessage],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useWallet(): WalletState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWallet must be used inside WalletProvider");
  return v;
}
