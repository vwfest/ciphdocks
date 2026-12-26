import type { ChainId } from "./quotes";

export const DEFAULT_PAIR: Record<ChainId, [string, string]> = {
  solana: ["SOL", "USDC"],
  stellar: ["XLM", "USDC"],
  base: ["ETH", "USDC"],
};

export const DEFAULT_AMOUNT: Record<ChainId, string> = {
  solana: "0.1",
  stellar: "10",
  base: "0.01",
};

// Only curated USD stablecoins are labeled in dollars; custom tokens never are.
const USD_STABLECOINS: Record<ChainId, readonly string[]> = {
  solana: ["USDC", "USDC-DEVNET", "USDT"],
  stellar: ["USDC", "USDC-TESTNET"],
  base: ["USDC", "USDC-SEPOLIA", "DAI"],
};

const TOKEN_PRESETS: Record<string, readonly [string, string, string]> = {
  ETH: ["0.01", "0.05", "0.1"],
  SOL: ["0.1", "0.5", "1"],
  XLM: ["10", "25", "100"],
  cbBTC: ["0.0001", "0.0005", "0.001"],
  BONK: ["100000", "500000", "1000000"],
  AQUA: ["1000", "5000", "10000"],
};

export function amountPresets(chain: ChainId, tokenId: string, symbol: string): { label: string; value: string; recommended?: boolean }[] {
  if (USD_STABLECOINS[chain].includes(tokenId)) {
    return [
      { label: "$10", value: "10" },
      { label: "$25", value: "25", recommended: true },
      { label: "$100", value: "100" },
    ];
  }
  if (tokenId === "__custom__" || tokenId.startsWith("custom:")) return [];
  const values = Object.hasOwn(TOKEN_PRESETS, tokenId) ? TOKEN_PRESETS[tokenId] : ["1", "5", "10"];
  const recommended = tokenId === DEFAULT_PAIR[chain][0] ? DEFAULT_AMOUNT[chain] : values[1];
  return values.map((value) => ({
    label: value + " " + symbol,
    value,
    ...(value === recommended ? { recommended: true } : {}),
  }));
}
