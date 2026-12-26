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
import { LandingPage, type LandingDestination } from "./components/LandingPage";
import { SecurityPage } from "./components/SecurityPage";
import { HowItWorksPage } from "./components/HowItWorksPage";
import "./components/ux-polish.css";
import "./components/landing.css";

type Tab = "launches" | "agents" | "swap";
type InfoView = "how-it-works" | "security";
type View = "overview" | InfoView | Tab;

function isInfoView(value: string | null | undefined): value is InfoView {
  return value === "how-it-works" || value === "security";
}
type LaunchView = "launches" | "create" | "commitments";

const MAINNET_SWAP_ENABLED = isMainnetSwapEnabled(import.meta.env.VITE_ENABLE_MAINNET_SWAP);

const TABS: readonly { id: Tab; label: string }[] = [
  { id: "launches", label: "Launches" },
  { id: "agents", label: "Agents" },
  ...(MAINNET_SWAP_ENABLED ? [{ id: "swap" as const, label: "Swap" }] : []),
];

const VIEWS: readonly { id: View; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "how-it-works", label: "How It Works" },
  ...TABS,
  { id: "security", label: "Security & Audits" },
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

function readViewFromUrl(): View {
  if (typeof window === "undefined") return "overview";
  try {
    const param = new URLSearchParams(window.location.search).get("tab");
    if (!param || param.toLowerCase() === "overview") return "overview";
    const info = param.toLowerCase();
    if (isInfoView(info)) return info;
    return resolveAppTab(param, MAINNET_SWAP_ENABLED);
  } catch {}
  return "overview";
}

