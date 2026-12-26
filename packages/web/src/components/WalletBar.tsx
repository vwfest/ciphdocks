import { useCallback, useEffect, useState } from "react";

export interface WalletState {
  base: { address: string | null; chainId: string | null };
  stellar: { address: string | null; network: string | null };
}

interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
  removeListener?(event: string, handler: (...args: unknown[]) => void): void;
}

interface FreighterBridge {
  isConnected?: () => Promise<unknown>;
  requestAccess?: () => Promise<unknown>;
  getAddress?: () => Promise<unknown>;
  getNetwork?: () => Promise<unknown>;
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
    freighterApi?: FreighterBridge;
    freighter?: FreighterBridge;
  }
}

export const BASE_SEPOLIA_HEX = "0x14a34";
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const STELLAR_ADDRESS = /^[GC][A-Z2-7]{55}$/;

export function truncate(addr: string): string {
  return addr.length > 12 ? addr.slice(0, 6) + "…" + addr.slice(-4) : addr;
}

function evmNetworkLabel(chainId: string | null): string {
  if (!chainId) return "Unknown network";
  const n = Number.parseInt(chainId, 16);
  if (n === 84532) return "Base Sepolia";
  if (n === 8453) return "Base";
  if (n === 1) return "Ethereum";
  return Number.isFinite(n) ? "Chain " + n : "Unknown network";
}

/** Freighter injects window.freighterApi (v3+) — fall back to legacy window.freighter. */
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
  const [busy, setBusy] = useState<"base" | "stellar" | null>(null);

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
      setBaseHint("install");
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
      setBaseHint("rejected");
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
      setBaseHint("switch_failed");
    }
  }, []);

  const connectStellar = useCallback(async () => {
    const api = freighter();
    if (!api) {
      setStellarHint("install");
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
      setStellarHint("rejected");
    } finally {
      setBusy(null);
    }
  }, []);

  const state: WalletState = {
    base: { address: baseAddress, chainId: baseChain },
    stellar: { address: stellarAddress, network: stellarNetwork },
  };

  return { state, baseHint, stellarHint, busy, connectBase, connectStellar, switchToBaseSepolia };
}

export function WalletBar({ wallets }: { wallets: ReturnType<typeof useWallets> }) {
  const { state, baseHint, stellarHint, busy, connectBase, connectStellar, switchToBaseSepolia } = wallets;
  const onBaseSepolia = state.base.chainId !== null && Number.parseInt(state.base.chainId, 16) === 84532;
  const stellarIsTestnet = state.stellar.network === null || /testnet/i.test(state.stellar.network);

  return (
    <div className="wallet-bar" aria-label="Wallet connections">
      <div className="wallet-slot">
        {state.base.address ? (
          <>
            <span className="wallet-addr" title={state.base.address}>Base · {truncate(state.base.address)}</span>
            <span className={"badge" + (onBaseSepolia ? "" : " warn")}>{evmNetworkLabel(state.base.chainId)}</span>
            {!onBaseSepolia && (
              <button className="btn subtle small-btn" onClick={switchToBaseSepolia}>Switch to Base Sepolia</button>
            )}
          </>
        ) : (
          <button className="btn subtle small-btn" onClick={connectBase} disabled={busy === "base"}>
            {busy === "base" ? "Connecting…" : "Connect Base wallet"}
          </button>
        )}
        {baseHint === "install" && (
          <span className="muted small">
            No EVM wallet detected. Install{" "}
            <a href="https://www.coinbase.com/wallet/downloads" target="_blank" rel="noopener noreferrer">Coinbase Wallet</a>
            {" "}or{" "}
            <a href="https://metamask.io/download/" target="_blank" rel="noopener noreferrer">MetaMask</a>.
          </span>
        )}
        {baseHint === "rejected" && <span className="muted small">Base wallet connection was cancelled or failed.</span>}
        {baseHint === "switch_failed" && <span className="muted small">Could not switch to Base Sepolia (chain 84532).</span>}
      </div>

      <div className="wallet-slot">
        {state.stellar.address ? (
          <>
            <span className="wallet-addr" title={state.stellar.address}>Stellar · {truncate(state.stellar.address)}</span>
            <span className={"badge" + (stellarIsTestnet ? "" : " warn")}>
              {state.stellar.network ? state.stellar.network : "Testnet"}
            </span>
          </>
        ) : (
          <button className="btn subtle small-btn" onClick={connectStellar} disabled={busy === "stellar"}>
            {busy === "stellar" ? "Connecting…" : "Connect Freighter"}
          </button>
        )}
        {stellarHint === "install" && (
          <span className="muted small">
            Freighter not detected.{" "}
            <a href="https://www.freighter.app/" target="_blank" rel="noopener noreferrer">Install Freighter</a>.
          </span>
        )}
        {stellarHint === "rejected" && <span className="muted small">Freighter connection was cancelled or failed.</span>}
      </div>
    </div>
  );
}
