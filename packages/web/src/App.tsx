import { useEffect, useState } from "react";
import type { ChainId } from "./dex/quotes";
import { ForwardLaunchPanel } from "./components/ForwardLaunchPanel";
import { ReverseAuctionPanel } from "./components/ReverseAuctionPanel";
import { ScoutBudgetPanel } from "./components/ScoutBudgetPanel";
import { DexSwapWidget } from "./components/DexSwapWidget";
import { DeploymentBanner } from "./components/DeploymentBanner";
import { CommitmentBuilder } from "./components/CommitmentBuilder";
import { WalletBar, useWallets } from "./components/WalletBar";
import { Phase2Panel } from "./components/Phase2Panel";

type Tab = "launches" | "agents" | "scout" | "swap" | "phase2";

interface TourStep {
  tab: Tab;
  chain: ChainId;
  label: string;
}

/** Showcase sequence for the ?tour=1 live auto-tour (livestream mode). */
const TOUR_STEPS: readonly TourStep[] = [
  { tab: "launches", chain: "base", label: "Base · OrbitDex sealed-bid auction & Auto-LP hook" },
  { tab: "launches", chain: "stellar", label: "Stellar · Live Testnet contracts & LPAY sealed-bid auction" },
  { tab: "agents", chain: "base", label: "Agent Auctions · Launch Pack sealed reverse auctions" },
  { tab: "scout", chain: "base", label: "Scout Budget · $5–$20 x402 daily spend caps" },
  { tab: "swap", chain: "base", label: "DEX Swap · In-app swap preview" },
];

const TOUR_STEP_MS = 7000;

function isTourRequested(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("tour") === "1";
  } catch {
    return false;
  }
}

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [chain, setChain] = useState<ChainId>("base");
  const [tab, setTab] = useState<Tab>("launches");
  const wallets = useWallets();

  // Tour mode is opt-in via ?tour=1 only; normal visits never enable it.
  const [tourEnabled] = useState<boolean>(isTourRequested);
  const [tourPaused, setTourPaused] = useState<boolean>(false);
  const [tourStep, setTourStep] = useState<number>(0);
  const tourRunning = tourEnabled && !tourPaused;

  // Advance the tour every 7 seconds while it is running.
  useEffect(() => {
    if (!tourRunning) return;
    const id = window.setInterval(() => {
      setTourStep((s) => (s + 1) % TOUR_STEPS.length);
    }, TOUR_STEP_MS);
    return () => window.clearInterval(id);
  }, [tourRunning]);

  // Apply the current tour step to the tab/chain state.
  useEffect(() => {
    if (!tourRunning) return;
    const step = TOUR_STEPS[tourStep];
    setTab(step.tab);
    setChain(step.chain);
    window.scrollTo({ top: 0 });
  }, [tourRunning, tourStep]);

  // Pause the tour as soon as a real person interacts (trusted pointer/keyboard input).
  useEffect(() => {
    if (!tourRunning) return;
    const pause = (e: Event) => {
      if (e.isTrusted) setTourPaused(true);
    };
    window.addEventListener("pointerdown", pause, true);
    window.addEventListener("keydown", pause, true);
    window.addEventListener("wheel", pause, { capture: true, passive: true });
    window.addEventListener("touchstart", pause, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", pause, true);
      window.removeEventListener("keydown", pause, true);
      window.removeEventListener("wheel", pause, true);
      window.removeEventListener("touchstart", pause, true);
    };
  }, [tourRunning]);

  const step = TOUR_STEPS[tourStep];

  return (
    <div className={`app ${theme}`}>
      <header className="topbar">
        <div className="brand">
          <strong>CiphDocks</strong>
          <span className="muted small">Phase 1 + 2 · Base + Stellar + Solana</span>
        </div>
        <div className="row gap">
          {tourEnabled && (
            <span
              className={`tour-badge${tourPaused ? " paused" : ""}`}
              role="status"
              aria-live="polite"
              title={tourPaused ? "Live tour paused by interaction" : step.label}
            >
              <span className="tour-dot" aria-hidden="true" />
              {tourPaused ? "Live Tour · paused" : `Live Tour · ${tourStep + 1}/${TOUR_STEPS.length}`}
            </span>
          )}
          <div className="segmented">
            <button className={chain === "base" ? "active" : ""} onClick={() => setChain("base")}>
              Base
            </button>
            <button className={chain === "stellar" ? "active" : ""} onClick={() => setChain("stellar")}>
              Stellar
            </button>
            <button className={chain === "solana" ? "active" : ""} onClick={() => setChain("solana")}>
              Solana
            </button>
          </div>
          <button
            className="btn subtle"
            aria-label="Toggle theme"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
      </header>

      <WalletBar wallets={wallets} />

      <nav className="tabs">
        <button className={tab === "launches" ? "active" : ""} onClick={() => setTab("launches")}>Launches</button>
        <button className={tab === "agents" ? "active" : ""} onClick={() => setTab("agents")}>Agent Auctions</button>
        <button className={tab === "scout" ? "active" : ""} onClick={() => setTab("scout")}>Scout Budget</button>
        <button className={tab === "swap" ? "active" : ""} onClick={() => setTab("swap")}>DEX Swap</button>
        <button className={tab === "phase2" ? "active" : ""} onClick={() => setTab("phase2")}>Phase 2</button>
      </nav>

      {tourEnabled && !tourPaused && (
        <div className="tour-caption muted small" aria-hidden="true">{step.label}</div>
      )}

      <main className="container">
        <DeploymentBanner chain={chain} />
        {tab === "launches" && (
          <>
            <ForwardLaunchPanel chain={chain} />
            <CommitmentBuilder chain={chain} wallets={wallets.state} />
          </>
        )}
        {tab === "agents" && <ReverseAuctionPanel chain={chain} />}
        {tab === "scout" && <ScoutBudgetPanel chain={chain} />}
        {tab === "swap" && <DexSwapWidget chain={chain} />}
        {tab === "phase2" && <Phase2Panel />}
      </main>

      <footer className="footer">
        Non-custodial Circle USDC escrow · Zero admin withdrawal · Pull refunds · Permissionless timeout cancel
      </footer>
    </div>
  );
}
