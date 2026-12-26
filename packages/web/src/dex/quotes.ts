export type ChainId = "base" | "stellar" | "solana";

export interface SwapQuoteRequest {
  chain: ChainId;
  venue: "uniswap-v2" | "aerodrome" | "stellar-sdex" | "jupiter";
  tokenIn: string;
  tokenOut: string;
  amountIn: number;
  slippageBps: number;
}

export interface SwapQuote {
  chain: ChainId;
  venueLabel: string;
  route: string[];
  amountIn: number;
  expectedOut: number;
  minOut: number;
  priceImpactBps: number;
  feeLabel: string;
  settlementAsset: string;
  isPreviewEstimate: boolean;
}

const REFERENCE_PRICES: Record<string, number> = {
  USDC: 1.0,
  ETH: 3200.0,
  ORBIT: 0.25,
  XLM: 0.42,
  AERO: 1.35,
  SOL: 180.0,
};

export function quoteSwap(req: SwapQuoteRequest): SwapQuote {
  const safeIn = Number.isFinite(req.amountIn) && req.amountIn > 0 ? req.amountIn : 0;
  const pIn = REFERENCE_PRICES[req.tokenIn] ?? 1;
  const pOut = REFERENCE_PRICES[req.tokenOut] ?? 1;
  const feeBps = req.venue === "aerodrome" ? 5 : req.venue === "uniswap-v2" ? 30 : 10;
  const grossOut = safeIn * (pIn / pOut);
  const netOut = grossOut * (1 - feeBps / 10_000);
  const minOut = netOut * (1 - req.slippageBps / 10_000);
  const priceImpactBps = safeIn > 10_000 ? 45 : safeIn > 1_000 ? 12 : 3;

  const venueLabel =
    req.venue === "aerodrome"
      ? "Aerodrome Finance (Base)"
      : req.venue === "uniswap-v2"
        ? "Uniswap V2 (Base)"
        : req.venue === "jupiter"
          ? "Jupiter Aggregator (Solana)"
          : "Stellar DEX (SDEX Path Payment)";

  const route =
    req.tokenIn === "USDC" || req.tokenOut === "USDC"
      ? [req.tokenIn, req.tokenOut]
      : [req.tokenIn, "USDC", req.tokenOut];

  return {
    chain: req.chain,
    venueLabel,
    route,
    amountIn: safeIn,
    expectedOut: Number(netOut.toFixed(4)),
    minOut: Number(minOut.toFixed(4)),
    priceImpactBps,
    feeLabel: `${(feeBps / 100).toFixed(2)}%`,
    settlementAsset:
      req.chain === "base"
        ? "Circle USDC (Base)"
        : req.chain === "solana"
          ? "Circle USDC (Solana Devnet SPL)"
          : "Circle USDC (Stellar SAC)",
    isPreviewEstimate: true,
  };
}
