// Supported CiphDocks Phase 1 USDC networks for x402 v2 settlement.
export type X402Network =
  | "eip155:8453"      // Base Mainnet
  | "eip155:84532"     // Base Sepolia
  | "stellar:pubnet"   // Stellar Mainnet
  | "stellar:testnet"; // Stellar Testnet

export interface NetworkConfig {
  network: X402Network;
  kind: "evm" | "stellar";
  chainId?: number;
  usdcAsset: string;
  usdcName: string;
  usdcVersion: string;
  decimals: number;
}

export const NETWORKS: Record<X402Network, NetworkConfig> = {
  "eip155:8453": {
    network: "eip155:8453",
    kind: "evm",
    chainId: 8453,
    usdcAsset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    usdcName: "USD Coin",
    usdcVersion: "2",
    decimals: 6,
  },
  "eip155:84532": {
    network: "eip155:84532",
    kind: "evm",
    chainId: 84532,
    usdcAsset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    usdcName: "USDC",
    usdcVersion: "2",
    decimals: 6,
  },
  "stellar:pubnet": {
    network: "stellar:pubnet",
    kind: "stellar",
    usdcAsset: "CCW67TSZV3SSS2HMBQ5JGHCKP5J4L2Y65E4Z427E3E2L56I75",
    usdcName: "USDC",
    usdcVersion: "1",
    decimals: 6,
  },
  "stellar:testnet": {
    network: "stellar:testnet",
    kind: "stellar",
    usdcAsset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    usdcName: "USDC",
    usdcVersion: "1",
    decimals: 6,
  },
};

export function getNetworkConfig(network: string): NetworkConfig | null {
  return (NETWORKS as Record<string, NetworkConfig>)[network] ?? null;
}
