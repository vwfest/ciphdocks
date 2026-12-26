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
  {
    id: 1,
    name: "OrbitDex",
    symbol: "ORBIT",
    chain: "base",
    supply: "1,000,000 ORBIT",
    maxBidUsdc: 2500,
    lpBps: 3000,
    lpMode: "Lock",
    phase: "Commit Open",
    endsIn: "04h 18m",
  },
  {
    id: 2,
    name: "LumenPay",
    symbol: "LPAY",
    chain: "stellar",
    supply: "500,000 LPAY",
    maxBidUsdc: 1000,
    lpBps: 0,
    lpMode: "None",
    phase: "Reveal Open",
    endsIn: "01h 42m",
  },
  {
    id: 3,
    name: "SolDock",
    symbol: "SDOCK",
    chain: "solana",
    supply: "750,000 SDOCK",
    maxBidUsdc: 1000,
    lpBps: 0,
    lpMode: "None",
    phase: "Commit Open",
    endsIn: "06h 00m",
  },
];

export function ForwardLaunchPanel({ chain }: { chain: ChainId }) {
  const [selectedId, setSelectedId] = useState<number>(1);
  const [bidPrice, setBidPrice] = useState<string>("0.25");
  const [receipt, setReceipt] = useState<string | null>(null);

  const items = SAMPLE_LAUNCHES.filter((l) => l.chain === chain);
  const active = items.find((l) => l.id === selectedId) ?? items[0];

  function handleCommit() {
    if (!active) return;
    setReceipt(
      `Sealed BN254 Groth16 commitment prepared for ${active.symbol} at $${bidPrice} USDC. Escrows up to $${active.maxBidUsdc} USDC; pull refunds unlock after clearing.`
    );
  }

  return (
    <section className="card">
      <div className="card-head">
        <h2>Sealed-Bid Forward Launches</h2>
        <span className="pill">{chain === "base" ? "Base · Circle USDC" : chain === "solana" ? "Solana · Devnet SPL USDC" : "Stellar · Soroban"}</span>
      </div>
      <p className="muted">
        Bids stay hidden via BN254 Groth16 proofs until reveal. Uniform clearing price with pro-rata marginal fill and pull-based refunds.
      </p>

      {active && (
        <div className="launch-box">
          <div className="row between">
            <strong>{active.name} ({active.symbol})</strong>
            <span className="badge">{active.phase} · {active.endsIn}</span>
          </div>
          <div className="stats-grid">
            <div><span className="label">Sale Supply</span><span>{active.supply}</span></div>
            <div><span className="label">Per-Bidder Cap</span><span>${active.maxBidUsdc} USDC</span></div>
            <div>
              <span className="label">Auto-LP Hook</span>
              <span>
                {active.lpBps > 0
                  ? `${active.lpBps / 100}% USDC → Uniswap/Aerodrome (${active.lpMode})`
                  : "SDEX direct settlement"}
              </span>
            </div>
          </div>

          <div className="form-row">
            <label>
              Sealed Limit Price (USDC per {active.symbol})
              <input
                type="number"
                step="0.01"
                min="0.01"
                value={bidPrice}
                onChange={(e) => setBidPrice(e.target.value)}
              />
            </label>
            <button className="btn primary" onClick={handleCommit}>
              Generate Proof &amp; Commit
            </button>
          </div>
          <PresetRow
            label="Limit price"
            current={bidPrice}
            onPick={setBidPrice}
            options={[
              { label: "$0.10", value: "0.10" },
              { label: "$0.25", value: "0.25", recommended: true },
              { label: "$0.50", value: "0.50" },
              { label: "$1.00", value: "1.00" },
            ]}
          />

          {receipt && <div className="receipt">{receipt}</div>}
        </div>
      )}

      <div className="row gap">
        {SAMPLE_LAUNCHES.map((l) => (
          <button
            key={l.id}
            className={`btn subtle ${active?.id === l.id ? "active" : ""}`}
            onClick={() => setSelectedId(l.id)}
          >
            #{l.id} {l.symbol} ({l.chain})
          </button>
        ))}
      </div>
    </section>
  );
}
