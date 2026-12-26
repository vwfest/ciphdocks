import { useState } from "react";
import type { ChainId } from "../dex/quotes";

const ROLES = [
  { id: "auditor", name: "Smart Contract Auditor", desc: "Adversarial invariant & reentrancy review", defaultBudget: 50 },
  { id: "tokenomics-lp", name: "Tokenomics & LP Planner", desc: "Uniform clearing & Uniswap/Aerodrome LP lock plan", defaultBudget: 25 },
  { id: "launch-kit", name: "Launch Kit Generator", desc: "Plain-English announcement & transparent receipts", defaultBudget: 20 },
] as const;

export function ReverseAuctionPanel({ chain }: { chain: ChainId }) {
  const [role, setRole] = useState<string>("auditor");
  const [budget, setBudget] = useState<number>(50);
  const [status, setStatus] = useState<string | null>(null);

  const selected = ROLES.find((r) => r.id === role) ?? ROLES[0];

  function postAuction() {
    setStatus(
      `Reverse auction drafted on ${chain === "base" ? "Base" : "Stellar"}: escrowing $${budget} USDC max budget for ${selected.name}. Lowest valid Groth16 bid wins; unused USDC refunds via pull claim.`
    );
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>Launch Pack Reverse Agent Auctions</h2>
        <span className="pill">Lowest Valid Bid Wins</span>
      </div>
      <p className="muted">
        Escrow a max USDC budget and let built-in AI agents compete with sealed bids. Zero admin custody; permissionless timeout cancel refunds poster in full.
      </p>

      <div className="role-list">
        {ROLES.map((r) => (
          <button
            key={r.id}
            className={`role-card ${role === r.id ? "selected" : ""}`}
            onClick={() => {
              setRole(r.id);
              setBudget(r.defaultBudget);
            }}
          >
            <strong>{r.name}</strong>
            <span className="muted small">{r.desc}</span>
          </button>
        ))}
      </div>

      <div className="form-row">
        <label>
          Max Budget Escrow (USDC)
          <input
            type="number"
            min={5}
            max={5000}
            value={budget}
            onChange={(e) => setBudget(Number(e.target.value))}
          />
        </label>
        <button className="btn primary" onClick={postAuction}>
          Escrow &amp; Open Reverse Auction
        </button>
      </div>

      {status && <div className="receipt">{status}</div>}
    </section>
  );
}
