import { useCallback, useEffect, useRef, useState } from "react";
import type { ChainId } from "../dex/quotes";
import { detectFreighter } from "../dex/execution";
import {
  TEST_NETWORK, NETWORK_LABELS, canonicalNetwork, validWalletAddress, shortAddress, displayBalance,
  type BalanceResponse, type WalletBalance,
} from "../dex/balances";

type AnyProvider = {
  connect?: () => Promise<{ publicKey?: { toString(): string } } | void>;
  publicKey?: { toString(): string } | null;
  request?: (args: { method: string }) => Promise<unknown>;
  requestAccess?: () => Promise<unknown>;
  getAddress?: () => Promise<unknown>;
  getNetwork?: () => Promise<unknown>;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, handler: (...args: unknown[]) => void) => void;
  off?: (event: string, handler: (...args: unknown[]) => void) => void;
};

const WALLET_NAMES: Record<ChainId, string> = {
  solana: "Phantom / Solflare",
  stellar: "Freighter",
  base: "MetaMask / Coinbase Wallet",
};

function providers(chain: ChainId): AnyProvider | null {
  const w = window as unknown as {
    phantom?: { solana?: AnyProvider };
    solana?: AnyProvider;
    solflare?: AnyProvider;
    freighterApi?: AnyProvider;
    freighter?: AnyProvider;
    ethereum?: AnyProvider;
  };
  if (chain === "solana") {
    return [w.phantom?.solana, w.solana, w.solflare].find((p) => p && typeof p.connect === "function") ?? null;
  }
  if (chain === "stellar") {
    return [w.freighterApi, w.freighter].find((p) => p && (typeof p.requestAccess === "function" || typeof p.getAddress === "function")) ?? null;
  }
  return w.ethereum && typeof w.ethereum.request === "function" ? w.ethereum : null;
}

function field(value: unknown, key: string): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = (value as Record<string, unknown>)[key];
    return typeof v === "string" ? v : null;
  }
  return null;
}

const ERRORS: Record<string, string> = {
  invalid_address: "Enter a valid public address for this chain.",
  invalid_network: "This network is not supported for this chain.",
  rate_limited: "Too many requests. Please wait a minute and try again.",
  upstream_timeout: "The blockchain network timed out. No balances were loaded; please try again.",
  balance_upstream_unavailable: "The blockchain network is unavailable. No balances were loaded; please try again.",
  balance_capacity_exceeded: "Balance checks are busy. Please try again shortly.",
};

