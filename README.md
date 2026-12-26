# CiphDocks

**CiphDocks** (`ciphdocks.com`) is a private, multi-chain sealed-bid launchpad and AI-agent marketplace settled in USDC.

Projects run sealed-bid token launches, whitelist drops, and OTC blocks where bids remain hidden until clearing. Launching teams can hire built-in AI agents through sealed reverse auctions, and buyers can fund spend-capped personal scout agents via x402.

- **Phase 1 chains:** Base (EVM) + Stellar (Soroban) + Solana (Devnet program, deployed)
- **Phase 2 queue:** Solana mainnet hardening and multi-party trusted setup
- **Live Preview (Render Free Tier):** https://ciphdocks.onrender.com

> Note: Render free-tier web services sleep after ~15 minutes of inactivity, so the first request after idle may take a few seconds to wake.

---

## Composable Solana CPI & 5-Minute Builder Starter Kit (Devnet)

Build directly on top of the live Solana Devnet program (`8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm`) with zero off-chain crutches:

- **Composable Rust CPI Crate (`packages/ciphdocks-cpi`):** Apache-2.0 `solana-program` CPI client with all 14 PDA helpers, all 25 wire-exact instruction builders, typed `invoke` / `invoke_signed` wrappers, pre-flight Toly fair-launch validators, and byte-parity tests. See [`packages/ciphdocks-cpi/README.md`](./packages/ciphdocks-cpi/README.md).
- **5-Minute Builder Starter Kit (`examples/builder-starter-kit/`):** Zero-dependency TypeScript & Rust CPI quickstart that verifies live Devnet Auctions #3 & #4 (`500,000` locked, `0` spent, hard 365-day keyless `TreasuryVault` cliff) and compiles unsigned `60/20/20` fair-launch transactions. Run `pnpm --dir examples/builder-starter-kit run verify`. See [`examples/builder-starter-kit/README.md`](./examples/builder-starter-kit/README.md).

---

## Live Deployments & Endpoints

### Web App & x402 API (`https://ciphdocks.onrender.com`)

| Endpoint | Description |
| --- | --- |
| `GET /` | Mobile-first React 19 UI (Base / Stellar / Solana switcher, one-tap amount and slippage presets, sealed-bid auction console, AI agents, preview DEX swap widget) |
| `GET /api/health` | Service health check and configured chain list |
| `GET /api/deployments` | Live testnet deployment metadata (`deployments/stellar-testnet.json`, `deployments/solana-devnet.json`) |
| `GET /api/x402/supported` | Supported x402 v2 payment schemes (`eip155:8453`, `eip155:84532`, `stellar:pubnet`, `stellar:testnet`) |
| `POST /api/x402/verify` | Verify Base EIP-3009 or Stellar Ed25519 x402 payment payloads |
| `POST /api/x402/settle` | Local signature verification and nonce replay tracking (on-chain USDC broadcast not yet wired) |
| `POST /api/commit` | Compute a domain-bound BN254 Poseidon sealed-bid commitment (4 KiB body limit, strict schema, 600 req/min per connecting IP) |

### Stellar Testnet (Live)

Recorded in `deployments/stellar-testnet.json`:

