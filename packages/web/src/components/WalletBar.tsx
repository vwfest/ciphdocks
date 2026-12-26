import { useCallback, useEffect, useRef, useState } from "react";
import type { ChainId } from "../dex/quotes";

export interface WalletState {
  base: { address: string | null; chainId: string | null };
  stellar: { address: string | null; network: string | null };
  solana: { address: string | null; wallet: "Phantom" | "Solflare" | null };
}

interface Eip1193 {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
}

interface FreighterBridge {
  requestAccess?: () => Promise<unknown>;
  getAddress?: () => Promise<unknown>;
  getNetwork?: () => Promise<unknown>;
}

interface SolanaBridge {
  isPhantom?: boolean;
  isSolflare?: boolean;
  publicKey?: { toString: () => string } | null;
  connect: () => Promise<{ publicKey?: { toString: () => string } } | void>;
  disconnect?: () => Promise<void>;
}

declare global {
  interface Window {
    ethereum?: Eip1193;
    freighterApi?: FreighterBridge;
    freighter?: FreighterBridge;
    solana?: SolanaBridge;
    solflare?: SolanaBridge;
  }
}

const BASE_SEPOLIA_HEX = "0x14a34";
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function shortAddr(addr: string): string {
  return addr.length > 12 ? addr.slice(0, 6) + "…" + addr.slice(-4) : addr;
}

function evmNetworkLabel(chainId: string | null): string {
  if (!chainId) return "Unknown network";
  const n = Number.parseInt(chainId, 16);
  if (n === 84532) return "Base Sepolia";
  if (n === 8453) return "Base Mainnet";
  if (n === 1) return "Ethereum";
  return Number.isFinite(n) ? "Chain " + n : "Unknown network";
}

function freighter(): FreighterBridge | null {
  if (typeof window === "undefined") return null;
  const api = window.freighterApi ?? window.freighter;
  return api && typeof api === "object" ? api : null;
}

function pickAddress(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { address?: unknown }).address === "string") {
    return (value as { address: string }).address;
  }
  return null;
}

function pickNetwork(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { network?: unknown }).network === "string") {
    return (value as { network: string }).network;
  }
  return null;
}

