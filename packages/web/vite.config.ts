import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const envDir = fileURLToPath(new URL(".", import.meta.url));
  const env = loadEnv(mode, envDir, "VITE_");
  const mainnetSwapEnabled = env.VITE_ENABLE_MAINNET_SWAP === "true";

  return {
    plugins: [
      react(),
      {
        name: "ciphdocks-network-metadata",
        transformIndexHtml(html: string) {
          if (mainnetSwapEnabled) return html;
          return html
            .replace(
              "CiphDocks is a non-custodial multi-chain sealed-bid launchpad, AI agent marketplace, and verified DEX swap workspace across Base, Stellar, and Solana.",
              "CiphDocks is an experimental, unaudited non-custodial sealed-bid launchpad and AI agent marketplace on Devnet and Testnet.",
            )
            .replace(
              "Browser-computed zero-knowledge sealed-bid auctions, wallet-authenticated AI agent budgets, and client-verified multi-chain swaps.",
              "Browser-computed zero-knowledge sealed-bid auctions and wallet-authenticated AI agent budgets on Devnet and Testnet.",
            )
            .replace(
              "Non-custodial sealed-bid launches, AI agent reverse auctions, and client-verified swaps on Base, Stellar, and Solana.",
              "Non-custodial sealed-bid launches and AI agent reverse auctions on Base Sepolia, Stellar Testnet, and Solana Devnet.",
            );
        },
      },
    ],
  };
});
