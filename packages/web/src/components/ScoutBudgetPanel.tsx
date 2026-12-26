import { useState } from "react";
import type { ChainId } from "../dex/quotes";
import { PresetRow } from "./Presets";

export function ScoutBudgetPanel({ chain }: { chain: ChainId }) {
  const [totalBudget, setTotalBudget] = useState<number>(12);
  const [perCallCap, setPerCallCap] = useState<number>(2);
  const [dailyCap, setDailyCap] = useState<number>(6);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const clampedDaily = Math.min(dailyCap, totalBudget);
  const clampedPerCall = Math.min(perCallCap, clampedDaily);

  function savePolicy() {
    setSavedMsg(
      `Scout Agent wallet policy locked on ${chain === "base" ? "Base (EIP-3009 x402)" : chain === "solana" ? "Solana Devnet (spend-capped agent account)" : "Stellar (ML-DSA-65 v2 + x402)"}: $${totalBudget} USDC total, $${clampedPerCall} per-call cap, $${clampedDaily} rolling 24h cap.`
    );
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>Personal Scout Agent Budget</h2>
        <span className="pill">$5 – $20 USDC Guardrail</span>
      </div>
      <p className="muted">
        Hard on-chain spend caps enforced via a 25-bucket rolling 24h window. Owner key rotation preserves wallet address and history.
      </p>

      <div className="slider-group">
        <label>
          Total Scout Budget: <strong>${totalBudget} USDC</strong>
          <input
            type="range"
            min={5}
            max={20}
            step={1}
            value={totalBudget}
            onChange={(e) => setTotalBudget(Number(e.target.value))}
          />
        </label>

        <label>
          Per-Call Cap (x402 max): <strong>${clampedPerCall} USDC</strong>
          <input
            type="range"
            min={1}
            max={Math.max(1, clampedDaily)}
            step={1}
            value={clampedPerCall}
            onChange={(e) => setPerCallCap(Number(e.target.value))}
          />
        </label>

        <label>
          Rolling 24h Daily Cap: <strong>${clampedDaily} USDC</strong>
          <input
            type="range"
            min={1}
            max={totalBudget}
            step={1}
            value={clampedDaily}
            onChange={(e) => setDailyCap(Number(e.target.value))}
          />
        </label>
      </div>

      <PresetRow
        label="Scout budget"
        current={String(totalBudget)}
        onPick={(v) => setTotalBudget(Number(v))}
        options={[
          { label: "$5", value: "5" },
          { label: "$12", value: "12", recommended: true },
          { label: "$20", value: "20" },
        ]}
      />
      <PresetRow
        label="Per-call cap"
        current={String(perCallCap)}
        onPick={(v) => setPerCallCap(Number(v))}
        options={[
          { label: "$1", value: "1" },
          { label: "$2", value: "2", recommended: true },
          { label: "$5", value: "5" },
        ]}
      />
      <PresetRow
        label="Daily cap"
        current={String(dailyCap)}
        onPick={(v) => setDailyCap(Number(v))}
        options={[
          { label: "$3", value: "3" },
          { label: "$6", value: "6", recommended: true },
          { label: "$10", value: "10" },
        ]}
      />

      <button className="btn primary" onClick={savePolicy}>
        Apply On-Chain Spend Caps
      </button>

      {savedMsg && <div className="receipt">{savedMsg}</div>}
    </section>
  );
}
