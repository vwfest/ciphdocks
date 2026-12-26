import { useState } from "react";
import type { ChainId } from "./dex/quotes";
import { ForwardLaunchPanel } from "./components/ForwardLaunchPanel";
import { ReverseAuctionPanel } from "./components/ReverseAuctionPanel";
import { ScoutBudgetPanel } from "./components/ScoutBudgetPanel";
import { DexSwapWidget } from "./components/DexSwapWidget";
import { DeploymentBanner } from "./components/DeploymentBanner";

type Tab = "launches" | "agents" | "scout" | "swap";

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [chain, setChain] = useState<ChainId>("base");
  const [tab, setTab] = useState<Tab>("launches");

  return (
    <div className={`app ${theme}`}>
      <header className="topbar">
        <div className="brand">
          <strong>CiphDocks</strong>
          <span className="muted small">Phase 1 · Base + Stellar</span>
        </div>
        <div className="row gap">
          <div className="segmented">
            <button className={chain === "base" ? "active" : ""} onClick={() => setChain("base")}>
              Base
            </button>
            <button className={chain === "stellar" ? "active" : ""} onClick={() => setChain("stellar")}>
              Stellar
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

      <nav className="tabs">
        <button className={tab === "launches" ? "active" : ""} onClick={() => setTab("launches")}>Launches</button>
        <button className={tab === "agents" ? "active" : ""} onClick={() => setTab("agents")}>Agent Auctions</button>
        <button className={tab === "scout" ? "active" : ""} onClick={() => setTab("scout")}>Scout Budget</button>
        <button className={tab === "swap" ? "active" : ""} onClick={() => setTab("swap")}>DEX Swap</button>
      </nav>

      <main className="container">
        <DeploymentBanner chain={chain} />
        {tab === "launches" && <ForwardLaunchPanel chain={chain} />}
        {tab === "agents" && <ReverseAuctionPanel chain={chain} />}
        {tab === "scout" && <ScoutBudgetPanel chain={chain} />}
        {tab === "swap" && <DexSwapWidget chain={chain} />}
      </main>

      <footer className="footer">
        Non-custodial Circle USDC escrow · Zero admin withdrawal · Pull refunds · Permissionless timeout cancel
      </footer>
    </div>
  );
}