| Contract | Contract ID | Notes |
| --- | --- | --- |
| **Auction Escrow** (`ciphdocks-auction`) | [`CBCL5ABT564UTNO4U6WWORJCEY3XQ5XJ3NFGFUM5TZTN4UJYKOYLP75A`](https://stellar.expert/explorer/testnet/contract/CBCL5ABT564UTNO4U6WWORJCEY3XQ5XJ3NFGFUM5TZTN4UJYKOYLP75A) | Wired to the Circle Testnet USDC SAC; `chain_binding=2001`, `is_paused_new=false`; deploy tx `b94e14084d08869eb43203d97542e6c7efa709e3b111e7a34dc2324a2a5112d3` |
| **Circle Testnet USDC SAC** | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) | Stellar Asset Contract for `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` (7 decimals) |
| **ML-DSA-65 Smart Account v2** (`ciphdocks-mldsa-account`) | [`CCGVDDDDKBTNCN5MLBT27KISMUQSBPHYD4XBATHTK2SGMGCVEZMBNABX`](https://stellar.expert/explorer/testnet/contract/CCGVDDDDKBTNCN5MLBT27KISMUQSBPHYD4XBATHTK2SGMGCVEZMBNABX) | Post-quantum spend-capped account (`per_call_cap=1000000`, `daily_cap=5000000`, `rotation_count=0`) |

The earlier smoke-test escrow `CAMKZ2KCGEAS4TQAWSDDQ5RULXMT57IGV55EPVNF44U343DW5DEVKOKW` (deployer account passed as `usdc`) is retained as `previousSmokeEscrow` and is superseded.

### Base Sepolia (Ready to Deploy)

- Deploy script: `packages/contracts-evm/scripts/deploy-base-sepolia.mjs`
- Contracts: `CiphDocksBidVerifier.sol`, `CiphDocksAuctionEscrow.sol`, `CiphDocksAgentWallet.sol`, `CiphDocksV2LpSeeder.sol`
- Requires env vars: `BASE_SEPOLIA_PRIVATE_KEY`, `BASE_SEPOLIA_V2_ROUTER`, `BASE_SEPOLIA_V2_FACTORY`

---

## Repository Layout

```text
ciphdocks/
  packages/
    circuits/             Circom 2.1.x universal bid-validity circuit (1,482 constraints) + dev setup
    prover/               BN254 Groth16 proof generation & EVM / Soroban / Solana encoding helpers
    contracts-evm/        Base EVM contracts: Groth16 verifier, USDC auction escrow, spend-capped agent wallet, V2 LP seeder
    contracts-stellar/    Stellar Soroban contracts: auction escrow & post-quantum ML-DSA-65 smart account v2
    x402-facilitator/     Self-hostable x402 v2 facilitator (Base EIP-3009 + Stellar Ed25519)
    agents/               Launch Pack reverse-auction worker agents & spend-capped Personal Scout Agent ($5–$20 budgets)
    web/                  Mobile-first React 19 + Vite web app
  server/                 Hardened Node production server serving packages/web/dist + /api/* routes
  scripts/                Production server bundler (scripts/bundle-server.mjs)
  deployments/            Verified testnet deployment records (stellar-testnet.json)
  SECURITY_AUDIT.md       Adversarial security audit findings (F-01 through F-09) and fixes
  LICENSE                 Apache-2.0 open-source license
```

---

## Universal BN254 Groth16 Bid-Validity Circuit

`packages/circuits/bid_validity.circom` proves:

- `0 < bid_amount <= max_budget`, with 64-bit range checks
- `commitment = Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt)`

- **Public inputs:** `chain_id`, `contract_id`, `auction_id`, `max_budget`, `bidder_hash`
- **Private inputs:** `bid_amount`, `salt`
- **Public output:** `commitment`
- **Verifier public-signal order:** `[commitment, chain_id, contract_id, auction_id, max_budget, bidder_hash]`

Binding `chain_id`, `contract_id`, `auction_id`, and `bidder_hash` prevents cross-chain, cross-deployment, and cross-bidder proof replay. Soroban encoding uses big-endian BN254 coordinates (`G1 = be32(x) || be32(y)`, `G2 = be32(x.c1) || be32(x.c0) || be32(y.c1) || be32(y.c0)`, proof `A || B || C` = 256 bytes).

### Trusted Setup Warning

The proving and verification keys checked into this repository come from a deterministic, single-party **development / testnet** setup (`packages/circuits/setup.sh`). This is **not** a production multi-party ceremony. Do **not** use these keys on mainnet.

---

## Security Architecture & Audit

See [`SECURITY_AUDIT.md`](./SECURITY_AUDIT.md) for the full adversarial audit log (`F-01` through `F-09`). Key guarantees:

- **Non-custodial withdraw-always escrow:** Zero admin withdrawal path; emergency pause only halts new auctions and never blocks bidder withdrawals or refunds.
- **Spend-capped agent wallets:** On-chain per-call and rolling 24-hour USDC spend limits implemented with a 25-bucket hourly ring buffer (eliminating unbounded-loop griefing/DoS) plus key rotation.
- **LP seeder hardening:** Rejects token aliasing (`launchToken == usdc`), enforces balance-delta accounting, minimum liquidity slippage bounds, zero-before-approve resets, `nonReentrant` guards, and residual sweeps.
- **Exploit-regression coverage:** Adversarial tests for reentrancy, fee-on-transfer tokens, high-`s` ECDSA malleability, malicious routers, path-traversal attempts, oversized payloads, and x402 nonce replay.
- **Production HTTP server:** Serves static assets with strict path-traversal rejection, request body size caps, and `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.

---

## Build, Test & Run Locally

```bash
# Install dependencies
pnpm install

# Build web app, TypeScript packages, and production server bundle
pnpm run build

# Run JS/TS test suites (prover, x402-facilitator, agents, server)
pnpm test

# Start unified production server locally (default port 3000)
pnpm start

# Optional: rebuild Groth16 circuit artifacts (requires circom 2.1.x)
CIRCOM_BIN=/path/to/circom pnpm circuit:build
```

### Contract Test Suites

```bash
# Base EVM contracts (Hardhat — includes LP seeder & adversarial tests)
cd packages/contracts-evm && npx hardhat test

# Stellar Soroban contracts (Cargo — auction escrow + ML-DSA-65 account v2)
cd packages/contracts-stellar && cargo test
```

---

## Deploying to Vercel

Import the private repository into Vercel with the repository root as the Root Directory. `vercel.json` builds the web app and server bundles, serves `packages/web/dist`, and routes all API requests to the single `api/index.mjs` Node function. Copy any existing server environment variables from Render that the deployment needs.

Vercel storage defaults to `/tmp/ciphdocks-state.wal.jsonl`, unless `CIPHDOCKS_DB_PATH` is set. This storage is temporary and is not shared between function instances, so x402 challenges, replay records, Launch Packs, and Scouts can disappear or differ between instances. Rate limits are also per instance.

Set `CIPHDOCKS_SWAP_RECEIPT_SECRET` on Vercel to 32 random bytes encoded as 64 hexadecimal characters (for example, generate it with `openssl rand -hex 32`). This allows different Vercel instances to verify swap receipts when the server relays a wallet-signed transaction. Without it, relayed swaps only work when both requests reach the same instance and otherwise fail closed. This value is an integrity secret, not a wallet private key.

The existing Render deployment continues to run `node server/index.mjs` or `node server/bundle.mjs` and serves the built web app itself.

## Mainnet Swap feature flags

Mainnet Swap is disabled by default. The public site is Devnet/Testnet-only and displays an experimental, unaudited disclaimer. While disabled, every /api/swap and /api/swap/* request returns HTTP 503 with the error mainnet_swap_disabled.

For private local testing or a password-protected preview, set both ENABLE_MAINNET_SWAP=true (server runtime) and VITE_ENABLE_MAINNET_SWAP=true (frontend build), then rebuild. Only the exact value true enables either flag. /api/health, /api/x402/health, and /api/deployments report the server state as mainnetSwapEnabled.

## Current Caveats

1. **Testnet-only ZK setup:** Circuit keys are single-party dev/testnet artifacts; a multi-party ceremony is required before mainnet.
2. **Base Sepolia pending:** Deployment script is ready, awaiting a funded Base Sepolia deployer key and V2 router/factory addresses.
3. **x402 settlement:** `/api/x402/settle` currently runs local signature verification and in-memory nonce tracking rather than broadcasting on-chain USDC transfers.
4. **Web swap widget:** In-app DEX swap quotes are preview estimates until connected to live Base/Stellar liquidity pools.

---

## License

- **Apache-2.0** — see [`LICENSE`](./LICENSE).

## Live Wallet Connect & Sealed-Bid Commitments

- **Wallet Connect bar** (header): connect a Base EVM wallet through `window.ethereum` (`eth_requestAccounts`, active-chain badge, one-tap switch to Base Sepolia `0x14a34`) and a Stellar wallet through the Freighter browser bridge (`window.freighterApi`). Each shows a truncated address and network badge, with an install hint when no wallet is detected. No wallet SDK dependencies are added.
- **Live Sealed-Bid Commitment** (Launches tab): enter a USDC bid, per-bidder cap, and auction ID, then click **Generate Groth16 Commitment**. The browser generates a random 248-bit salt locally and calls `POST /api/commit` with the connected wallet address (or a clearly labelled demo bidder when disconnected). The panel shows the BN254 commitment, the domain-separated nullifier tag, and the public signals, plus the live Stellar escrow and Circle Testnet USDC SAC IDs from `/api/deployments`. It computes the commitment only; it does not generate or submit a Groth16 proof or transaction.
- **`POST /api/commit`** body: `{ chainId, auctionId, bidder, bidAmount, maxBudget, salt }` where amounts are integer base units (decimal strings preferred). `chainId` must be `2001` (Stellar Testnet) or `84532` (Base Sepolia), and the bidder address family must match the chain (Stellar strkey with valid checksum, or `0x` EVM address). Enforces `0 < bidAmount <= maxBudget`, `0 < salt < 2^248`, rejects unknown fields, and never returns `salt` or `bidAmount`. Response: `{ commitment, commitmentHex, nullifier, publicSignals, publicSignalOrder, chainId, network, auctionContract, contractDeployed, usdcSac, verified, proofGenerated }`. `verified` means the commitment was computed with the `packages/prover` Poseidon builder and the range/domain checks passed; `proofGenerated` is `false`.
- Commitment: `Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt)`, with `contract_id`/`bidder_hash` bound exactly as the on-chain verifiers do (Stellar: `SHA-256(XDR(ScVal::Address))[..31]`; Base: `uint160(address)`, contract binding `0` until Base Sepolia is deployed).
- Nullifier tag: `Poseidon(domain, chain_id, contract_id, auction_id, bidder_hash, salt)`. It is an application-level tag (the circuit has no nullifier output) and excludes the bid amount.


### Solana Devnet (Phase 1)

Recorded in `deployments/solana-devnet.json`.

| Item | Value |
| --- | --- |
| Chain ID | `900` (`solana:devnet`) |
| Program status | `deployed` on Solana Devnet (slot `537229375`, 2026-12-25 23:21 PT) |
| Program ID | [`8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm`](https://explorer.solana.com/address/8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm?cluster=devnet) |
| Deploy transaction | [`3obdrrTq71dEc4R6rLGubpZvi88axs6GqAPbN9TKma5hmFwWYPh9Xjw6exNSiz5gLg31ZjRc9gYTayExCtAtjcwy`](https://explorer.solana.com/tx/3obdrrTq71dEc4R6rLGubpZvi88axs6GqAPbN9TKma5hmFwWYPh9Xjw6exNSiz5gLg31ZjRc9gYTayExCtAtjcwy?cluster=devnet) |
| Upgrade authority | `9GCMaBsQDQSMoYwDAnVH3ccAspuEkT8DPHfVS7iUGb33` |
| Circle Devnet USDC mint | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (6 decimals, classic SPL Token) |
| Program source | `packages/contracts-solana` (Apache-2.0) |

`POST /api/commit` accepts `chainId: 900` with a strict Base58 Solana pubkey (must decode to exactly 32 bytes, not the all-zero key). The commitment is `Poseidon(900, program_binding, auction_id, bidder_binding, bid_amount, salt)`, where `program_binding = SHA-256("ciphdocks-solana-program-v1" || program_id)[..31]` (bound to the deployed Devnet program ID; 0 only while undeployed) and `bidder_binding = SHA-256("ciphdocks-solana-bidder-v1" || bidder)[..31]`.

The web app adds a Solana chain option, Phantom / Solflare connect (truncated Base58 address and a Devnet badge), and one-tap presets: swap slippage 0.5% / 1% / 2% (0.5% recommended and prefilled), USDC pay amounts, sealed bid amounts, per-bidder caps, reverse-auction max budget and deadline, and scout spend caps. Recommended values are prefilled on load and highlighted.