function readLaunchViewFromUrl(): LaunchView {
  if (typeof window === "undefined") return "launches";
  try {
    const param = new URLSearchParams(window.location.search).get("view");
    if (param === "create" || param === "commitments") return param;
  } catch {}
  return "launches";
}

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">(readInitialTheme);
  const [chain, setChain] = useState<ChainId>("solana");
  const [selectedTab, setTab] = useState<View>(readViewFromUrl);
  const [launchView, setLaunchView] = useState<LaunchView>(readLaunchViewFromUrl);
  const [navigationCount, setNavigationCount] = useState(0);
  const tab: View = selectedTab === "swap" && !MAINNET_SWAP_ENABLED ? "launches" : selectedTab;
  const isOverview = tab === "overview";
  const wallets = useWallets();
  const tabRefs = useRef<Record<View, HTMLButtonElement | null>>({
    overview: null,
    "how-it-works": null,
    security: null,
    launches: null,
    agents: null,
    swap: null,
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {}
  }, [theme]);

  const navigate = useCallback((requested: View | LandingDestination, fromLanding = false) => {
    const next: View = requested === "overview" || isInfoView(requested)
      ? requested
      : resolveAppTab(requested === "create" || requested === "commitments" ? "launches" : requested, MAINNET_SWAP_ENABLED);
    const nextLaunchView: LaunchView = requested === "create" || requested === "commitments" ? requested : "launches";
    setTab(next);
    setLaunchView(nextLaunchView);
    setNavigationCount((n) => n + 1);
    if (fromLanding && next !== "swap") setChain("solana");
    if (typeof window !== "undefined") {
      try {
        const url = new URL(window.location.href);
        if (next === "overview") url.searchParams.delete("tab");
        else url.searchParams.set("tab", next);
        if (next === "launches" && nextLaunchView !== "launches") url.searchParams.set("view", nextLaunchView);
        else url.searchParams.delete("view");
        url.hash = "";
        if (url.toString() !== window.location.href) window.history.pushState(null, "", url.toString());
      } catch {}
    }
  }, []);

  const selectTab = useCallback((requested: View) => navigate(requested), [navigate]);

  useEffect(() => {
    const onPop = () => {
      setTab(readViewFromUrl());
      setLaunchView(readLaunchViewFromUrl());
      setNavigationCount((n) => n + 1);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (navigationCount === 0) return;
    if (tab === "launches" && launchView === "commitments") {
      document.getElementById("commitment-builder")?.scrollIntoView({ block: "start" });
    } else {
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  }, [navigationCount, tab, launchView]);

  function onTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (index + 1) % VIEWS.length;
    else if (e.key === "ArrowLeft") nextIdx = (index - 1 + VIEWS.length) % VIEWS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = VIEWS.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const target = VIEWS[nextIdx].id;
      selectTab(target);
      tabRefs.current[target]?.focus();
    }
  }

  const isMainnetView = MAINNET_SWAP_ENABLED && tab === "swap";
  const isInfo = isInfoView(tab);

  return (
    <div className={"app " + (isOverview || isInfo ? "dark landing-active" : theme)}>
      <div className="site-header">
      <header className="topbar">
        <div className="brand">
          <button type="button" className="brand-home" onClick={() => selectTab("overview")} aria-label="CiphDocks Overview">
            <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
            <strong>CiphDocks</strong>
          </button>
          <span
            className={"net-pill " + (isMainnetView ? "mainnet" : "testnet")}
            aria-label={isMainnetView ? "Mainnet execution mode" : "Testnet ZK mode"}
          >
            {isMainnetView ? "Mainnet · Swap" : "Testnet · ZK"}
          </span>
        </div>

        <div className="topbar-controls">
          {!isOverview && !isInfo && <div className="segmented" role="group" aria-label="Active chain">
            <button type="button" className={chain === "base" ? "active" : ""} aria-pressed={chain === "base"} onClick={() => setChain("base")}>
              Base
            </button>
            <button type="button" className={chain === "stellar" ? "active" : ""} aria-pressed={chain === "stellar"} onClick={() => setChain("stellar")}>
              Stellar
            </button>
            <button type="button" className={chain === "solana" ? "active" : ""} aria-pressed={chain === "solana"} onClick={() => setChain("solana")}>
              Solana
            </button>
          </div>}

          <WalletBar wallets={wallets} chain={chain} />

          {!isOverview && !isInfo && <button
            type="button"
            className="btn subtle"
            aria-label={"Switch to " + (theme === "dark" ? "light" : "dark") + " theme"}
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "Light" : "Dark"}
          </button>}
        </div>
      </header>

      <div className="site-nav-row">
      <nav className="tabs" role="tablist" aria-label="CiphDocks sections">
        {VIEWS.map((t, i) => {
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
      <span className="site-nav-hint">Open infrastructure · Solana Devnet</span>
      </div>
      {(isOverview || isInfo) && (
        <div className="landing-disclaimer" role="note">
          <strong>Devnet / Testnet Only · Experimental &amp; Unaudited</strong>
          <span>Use test funds only.</span>
        </div>
      )}
      </div>

      {isOverview ? (
        <main className="landing-main">
          <LandingPage onNavigate={(destination) => navigate(destination, true)} swapEnabled={MAINNET_SWAP_ENABLED} />
        </main>
      ) : isInfo ? (
        <main className="landing-main">
          {tab === "security" ? <SecurityPage /> : <HowItWorksPage onNavigate={(destination) => navigate(destination, true)} />}
        </main>
      ) : (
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
            <ForwardLaunchPanel key={launchView} chain={chain} onSelectChain={setChain} wallets={wallets} initialMode={launchView === "create" ? "create" : "launches"} />
            <div id="commitment-builder"><CommitmentBuilder chain={chain} wallets={wallets.state} /></div>
          </div>
        )}

        {tab === "agents" && (
          <div id="panel-agents" role="tabpanel" aria-labelledby="tab-agents" className="container" style={{ padding: 0 }}>
            <div className="two-col two-col-equal">
              <ReverseAuctionPanel chain={chain} />
              <ScoutBudgetPanel chain={chain} />
            </div>
            <Phase2Panel chain={chain} wallets={wallets.state} />
            {chain === "solana" && (
              <div className="card ux-agent-link">
                <h2>AI-agent security proofs</h2>
                <p className="muted">See the rejected Devnet attacks and verify the treasury locks in Security &amp; Audits.</p>
                <button type="button" className="btn" onClick={() => selectTab("security")}>Explore Security &amp; Audits</button>
              </div>
            )}
          </div>
        )}

        {MAINNET_SWAP_ENABLED && tab === "swap" && (
          <div id="panel-swap" role="tabpanel" aria-labelledby="tab-swap">
            <DexSwapWidget chain={chain} onChainChange={setChain} />
          </div>
        )}
      </main>
      )}

      {!isOverview && <footer className="footer">
        {MAINNET_SWAP_ENABLED
          ? "Non-custodial Circle USDC escrow · Browser-local ZK commitments · Client-verified swaps · Zero admin withdrawal"
          : "Devnet / Testnet Only · Experimental & Unaudited · Non-custodial Circle USDC escrow · Browser-local ZK commitments · Zero admin withdrawal"}
      </footer>}
    </div>
  );
}
