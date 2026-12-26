import { useState } from "react";
import type { ChainId } from "../dex/quotes";
import { PresetRow } from "./Presets";

export function ScoutBudgetPanel({ chain }: { chain: ChainId }) {
  const [totalUsdc, setTotalUsdc] = useState("10");
  const [perCallUsdc, setPerCallUsdc] = useState("1");
  const [dailyUsdc, setDailyUsdc] = useState("5");
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  function validateCaps() {
    setError(null);
    setPreview(null);
    const total = Number(totalUsdc);
    const perCall = Number(perCallUsdc);
    const daily = Number(dailyUsdc);
    if (!Number.isFinite(total) || total < 5 || total > 20) {
      setError("Total scout budget must be between $5 and $20 USDC.");
      return;
    }
    if (!Number.isFinite(perCall) || perCall <= 0 || perCall > daily) {
      setError("Per-call cap must be greater than $0 and less than or equal to the daily cap.");
      return;
    }
    if (!Number.isFinite(daily) || daily <= 0 || daily > total) {
      setError("Daily cap must be greater than $0 and less than or equal to the total budget.");
      return;
    }
    setPreview(
      "Spend-cap preview valid (" + chain.toUpperCase() + "): $" + total.toFixed(2) + " total · $" +
      perCall.toFixed(2) + "/call · $" + daily.toFixed(2) + "/24h. No on-chain policy transaction was submitted."
    );
  }

  return (
    <section className="card" aria-label="Scout spend cap estimator">
      <div className="card-head">
        <h2>Scout Spend-Cap Estimator</h2>
        <span className="badge demo">Interactive Preview</span>
      </div>
      <p className="muted small">
        Validate rolling 24-hour and per-call x402 USDC spend limits before creating a wallet-signed Personal Scout below.
      </p>

      <PresetRow
        label="Quick total budget presets"
        options={[
          { label: "$5 USDC", value: "5" },
          { label: "$10 USDC", value: "10" },
          { label: "$20 USDC", value: "20" },
        ]}
        current={totalUsdc}
        onPick={(v: string) => { setTotalUsdc(v); setPreview(null); setError(null); }}
      />

      <div className="grid-2">
        <label className="field">
          <span>Total budget ($5–$20 USDC)</span>
          <input type="text" inputMode="decimal" value={totalUsdc} onChange={(e) => { setTotalUsdc(e.target.value); setPreview(null); }} />
        </label>
        <label className="field">
          <span>Per-call cap (USDC)</span>
          <input type="text" inputMode="decimal" value={perCallUsdc} onChange={(e) => { setPerCallUsdc(e.target.value); setPreview(null); }} />
        </label>
      </div>

      <label className="field">
        <span>Rolling 24h cap (USDC)</span>
        <input type="text" inputMode="decimal" value={dailyUsdc} onChange={(e) => { setDailyUsdc(e.target.value); setPreview(null); }} />
      </label>

      <button type="button" className="btn" onClick={validateCaps}>
        Validate Spend Caps (Preview Only)
      </button>

      {error && <p className="notice danger" role="alert">{error}</p>}
      {preview && <p className="notice ok">{preview}</p>}
    </section>
  );
}
