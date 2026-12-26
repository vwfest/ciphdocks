import { useState } from "react";
import type { ChainId } from "../dex/quotes";
import { PresetRow } from "./Presets";

interface LaunchItem {
  id: number;
  name: string;
  symbol: string;
  chain: ChainId;
  supply: string;
  maxBidUsdc: number;
  lpBps: number;
  lpMode: "Lock" | "Burn" | "None";
  phase: "Commit Open" | "Reveal Open" | "Cleared";
  endsIn: string;
}

const SAMPLE_LAUNCHES: LaunchItem[] = [
  { id: 1, name: "OrbitDex", symbol: "ORBIT", chain: "base", supply: "10,000,000", maxBidUsdc: 2500, lpBps: 7000, lpMode: "Lock", phase: "Commit Open", endsIn: "18h 12m" },
  { id: 2, name: "LumenPay", symbol: "LPAY", chain: "stellar", supply: "5,000,000", maxBidUsdc: 1000, lpBps: 5000, lpMode: "Burn", phase: "Commit Open", endsIn: "6h 40m" },
  { id: 3, name: "SolPulse", symbol: "PULSE", chain: "solana", supply: "20,000,000", maxBidUsdc: 1000, lpBps: 6000, lpMode: "Lock", phase: "Commit Open", endsIn: "11h 05m" },
];

export function ForwardLaunchPanel({
  chain,
  onSelectChain,
}: {
  chain: ChainId;
  onSelectChain?: (next: ChainId) => void;
}) {
  const [selected, setSelected] = useState<LaunchItem>(
    SAMPLE_LAUNCHES.find((l) => l.chain === chain) ?? SAMPLE_LAUNCHES[0],
  );
  const [bidUsdc, setBidUsdc] = useState("250");
  const [previewMsg, setPreviewMsg] = useState<string | null>(null);
  const [validationErr, setValidationErr] = useState<string | null>(null);

  const activeLaunch = selected.chain === chain
    ? selected
    : (SAMPLE_LAUNCHES.find((l) => l.chain === chain) ?? selected);

  function selectLaunch(item: LaunchItem) {
    setSelected(item);
    setPreviewMsg(null);
    setValidationErr(null);
    if (item.chain !== chain && onSelectChain) {
      onSelectChain(item.chain);
    }
  }

  function previewAllocation() {
    setPreviewMsg(null);
    setValidationErr(null);
    const trimmed = bidUsdc.trim();
    if (!/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,6})?$/.test(trimmed)) {
      setValidationErr("Enter a valid positive USDC amount (up to 6 decimals).");
      return;
    }
    const val = Number(trimmed);
    if (!Number.isFinite(val) || val <= 0) {
      setValidationErr("Bid amount must be greater than $0 USDC.");
      return;
    }
    if (val > activeLaunch.maxBidUsdc) {
      setValidationErr("Bid exceeds this launch's per-wallet cap of $" + activeLaunch.maxBidUsdc.toLocaleString() + " USDC.");
      return;
    }
    setPreviewMsg(
      "Preview validated: $" + val.toLocaleString() + " USDC bid for " + activeLaunch.name + " (" + activeLaunch.symbol +
      ") is within the $" + activeLaunch.maxBidUsdc.toLocaleString() + " cap. Use the Sealed-Bid Commitment Builder beside this panel to compute a real browser Poseidon commitment. No on-chain transaction was submitted."
    );
  }

  return (
    <section className="card" aria-label="Sealed-bid launches preview">
      <div className="card-head">
        <h2>Sealed-Bid Launches</h2>
        <span className="badge demo">Interactive Preview</span>
      </div>
      <p className="muted small">
        Sample multi-chain launches showing uniform-clearing escrow mechanics. Selecting a launch on another chain switches your active network automatically.
      </p>

      <div className="list" role="list">
        {SAMPLE_LAUNCHES.map((item) => {
          const isSelected = activeLaunch.id === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={"list-row" + (isSelected ? " selected" : "")}
              onClick={() => selectLaunch(item)}
            >
              <div>
                <strong>{item.name} ({item.symbol})</strong>
                <div className="muted small">
                  {item.chain.toUpperCase()} · {item.supply} tokens · {(item.lpBps / 100).toFixed(0)}% Auto-LP ({item.lpMode})
                </div>
              </div>
              <div style={{ textAlign: "right" }}>
                <span className="badge">{item.phase}</span>
                <div className="muted small">{item.endsIn}</div>
              </div>
            </button>
          );
        })}
      </div>

      <label className="field">
        <span>Preview bid amount (USDC · cap {"$" + activeLaunch.maxBidUsdc.toLocaleString()})</span>
        <input
          type="text"
          inputMode="decimal"
          value={bidUsdc}
          onChange={(e) => {
            setBidUsdc(e.target.value);
            setPreviewMsg(null);
            setValidationErr(null);
          }}
        />
      </label>

      <PresetRow
        label="Quick bid presets"
        options={[
          { label: "$50", value: "50" },
          { label: "$250", value: "250" },
          { label: "$500", value: "500" },
          { label: "$" + activeLaunch.maxBidUsdc, value: String(activeLaunch.maxBidUsdc) },
        ]}
        current={bidUsdc}
        onPick={(v: string) => {
          setBidUsdc(v);
          setPreviewMsg(null);
          setValidationErr(null);
        }}
      />

      <button type="button" className="btn" onClick={previewAllocation}>
        Preview Bid Rules (No On-Chain Tx)
      </button>

      {validationErr && <p className="notice danger" role="alert">{validationErr}</p>}
      {previewMsg && <p className="notice ok">{previewMsg}</p>}
    </section>
  );
}
