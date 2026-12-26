import { useMemo, useState } from "react";
import { quoteSwap, type ChainId } from "../dex/quotes";
import { PresetRow } from "./Presets";

export function DexSwapWidget({ chain }: { chain: ChainId }) {
  const [venue, setVenue] = useState<"uniswap-v2" | "aerodrome" | "stellar-sdex" | "jupiter">(
    chain === "base" ? "aerodrome" : chain === "solana" ? "jupiter" : "stellar-sdex"
  );
  // Recommended defaults, prefilled on load: 100 USDC and 0.5% slippage.
  const [amountIn, setAmountIn] = useState<string>("100");
  const [slippagePct, setSlippagePct] = useState<string>("0.5");

  const effectiveVenue =
    chain === "stellar"
      ? "stellar-sdex"
      : chain === "solana"
        ? "jupiter"
        : venue === "stellar-sdex" || venue === "jupiter"
          ? "aerodrome"
          : venue;
  const tokenIn = "USDC";
  const tokenOut = chain === "base" ? "ORBIT" : chain === "solana" ? "SOL" : "XLM";
  const slippageNum = Number(slippagePct);
  const slippageValid = Number.isFinite(slippageNum) && slippageNum >= 0.05 && slippageNum <= 5;
  const slippageBps = slippageValid ? Math.round(slippageNum * 100) : 50;

  const quote = useMemo(
    () =>
      quoteSwap({
        chain,
        venue: effectiveVenue,
        tokenIn,
        tokenOut,
        amountIn: Number(amountIn),
        slippageBps,
      }),
    [chain, effectiveVenue, tokenIn, tokenOut, amountIn, slippageBps]
  );

  return (
    <section className="card">
      <div className="card-head">
        <h2>In-App DEX Swap</h2>
        <span className="pill">{chain === "base" ? "Base DEX" : chain === "solana" ? "Solana · Jupiter" : "Stellar SDEX"}</span>
      </div>

      {chain === "base" && (
        <div className="row gap">
          <button
            className={`btn subtle ${effectiveVenue === "aerodrome" ? "active" : ""}`}
            onClick={() => setVenue("aerodrome")}
          >
            Aerodrome
          </button>
          <button
            className={`btn subtle ${effectiveVenue === "uniswap-v2" ? "active" : ""}`}
            onClick={() => setVenue("uniswap-v2")}
          >
            Uniswap V2
          </button>
        </div>
      )}

      <div className="form-row">
        <label>
          Pay ({tokenIn})
          <input
            type="number"
            min="0"
            step="10"
            value={amountIn}
            onChange={(e) => setAmountIn(e.target.value)}
          />
        </label>
        <label>
          Slippage tolerance (%)
          <input
            type="number"
            inputMode="decimal"
            min="0.05"
            max="5"
            step="0.05"
            value={slippagePct}
            onChange={(e) => setSlippagePct(e.target.value)}
          />
        </label>
      </div>

      <PresetRow
        label="Pay amount"
        current={amountIn}
        onPick={setAmountIn}
        options={[
          { label: "$25", value: "25" },
          { label: "$100", value: "100", recommended: true },
          { label: "$250", value: "250" },
          { label: "$500", value: "500" },
        ]}
      />
      <PresetRow
        label="Slippage"
        current={slippagePct}
        onPick={setSlippagePct}
        options={[
          { label: "0.5%", value: "0.5", recommended: true },
          { label: "1%", value: "1" },
          { label: "2%", value: "2" },
        ]}
      />
      {!slippageValid && (
        <div className="receipt error" role="alert">Slippage must be between 0.05% and 5%. Quote uses the recommended 0.5% until fixed.</div>
      )}

      <div className="quote-box">
        <div className="row between"><span>Venue</span><strong>{quote.venueLabel}</strong></div>
        <div className="row between"><span>Route</span><span>{quote.route.join(" → ")}</span></div>
        <div className="row between"><span>Estimated Out</span><strong>{quote.expectedOut} {tokenOut}</strong></div>
        <div className="row between"><span>Min Out (slippage guard)</span><span>{quote.minOut} {tokenOut}</span></div>
        <div className="row between"><span>Pool Fee</span><span>{quote.feeLabel}</span></div>
      </div>

      <p className="muted small">
        Preview quote interface wired for Base (Uniswap V2 / Aerodrome) and Stellar SDEX path payments. Connect a wallet to sign live swaps.
      </p>
    </section>
  );
}