export function useWallets() {
  const [baseAddress, setBaseAddress] = useState<string | null>(null);
  const [baseChain, setBaseChain] = useState<string | null>(null);
  const [stellarAddress, setStellarAddress] = useState<string | null>(null);
  const [stellarNetwork, setStellarNetwork] = useState<string | null>(null);
  const [baseHint, setBaseHint] = useState<string | null>(null);
  const [stellarHint, setStellarHint] = useState<string | null>(null);
  const [solanaAddress, setSolanaAddress] = useState<string | null>(null);
  const [solanaWallet, setSolanaWallet] = useState<"Phantom" | "Solflare" | null>(null);
  const [solanaHint, setSolanaHint] = useState<string | null>(null);
  const [busy, setBusy] = useState<"base" | "stellar" | "solana" | null>(null);

  useEffect(() => {
    const eth = window.ethereum;
    if (!eth || typeof eth.on !== "function") return;
    const onAccounts = (...args: unknown[]) => {
      const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : [];
      const first = typeof list[0] === "string" && EVM_ADDRESS.test(list[0]) ? list[0] : null;
      setBaseAddress(first);
    };
    const onChain = (...args: unknown[]) => {
      setBaseChain(typeof args[0] === "string" && /^0x[0-9a-fA-F]+$/.test(args[0]) ? args[0] : null);
    };
    eth.on("accountsChanged", onAccounts);
    eth.on("chainChanged", onChain);
    return () => {
      eth.removeListener?.("accountsChanged", onAccounts);
      eth.removeListener?.("chainChanged", onChain);
    };
  }, []);

  const connectBase = useCallback(async () => {
    const eth = window.ethereum;
    if (!eth || typeof eth.request !== "function") {
      setBaseHint("No EVM wallet detected. Install MetaMask or Coinbase Wallet.");
      return;
    }
    setBusy("base");
    setBaseHint(null);
    try {
      const accounts = await eth.request({ method: "eth_requestAccounts" });
      const first = Array.isArray(accounts) && typeof accounts[0] === "string" ? accounts[0] : null;
      if (!first || !EVM_ADDRESS.test(first)) throw new Error("bad_account");
      const chainId = await eth.request({ method: "eth_chainId" });
      setBaseAddress(first);
      setBaseChain(typeof chainId === "string" && /^0x[0-9a-fA-F]+$/.test(chainId) ? chainId : null);
    } catch {
      setBaseHint("Base wallet connection was cancelled.");
    } finally {
      setBusy(null);
    }
  }, []);

  const switchToBaseSepolia = useCallback(async () => {
    const eth = window.ethereum;
    if (!eth) return;
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_SEPOLIA_HEX }] });
      const chainId = await eth.request({ method: "eth_chainId" });
      setBaseChain(typeof chainId === "string" ? chainId : null);
    } catch {
      setBaseHint("Could not switch to Base Sepolia.");
    }
  }, []);

  const connectStellar = useCallback(async () => {
    const api = freighter();
    if (!api) {
      setStellarHint("Freighter extension not detected. Install Freighter to connect Stellar.");
      return;
    }
    setBusy("stellar");
    setStellarHint(null);
    try {
      let address: string | null = null;
      if (typeof api.requestAccess === "function") address = pickAddress(await api.requestAccess());
      if (!address && typeof api.getAddress === "function") address = pickAddress(await api.getAddress());
      if (!address || !STELLAR_ADDRESS.test(address)) throw new Error("bad_account");
      let network: string | null = null;
      if (typeof api.getNetwork === "function") network = pickNetwork(await api.getNetwork());
      setStellarAddress(address);
      setStellarNetwork(network);
    } catch {
      setStellarHint("Freighter connection was cancelled.");
    } finally {
      setBusy(null);
    }
  }, []);

  const connectSolana = useCallback(async (preferred?: "Phantom" | "Solflare") => {
    const phantom = window.solana && typeof window.solana.connect === "function" ? window.solana : null;
    const solflare = window.solflare && typeof window.solflare.connect === "function" ? window.solflare : null;
    const provider =
      preferred === "Phantom" ? phantom : preferred === "Solflare" ? solflare : (phantom ?? solflare);
    if (!provider) {
      setSolanaHint(
        preferred
          ? preferred + " wallet not detected."
          : "No Solana wallet detected. Install Phantom or Solflare.",
      );
      return;
    }
    setBusy("solana");
    setSolanaHint(null);
    try {
      const res = await provider.connect();
      const key = res && typeof res === "object" && res.publicKey ? res.publicKey : provider.publicKey;
      const address = key && typeof key.toString === "function" ? key.toString() : null;
      if (!address || !SOLANA_ADDRESS.test(address)) throw new Error("bad_account");
      setSolanaAddress(address);
      setSolanaWallet(provider === phantom ? "Phantom" : "Solflare");
    } catch {
      setSolanaHint("Solana wallet connection was cancelled.");
    } finally {
      setBusy(null);
    }
  }, []);

  const disconnect = useCallback((chain: ChainId) => {
    if (chain === "base") {
      setBaseAddress(null);
      setBaseChain(null);
      setBaseHint(null);
    } else if (chain === "stellar") {
      setStellarAddress(null);
      setStellarNetwork(null);
      setStellarHint(null);
    } else {
      try {
        void (solanaWallet === "Solflare" ? window.solflare : window.solana)?.disconnect?.();
      } catch {}
      setSolanaAddress(null);
      setSolanaWallet(null);
      setSolanaHint(null);
    }
  }, [solanaWallet]);

  const state: WalletState = {
    base: { address: baseAddress, chainId: baseChain },
    stellar: { address: stellarAddress, network: stellarNetwork },
    solana: { address: solanaAddress, wallet: solanaWallet },
  };

  return {
    state,
    busy,
    hints: { base: baseHint, stellar: stellarHint, solana: solanaHint },
    connectBase,
    switchToBaseSepolia,
    connectStellar,
    connectSolana,
    disconnect,
  };
}

export type WalletsController = ReturnType<typeof useWallets>;

const CHAIN_NAME: Record<ChainId, string> = {
  base: "Base",
  stellar: "Stellar",
  solana: "Solana",
};

/**
 * Compact unified active-chain Wallet Dropdown Menu.
 * Saves header space on both desktop and mobile while giving one-click access
 * to connect, copy address, switch network, or disconnect for the active chain.
 */
