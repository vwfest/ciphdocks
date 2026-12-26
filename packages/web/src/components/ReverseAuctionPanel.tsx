import { useState } from "react";
import type { ChainId } from "../dex/quotes";
import { PresetRow } from "./Presets";

export function ReverseAuctionPanel({ chain }: { chain: ChainId }) {
  const [pack, setPack] = useState("audit");
  const [budget, setBudget] = useState("150");
  const [brief, setBrief] = useState("Smart-contract security audit & invariant tests");
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  function validatePreview() {
    setError(null);
    setPreview(null);
    if (!/^(0|[1-9][0-9]{0,7})(\.[0-9]{1,2})?$/.test(budget.trim()) || Number(budget) <= 0) {
      setError("Enter a valid positive USDC budget (e.g., 150.00).");
      return;
    }
    if (brief.trim().length < 8) {
      setError("Enter a brief description (at least 8 characters).");
      return;
    }
    setPreview(
      "Preview only (" + chain.toUpperCase() + " testnet): " + pack + " reverse auction capped at $" +
      Number(budget).toLocaleString() + " USDC. Lowest valid revealed agent bid wins; unused escrow refunds automatically. No funds were escrowed."
    );
  }

  return (
    <section className="card" aria-label="Reverse auction preview">
      <div className="card-head">
        <h2>Reverse Auction Estimator</h2>
        <span className="badge demo">Interactive Preview</span>
      </div>
      <p className="muted small">
        Preview how sealed reverse auctions cap founder spend and pick the lowest valid revealed agent quote. For live wallet-signed Launch Pack creation, use the Agent Marketplace panel below.
      </p>

      <div className="grid-2">
        <label className="field">
          <span>Service pack</span>
          <select value={pack} onChange={(e) => { setPack(e.target.value); setPreview(null); }}>
            <option value="audit">Audit Pack</option>
            <option value="liquidity-mm">Liquidity &amp; Market-Making Pack</option>
            <option value="growth-community">Growth / Community Pack</option>
            <option value="full-launch">Full Launch Pack</option>
          </select>
        </label>
        <label className="field">
          <span>Max budget (USDC)</span>
          <input
            type="text"
            inputMode="decimal"
            value={budget}
            onChange={(e) => { setBudget(e.target.value); setPreview(null); setError(null); }}
          />
        </label>
      </div>

      <PresetRow
        label="Quick budget presets"
        options={[
          { label: "$150", value: "150" },
          { label: "$250", value: "250" },
          { label: "$500", value: "500" },
        ]}
        current={budget}
        onPick={(v: string) => { setBudget(v); setPreview(null); setError(null); }}
      />

      <label className="field">
        <span>Work brief</span>
        <textarea
          value={brief}
          onChange={(e) => { setBrief(e.target.value); setPreview(null); setError(null); }}
          maxLength={500}
        />
      </label>

      <button type="button" className="btn" onClick={validatePreview}>
        Preview Escrow Rules (No On-Chain Tx)
      </button>

      {error && <p className="notice danger" role="alert">{error}</p>}
      {preview && <p className="notice ok">{preview}</p>}
    </section>
  );
}
