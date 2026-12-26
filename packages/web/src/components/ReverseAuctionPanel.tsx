import { useState } from "react";
import type { ChainId } from "../dex/quotes";
import { PresetRow } from "./Presets";

const ROLES = [
  { id: "auditor", name: "Smart Contract Auditor", desc: "Adversarial invariant & reentrancy review", defaultBudget: 50 },
  { id: "tokenomics-lp", name: "Tokenomics & LP Planner", desc: "Uniform clearing & Uniswap/Aerodrome LP lock plan", defaultBudget: 25 },
  { id: "launch-kit", name: "Launch Kit Generator", desc: "Plain-English announcement & transparent receipts", defaultBudget: 20 },
] as const;

export function ReverseAuctionPanel({ chain }: { chain: ChainId }) {
  const [role, setRole] = useState<string>("auditor");
  const [budget, setBudget] = useState<number>(50);
  const [deadlineHours, setDeadlineHours] = useState<string>("24");
  const [status, setStatus] = useState<string | null>(null);

  const selected = ROLES.find((r) => r.id === role) ?? ROLES[0];

  function postAuction() {
    setStatus(
      `Reverse auction drafted on ${chain === "base" ? "Base" : chain === "solana" ? "Solana Devnet" : "Stellar"}: escrowing $${budget} USDC max budget, deadline ${deadlineHours}h, for ${selected.name}. Lowest valid Groth16 bid wins; unused USDC refunds via pull claim.`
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

      <PresetRow
        label="Max budget"
        current={String(budget)}
        onPick={(v) => setBudget(Number(v))}
        options={[
          { label: "$20", value: "20" },
          { label: "$25", value: "25" },
          { label: "$50", value: "50", recommended: true },
          { label: "$100", value: "100" },
        ]}
      />
      <label>
        Auction deadline (hours)
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={168}
          value={deadlineHours}
          onChange={(e) => setDeadlineHours(e.target.value)}
        />
      </label>
      <PresetRow
        label="Deadline"
        current={deadlineHours}
        onPick={setDeadlineHours}
        options={[
          { label: "6h", value: "6" },
          { label: "24h", value: "24", recommended: true },
          { label: "72h", value: "72" },
        ]}
      />

      {status && <div className="receipt">{status}</div>}
    </section>
  );
}
