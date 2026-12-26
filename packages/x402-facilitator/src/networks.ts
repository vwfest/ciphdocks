// Supported CiphDocks USDC networks for x402 v2 settlement.
export type X402Network =
  | "eip155:8453"      // Base Mainnet
  | "eip155:84532"     // Base Sepolia
  | "stellar:pubnet"   // Stellar Mainnet
  | "stellar:testnet"  // Stellar Testnet
  | "solana:devnet";   // Solana Devnet

export interface NetworkConfig {
  network: X402Network;
  kind: "evm" | "stellar" | "solana";
  chainId: number;
  usdcAsset: string;
  usdcName: string;
  usdcVersion: string;
  decimals: number;
  /** CiphDocks program that escrows / settles on this chain, when deployed. */
  programId?: string;
}

export const SOLANA_DEVNET_PROGRAM_ID = "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm";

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
    chainId: 2000,
    usdcAsset: "CCW67TSZV3SSS2HMBQ5JGHCKP5J4L2Y65E4Z427E3E2L56I75",
    usdcName: "USDC",
    usdcVersion: "1",
    decimals: 6,
  },
  "stellar:testnet": {
    network: "stellar:testnet",
    kind: "stellar",
    chainId: 2001,
    usdcAsset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    usdcName: "USDC",
    usdcVersion: "1",
    decimals: 6,
  },
  "solana:devnet": {
    network: "solana:devnet",
    kind: "solana",
    chainId: 900,
    usdcAsset: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    usdcName: "USDC",
    usdcVersion: "1",
    decimals: 6,
    programId: SOLANA_DEVNET_PROGRAM_ID,
  },
};

export function getNetworkConfig(network: string): NetworkConfig | null {
  if (typeof network !== "string") return null;
  if (!Object.prototype.hasOwnProperty.call(NETWORKS, network)) return null;
  return NETWORKS[network as X402Network] ?? null;
}

export function networkForChainId(chainId: number): NetworkConfig | null {
  for (const cfg of Object.values(NETWORKS)) {
    if (cfg.chainId === chainId) return cfg;
  }
  return null;
}