export function useSwapBalances(chain: ChainId, onClearAmount: () => void) {
  const [network, setNetworkState] = useState("mainnet");
  const [address, setAddressState] = useState("");
  const [data, setData] = useState<BalanceResponse | null>(null);
  const [showUnverified, setShowUnverified] = useState(false);
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [connected, setConnected] = useState<AnyProvider | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const clearAmountRef = useRef(onClearAmount);
  clearAmountRef.current = onClearAmount;
  const context = useRef({ chain, network });
  context.current = { chain, network };

  const invalidate = useCallback(() => {
    seq.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    setData(null);
    setLoading(false);
    setConnecting(false);
    setError(null);
    setHint(null);
    setShowUnverified(false);
  }, []);

  const clear = useCallback(() => {
    invalidate();
    setAddressState("");
    setConnected(null);
    clearAmountRef.current();
  }, [invalidate]);

  useEffect(() => {
    invalidate();
    setAddressState("");
    setConnected(null);
    setNetworkState("mainnet");
    return () => {
      seq.current++;
      abortRef.current?.abort();
    };
  }, [chain, invalidate]);

  const scan = useCallback(async (value: string, net: string, include: boolean, preserve = false) => {
    const a = value.trim();
    seq.current++;
    const id = seq.current;
    abortRef.current?.abort();
    if (!preserve) setData(null);
    setError(null);
    setLoading(false);
    if (!validWalletAddress(chain, a)) {
      setData(null);
      setError(ERRORS.invalid_address);
      inputRef.current?.focus();
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 10000);
    setLoading(true);
    try {
      const params = new URLSearchParams({ chain, address: a, network: net, includeUnverified: String(include) });
      const res = await fetch("/api/swap/balances?" + params.toString(), { signal: controller.signal, cache: "no-store" });
      const body = await res.json();
      if (id !== seq.current) return;
      if (!res.ok) {
        setData(null);
        setError(ERRORS[body?.error] ?? "Could not load balances. Please try again.");
        return;
      }
      const result = body as BalanceResponse;
      const sameAddress = chain === "base" ? result.address?.toLowerCase() === a.toLowerCase() : result.address === a;
      if (result.chain !== chain || result.network !== canonicalNetwork(chain, net) || !sameAddress || !Array.isArray(result.balances)) {
        throw new Error("unexpected response");
      }
      setData(result);
      setShowUnverified(include);
    } catch {
      if (id === seq.current) {
        setData(null);
        setError(controller.signal.aborted ? ERRORS.upstream_timeout : "Could not load balances. Please try again.");
      }
    } finally {
      window.clearTimeout(timer);
      if (id === seq.current) setLoading(false);
    }
  }, [chain]);

  const setAddress = (value: string) => {
    invalidate();
    setConnected(null);
    setAddressState(value);
    clearAmountRef.current();
  };

  const setNetwork = (net: string) => {
    invalidate();
    setNetworkState(net);
    clearAmountRef.current();
    if (address.trim()) void scan(address, net, false);
  };

  const connect = async (choice?: "phantom" | "solflare") => {
    let provider = providers(chain);
    if (chain === "solana" && choice) {
      const w = window as unknown as { phantom?: { solana?: AnyProvider }; solflare?: AnyProvider };
      const selected = choice === "phantom" ? w.phantom?.solana : w.solflare;
      provider = selected && typeof selected.connect === "function" ? selected : null;
    }
    if (chain === "stellar" && !provider) {
      provider = await detectFreighter();
      if (context.current.chain !== chain) return;
    }
    if (!provider) {
      setHint("No " + WALLET_NAMES[chain] + " wallet extension detected. Paste your public address below to scan balances without an extension.");
      inputRef.current?.focus();
      return;
    }
    invalidate();
    setAddressState("");
    setConnected(null);
    clearAmountRef.current();
    const id = seq.current;
    setConnecting(true);
    try {
      let found: string | null = null;
      let detectedNetwork: string | null = null;
      let walletNetwork: string | null = null;
      if (chain === "solana") {
        const result = await provider.connect!();
        const key = result && typeof result === "object" && result.publicKey ? result.publicKey : provider.publicKey;
        found = key && typeof key.toString === "function" ? key.toString() : null;
      } else if (chain === "stellar") {
        if (typeof provider.requestAccess === "function") {
          const access = await provider.requestAccess();
          if (access && typeof access === "object" && (access as { error?: unknown }).error) throw new Error("rejected");
          found = field(access, "address");
        } else if (typeof provider.getAddress === "function") {
          found = field(await provider.getAddress(), "address");
        }
        if (typeof provider.getNetwork === "function") {
          try {
            walletNetwork = field(await provider.getNetwork(), "network");
            if (walletNetwork && /^(PUBLIC|MAINNET)$/i.test(walletNetwork)) detectedNetwork = "mainnet";
            else if (walletNetwork && /^TESTNET$/i.test(walletNetwork)) detectedNetwork = "testnet";
          } catch { /* Keep the selected network if the wallet does not report one. */ }
        }
      } else {
        const accounts = await provider.request!({ method: "eth_requestAccounts" });
        found = Array.isArray(accounts) && typeof accounts[0] === "string" ? accounts[0] : null;
        try {
          const cid = await provider.request!({ method: "eth_chainId" });
          if (typeof cid === "string" && /^0x[0-9a-f]+$/i.test(cid)) {
            const n = Number.parseInt(cid, 16);
            if (n === 8453) detectedNetwork = "mainnet";
            else if (n === 84532) detectedNetwork = "testnet";
            else walletNetwork = "another network";
          }
        } catch { /* The selected Base network remains available. */ }
      }
      if (id !== seq.current || context.current.chain !== chain) return;
      if (!validWalletAddress(chain, found)) throw new Error("invalid wallet address");
      const net = detectedNetwork ?? network;
      setAddressState(found);
      setNetworkState(net);
      setConnected(provider);
      if (walletNetwork && !detectedNetwork) {
        setHint("Your wallet is on " + walletNetwork + ". Showing " + NETWORK_LABELS[canonicalNetwork(chain, net)] + " balances for the selected chain.");
      }
      setConnecting(false);
      await scan(found, net, false);
    } catch {
      if (id === seq.current) {
        setError("Wallet connection was cancelled or failed. You can paste a public address instead.");
        inputRef.current?.focus();
      }
    } finally {
      if (id === seq.current) setConnecting(false);
    }
  };

  useEffect(() => {
    if (!connected || typeof connected.on !== "function") return;
    const changed = () => {
      clear();
      setHint("Your wallet account or network changed. Connect again or scan a public address.");
    };
    const events = chain === "base" ? ["accountsChanged", "chainChanged"] : chain === "solana" ? ["accountChanged", "disconnect"] : [];
    for (const e of events) connected.on(e, changed);
    return () => {
      for (const e of events) {
        if (connected.removeListener) connected.removeListener(e, changed);
        else connected.off?.(e, changed);
      }
    };
  }, [connected, chain, clear]);

  const toggleUnverified = (include: boolean) => {
    if (!data) return;
    if (!include) {
      seq.current++;
      abortRef.current?.abort();
      setLoading(false);
      setShowUnverified(false);
      setData({ ...data, balances: data.balances.filter((b) => b.verified) });
      return;
    }
    void scan(address, network, true, true);
  };

  // Never expose data belonging to a previous chain during a render before effects run.
  const currentData = data && data.chain === chain && data.network === canonicalNetwork(chain, network) ? data : null;
  const visibleBalances = currentData ? currentData.balances.filter((b) => b.verified || showUnverified) : [];

  return {
    chain, network, address, data: currentData, visibleBalances, showUnverified, loading, connecting,
    error, hint, connected: connected !== null, provider: connected, inputRef,
    scan: () => void scan(address, network, showUnverified),
    setAddress, setNetwork, connect, clear, toggleUnverified,
  };
}