export function WalletBar({ wallets, chain }: { wallets: WalletsController; chain: ChainId }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const activeAddress =
    chain === "base"
      ? wallets.state.base.address
      : chain === "stellar"
        ? wallets.state.stellar.address
        : wallets.state.solana.address;

  const activeHint = wallets.hints[chain];
  const networkDetail =
    chain === "base"
      ? evmNetworkLabel(wallets.state.base.chainId)
      : chain === "stellar"
        ? (wallets.state.stellar.network ?? "Freighter")
        : (wallets.state.solana.wallet ?? "Solana");

  async function copyActive() {
    if (!activeAddress) return;
    try {
      await navigator.clipboard.writeText(activeAddress);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {}
  }

  return (
    <div className="wallet-dropdown" ref={wrapRef}>
      <button
        type="button"
        className="wallet-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={"wallet-dot" + (activeAddress ? " connected" : "")} aria-hidden="true" />
        <span>
          {activeAddress ? shortAddr(activeAddress) : "Wallet · " + CHAIN_NAME[chain]}
        </span>
        <span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>

      {open && (
        <div className="wallet-menu" role="menu" aria-label={CHAIN_NAME[chain] + " wallet menu"}>
          <div className="wallet-menu-head">
            <strong>{CHAIN_NAME[chain]} Wallet</strong>
            <span className="badge">{activeAddress ? networkDetail : "Disconnected"}</span>
          </div>

          {activeAddress ? (
            <div className="wallet-menu-list">
              <div className="notice mono small">{activeAddress}</div>
              <button type="button" role="menuitem" className="wallet-menu-item" onClick={() => void copyActive()}>
                <span>{copied ? "Address Copied" : "Copy Address"}</span>
                <span className="muted small">Clipboard</span>
              </button>
              {chain === "base" && wallets.state.base.chainId?.toLowerCase() !== BASE_SEPOLIA_HEX && (
                <button
                  type="button"
                  role="menuitem"
                  className="wallet-menu-item"
                  onClick={() => void wallets.switchToBaseSepolia()}
                >
                  <span>Switch to Base Sepolia</span>
                  <span className="muted small">Testnet</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className="wallet-menu-item danger"
                onClick={() => {
                  wallets.disconnect(chain);
                  setOpen(false);
                }}
              >
                <span>Disconnect {CHAIN_NAME[chain]}</span>
                <span className="small">Sign out</span>
              </button>
            </div>
          ) : (
            <div className="wallet-menu-list">
              {chain === "base" && (
                <button
                  type="button"
                  role="menuitem"
                  className="wallet-menu-item"
                  disabled={wallets.busy === "base"}
                  onClick={() => void wallets.connectBase()}
                >
                  <span>{wallets.busy === "base" ? "Connecting…" : "MetaMask / EVM Wallet"}</span>
                  <span className="muted small">EIP-1193</span>
                </button>
              )}
              {chain === "stellar" && (
                <button
                  type="button"
                  role="menuitem"
                  className="wallet-menu-item"
                  disabled={wallets.busy === "stellar"}
                  onClick={() => void wallets.connectStellar()}
                >
                  <span>{wallets.busy === "stellar" ? "Connecting…" : "Freighter Wallet"}</span>
                  <span className="muted small">Stellar</span>
                </button>
              )}
              {chain === "solana" && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="wallet-menu-item"
                    disabled={wallets.busy === "solana"}
                    onClick={() => void wallets.connectSolana("Phantom")}
                  >
                    <span>{wallets.busy === "solana" ? "Connecting…" : "Phantom"}</span>
                    <span className="muted small">Solana</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="wallet-menu-item"
                    disabled={wallets.busy === "solana"}
                    onClick={() => void wallets.connectSolana("Solflare")}
                  >
                    <span>{wallets.busy === "solana" ? "Connecting…" : "Solflare"}</span>
                    <span className="muted small">Solana</span>
                  </button>
                </>
              )}
            </div>
          )}

          {activeHint && <p className="notice warn small" role="status">{activeHint}</p>}
          <p className="muted small" style={{ margin: 0 }}>
            Non-custodial: keys never leave your wallet extension.
          </p>
        </div>
      )}
    </div>
  );
}
