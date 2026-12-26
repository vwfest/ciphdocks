import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ChainId } from "./dex/quotes";
import { ForwardLaunchPanel } from "./components/ForwardLaunchPanel";
import { ReverseAuctionPanel } from "./components/ReverseAuctionPanel";
import { ScoutBudgetPanel } from "./components/ScoutBudgetPanel";
import { DexSwapWidget } from "./components/DexSwapWidget";
import { DeploymentBanner } from "./components/DeploymentBanner";
import { CommitmentBuilder } from "./components/CommitmentBuilder";
import { WalletBar, useWallets } from "./components/WalletBar";
import { Phase2Panel } from "./components/Phase2Panel";
import { isMainnetSwapEnabled, resolveAppTab } from "./mainnet-swap";

type Tab = "launches" | "agents" | "swap";

const MAINNET_SWAP_ENABLED = isMainnetSwapEnabled(import.meta.env.VITE_ENABLE_MAINNET_SWAP);

const TABS: readonly { id: Tab; label: string }[] = [
  { id: "launches", label: "Launches" },
  { id: "agents", label: "Agents" },
  ...(MAINNET_SWAP_ENABLED ? [{ id: "swap" as const, label: "Swap" }] : []),
];

const THEME_STORAGE_KEY = "ciphdocks-theme";

function readInitialTheme(): "dark" | "light" {
  if (typeof window === "undefined") return "dark";
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "dark" || saved === "light") return saved;
    if (window.matchMedia?.("(prefers-color-scheme: light)").matches) return "light";
  } catch {}
  return "dark";
}

function readTabFromUrl(): Tab {
  if (typeof window === "undefined") return "launches";
  try {
    const param = new URLSearchParams(window.location.search).get("tab");
    return resolveAppTab(param, MAINNET_SWAP_ENABLED);
  } catch {}
  return "launches";
}

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">(readInitialTheme);
  const [chain, setChain] = useState<ChainId>("solana");
  const [selectedTab, setTab] = useState<Tab>(readTabFromUrl);
  const tab: Tab = selectedTab === "swap" && !MAINNET_SWAP_ENABLED ? "launches" : selectedTab;
  const wallets = useWallets();
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({
    launches: null,
    agents: null,
    swap: null,
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {}
  }, [theme]);

  const selectTab = useCallback((requested: Tab) => {
    const next = resolveAppTab(requested, MAINNET_SWAP_ENABLED);
    setTab(next);
    if (typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("tab", next);
        window.history.replaceState(null, "", url.toString());
      } catch {}
    }
  }, []);

  useEffect(() => {
    const onPop = () => setTab(readTabFromUrl());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function onTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (index + 1) % TABS.length;
    else if (e.key === "ArrowLeft") nextIdx = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = TABS.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const target = TABS[nextIdx].id;
      selectTab(target);
      tabRefs.current[target]?.focus();
    }
  }

  const isMainnetView = MAINNET_SWAP_ENABLED && tab === "swap";

  return (
    <div className={"app " + theme}>
      <header className="topbar">
        <div className="brand">
          <strong>CiphDocks</strong>
          <span
            className={"net-pill " + (isMainnetView ? "mainnet" : "testnet")}
            aria-label={isMainnetView ? "Mainnet execution mode" : "Testnet ZK mode"}
          >
            {isMainnetView ? "Mainnet · Swap" : "Testnet · ZK"}
          </span>
        </div>

        <div className="topbar-controls">
          <div className="segmented" role="group" aria-label="Active chain">
            <button type="button" className={chain === "base" ? "active" : ""} aria-pressed={chain === "base"} onClick={() => setChain("base")}>
              Base
            </button>
            <button type="button" className={chain === "stellar" ? "active" : ""} aria-pressed={chain === "stellar"} onClick={() => setChain("stellar")}>
              Stellar
            </button>
            <button type="button" className={chain === "solana" ? "active" : ""} aria-pressed={chain === "solana"} onClick={() => setChain("solana")}>
              Solana
            </button>
          </div>

          <WalletBar wallets={wallets} chain={chain} />

          <button
            type="button"
            className="btn subtle"
            aria-label={"Switch to " + (theme === "dark" ? "light" : "dark") + " theme"}
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
      </header>

      <nav className="tabs" role="tablist" aria-label="CiphDocks sections">
        {TABS.map((t, i) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              ref={(el) => { tabRefs.current[t.id] = el; }}
              id={"tab-" + t.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={"panel-" + t.id}
              tabIndex={active ? 0 : -1}
              className={active ? "active" : ""}
              onClick={() => selectTab(t.id)}
              onKeyDown={(e) => onTabKeyDown(e, i)}
            >
              {t.label}
            </button>
          );
        })}
      </nav>

      <main className="container">
        {!MAINNET_SWAP_ENABLED && (
          <div className="swap-warning" role="note" style={{ marginBottom: 16 }}>
            <strong>Devnet / Testnet Only · Experimental &amp; Unaudited</strong>
          </div>
        )}
        <div className="hero-intro">
          <div>
            {MAINNET_SWAP_ENABLED ? (
              <>
                <h1>Private Sealed-Bid Launchpad, AI Agents &amp; Verified Swaps</h1>
                <p>
                  Non-custodial Circle USDC auctions with browser-computed BN254 Poseidon commitments, wallet-authenticated x402 agent budgets, and client-verified multi-chain swaps.
                </p>
              </>
            ) : (
              <>
                <h1>Private Sealed-Bid Launchpad &amp; AI Agents</h1>
                <p>
                  Non-custodial Circle USDC auctions with browser-computed BN254 Poseidon commitments and wallet-authenticated x402 agent budgets on Devnet and Testnet.
                </p>
              </>
            )}
          </div>
        </div>

        {/* Contract deployment notices apply only to the testnet tabs. */}
        {(tab === "launches" || tab === "agents") && <DeploymentBanner chain={chain} />}

        {tab === "launches" && (
          <div id="panel-launches" role="tabpanel" aria-labelledby="tab-launches" className="two-col">
            <ForwardLaunchPanel chain={chain} onSelectChain={setChain} wallets={wallets} />
            <CommitmentBuilder chain={chain} wallets={wallets.state} />
          </div>
        )}

        {tab === "agents" && (
          <div id="panel-agents" role="tabpanel" aria-labelledby="tab-agents" className="container" style={{ padding: 0 }}>
            <div className="two-col two-col-equal">
              <ReverseAuctionPanel chain={chain} />
              <ScoutBudgetPanel chain={chain} />
            </div>
            <Phase2Panel chain={chain} wallets={wallets.state} />
          </div>
        )}

        {MAINNET_SWAP_ENABLED && tab === "swap" && (
          <div id="panel-swap" role="tabpanel" aria-labelledby="tab-swap">
            <DexSwapWidget chain={chain} onChainChange={setChain} />
          </div>
        )}
      </main>

      <footer className="footer">
        {MAINNET_SWAP_ENABLED
          ? "Non-custodial Circle USDC escrow · Browser-local ZK commitments · Client-verified swaps · Zero admin withdrawal"
          : "Devnet / Testnet Only · Experimental & Unaudited · Non-custodial Circle USDC escrow · Browser-local ZK commitments · Zero admin withdrawal"}
      </footer>
    </div>
  );
}
