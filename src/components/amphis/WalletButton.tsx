import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

import { Button } from "./Button";
import { INSTALL_LINKS, useWallet } from "@/lib/solana/WalletContext";
import { shortenAddress } from "@/lib/solana/address";
import { cn } from "@/lib/utils";

export function WalletButton({ className }: { className?: string }) {
  const { address, connecting, error, wallets, walletName, connect, disconnect, clearError } =
    useWallet();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const item =
    "w-full rounded-md px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-secondary";

  return (
    <div ref={ref} className={cn("relative", className)}>
      <Button
        size="sm"
        variant={address ? "secondary" : "primary"}
        onClick={() => {
          clearError();
          setOpen((v) => !v);
        }}
        disabled={connecting}
      >
        <span className={address ? "font-mono" : undefined}>
          {connecting ? (
            "Connecting"
          ) : address ? (
            shortenAddress(address)
          ) : (
            <>
              Connect<span className="hidden min-[380px]:inline"> wallet</span>
            </>
          )}
        </span>
        <ChevronDown className="h-3.5 w-3.5 opacity-60" />
      </Button>

      {open ? (
        <div className="absolute right-0 z-50 mt-2 w-64 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-popover p-2 shadow-xl">
          {address ? (
            <div className="space-y-1">
              <div className="px-3 py-2">
                <p className="text-xs text-muted-foreground">{walletName ?? "Solana Wallet"}</p>
                <p className="mt-0.5 font-mono text-sm">{shortenAddress(address)}</p>
                <p className="mt-1 text-xs text-muted-foreground">Solana Mainnet</p>
              </div>
              <button
                type="button"
                className={item}
                onClick={() => {
                  void navigator.clipboard.writeText(address).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  });
                }}
              >
                {copied ? "Copied" : "Copy address"}
              </button>
              <button
                type="button"
                className={item}
                onClick={() => {
                  void disconnect();
                  setOpen(false);
                }}
              >
                Disconnect
              </button>
            </div>
          ) : (
            <div className="space-y-1">
              {wallets.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => {
                    void connect(w.id);
                    setOpen(false);
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-secondary"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {w.icon ? (
                      <img src={w.icon} alt="" className="h-5 w-5 shrink-0 rounded" />
                    ) : null}
                    <span className="truncate">{w.name}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">Detected</span>
                </button>
              ))}
              {!wallets.length ? (
                <div className="space-y-2 px-2 py-2">
                  <p className="text-xs text-muted-foreground">
                    No Solana browser wallet detected. Install one to connect:
                  </p>
                  {INSTALL_LINKS.map((l) => (
                    <a
                      key={l.name}
                      href={l.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="block rounded-md px-2 py-1.5 text-sm text-accent hover:bg-secondary"
                    >
                      Install {l.name} →
                    </a>
                  ))}
                </div>
              ) : null}
            </div>
          )}
          {error ? <p className="mt-2 px-2 text-xs text-destructive">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
