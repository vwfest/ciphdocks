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
          if (mainnetSwapEnabled) {
            return html.replace(
              '<meta name="description" content="CiphDocks is an experimental Solana Devnet launchpad for sealed-bid USDC auctions, automatic locked Raydium liquidity, and one-year on-chain team locks." />',
              '<meta name="description" content="CiphDocks is an experimental Solana Devnet launchpad for sealed-bid USDC auctions, automatic locked Raydium liquidity, and one-year on-chain team locks. Includes a verified DEX swap workspace." />',
            );
          }
          return html;
        },
      },
    ],
  };
});