export type SwapBalances = ReturnType<typeof useSwapBalances>;

export function canSelectBalance(b: WalletBalance): boolean {
  return !b.address.startsWith("liquidity_pool:") && !(b.verified && !b.tokenId);
}

export function SwapWalletBalances({ wallet, selectedKey, onPick }: {
  wallet: SwapBalances;
  selectedKey: string | null;
  onPick: (balance: WalletBalance) => void;
}) {
  const { chain, data } = wallet;
  const chainName = chain === "solana" ? "Solana" : chain === "stellar" ? "Stellar" : "Base";
  return (
    <div className="swap-wallet" aria-label="Wallet and balances">
      <div className="row between gap">
        <strong>Wallet &amp; Balances</strong>
        <span className="badge">Read-only balance check · No signing required</span>
      </div>
      <div className="swap-wallet-connect">
        <button type="button" className="btn primary" onClick={() => void wallet.connect()} disabled={wallet.connecting}>
          {wallet.connecting ? "Connecting…" : "Connect " + chainName + " Wallet"}
        </button>
        {chain === "solana" && !wallet.connected && (
          <>
            <button type="button" className="btn subtle" disabled={wallet.connecting} onClick={() => void wallet.connect("phantom")}>Phantom</button>
            <button type="button" className="btn subtle" disabled={wallet.connecting} onClick={() => void wallet.connect("solflare")}>Solflare</button>
          </>
        )}
        <select aria-label="Balance network" value={wallet.network} onChange={(e) => wallet.setNetwork(e.target.value)} disabled={wallet.connecting}>
          <option value="mainnet">Mainnet</option>
          <option value={TEST_NETWORK[chain]}>{NETWORK_LABELS[canonicalNetwork(chain, TEST_NETWORK[chain])]}</option>
        </select>
        {(wallet.address || data || wallet.loading || wallet.connecting) && (
          <button type="button" className="btn subtle" onClick={wallet.clear}>Disconnect / Clear</button>
        )}
      </div>
      <form className="swap-wallet-scan" onSubmit={(e) => { e.preventDefault(); wallet.scan(); }}>
        <input
          ref={wallet.inputRef}
          type="text"
          aria-label={chainName + " public address"}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={100}
          value={wallet.address}
          onChange={(e) => wallet.setAddress(e.target.value)}
          placeholder={chain === "base" ? "Or paste a public Base address (0x…)" : chain === "stellar" ? "Or paste a public Stellar address (G…)" : "Or paste a public Solana address"}
        />
        <button type="submit" className="btn" disabled={wallet.loading || wallet.connecting}>{wallet.loading ? "Scanning…" : "Scan Balances"}</button>
      </form>
      {wallet.hint && <p className="muted small" role="status">{wallet.hint}</p>}
      {wallet.error && <div className="receipt error" role="alert">{wallet.error}</div>}
      {wallet.loading && <p className="muted small" role="status">Reading balances from {chainName}…</p>}
      {data && (
        <div className="swap-wallet-results" aria-live="polite">
          <p className="muted small">
            {wallet.connected ? "Connected: " : "Viewing: "}<span title={data.address}>{shortAddress(data.address)}</span>
            {" · "}{chainName} {NETWORK_LABELS[data.network] ?? data.network}
            {chain === "base" ? " · ETH and curated tokens" : ""}
          </p>
          {data.partial && (
            <div className="receipt error" role="alert">
              Partial results: some balances could not be read ({(data.failedComponents ?? []).join(", ")}). Missing balances are unknown, not zero. Scan again to retry.
            </div>
          )}
          {wallet.visibleBalances.length > 0 ? (
            <div className="preset-chips" aria-label="Detected wallet balances">
              {wallet.visibleBalances.map((b) => {
                const key = (b.isNative ? "native:" : "token:") + b.address;
                const selectable = canSelectBalance(b);
                return (
                  <button
                    key={key}
                    type="button"
                    className={"preset-chip swap-balance-chip" + (selectedKey === key ? " active" : "") + (!b.verified ? " unverified" : "")}
                    aria-pressed={selectedKey === key}
                    disabled={!selectable}
                    title={b.symbol + " · " + b.formattedBalance + " · " + b.address + (!selectable ? " · Separate wrapped or liquidity balance; not a distinct swap selection" : "")}
                    onClick={() => onPick(b)}
                  >
                    <span>{b.verified ? b.symbol : "Unverified " + shortAddress(b.address)}</span>
                    <span>{displayBalance(b.formattedBalance)}</span>
                    {b.frozen && <span>· frozen/restricted</span>}
                  </button>
                );
              })}
            </div>
          ) : !data.partial ? (
            <p className="muted small">{data.funded ? "No verified non-zero balances found." : "No funds found for this address on this network."}</p>
          ) : null}
          {wallet.visibleBalances.some((b) => !canSelectBalance(b)) && (
            <p className="muted small">Wrapped native tokens and liquidity pool shares are shown for reference and cannot be selected separately here.</p>
          )}
          {data.unverifiedCount > 0 && (
            <label className="swap-wallet-toggle">
              <input type="checkbox" checked={wallet.showUnverified} disabled={wallet.loading && !wallet.showUnverified} onChange={(e) => wallet.toggleUnverified(e.target.checked)} />
              <span>Show unverified tokens ({data.unverifiedCount})</span>
            </label>
          )}
          {wallet.showUnverified && data.unverifiedCount > 0 && (
            <p className="small"><span className="badge warn">Warning: unverified tokens may be spam or scams. Do not trust unexpected airdrops.</span></p>
          )}
          {data.truncated && <p className="muted small">Only the first 200 unverified tokens are shown.</p>}
        </div>
      )}
    </div>
  );
}
