import { useMemo, useState } from "react";
import { quoteSwap, type ChainId } from "../dex/quotes";

export function DexSwapWidget({ chain }: { chain: ChainId }) {
  const [venue, setVenue] = useState<"uniswap-v2" | "aerodrome" | "stellar-sdex">(
    chain === "base" ? "aerodrome" : "stellar-sdex"
  );
  const [amountIn, setAmountIn] = useState<string>("100");
  const [slippageBps, setSlippageBps] = useState<number>(50);

  const effectiveVenue = chain === "stellar" ? "stellar-sdex" : venue === "stellar-sdex" ? "aerodrome" : venue;
  const tokenIn = "USDC";
  const tokenOut = chain === "base" ? "ORBIT" : "XLM";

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
        <span className="pill">{chain === "base" ? "Base DEX" : "Stellar SDEX"}</span>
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
          Slippage (bps)
          <input
            type="number"
            min="5"
            max="500"
            step="5"
            value={slippageBps}
            onChange={(e) => setSlippageBps(Number(e.target.value))}
          />
        </label>
      </div>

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
