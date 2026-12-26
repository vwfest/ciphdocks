# CiphDocks

**CiphDocks** (`ciphdocks.com`) is a private, multi-chain sealed-bid launchpad and AI-agent marketplace settled in USDC.

Projects run sealed-bid token launches, whitelist drops, and OTC blocks where bids remain hidden until clearing. Launching teams can hire built-in AI agents through sealed reverse auctions, and buyers can fund spend-capped personal scout agents via x402.

- **Phase 1 chains:** Base (EVM) + Stellar (Soroban)
- **Phase 2 queue:** Solana (proof formatter included in `packages/prover`)
- **Live Preview (Render Free Tier):** https://ciphdocks.onrender.com

> Note: Render free-tier web services sleep after ~15 minutes of inactivity, so the first request after idle may take a few seconds to wake.

---

## Live Deployments & Endpoints

### Web App & x402 API (`https://ciphdocks.onrender.com`)

| Endpoint | Description |
| --- | --- |
| `GET /` | Mobile-first React 19 UI (Base / Stellar switcher, sealed-bid auction console, AI agents, preview DEX swap widget) |
| `GET /api/health` | Service health check and configured chain list |
| `GET /api/deployments` | Live testnet deployment metadata (`deployments/stellar-testnet.json`) |
| `GET /api/x402/supported` | Supported x402 v2 payment schemes (`eip155:8453`, `eip155:84532`, `stellar:pubnet`, `stellar:testnet`) |
| `POST /api/x402/verify` | Verify Base EIP-3009 or Stellar Ed25519 x402 payment payloads |
| `POST /api/x402/settle` | Local signature verification and nonce replay tracking (on-chain USDC broadcast not yet wired) |

### Stellar Testnet (Live)

Recorded in `deployments/stellar-testnet.json`:

| Contract | Contract ID | Notes |
| --- | --- | --- |
| **Auction Escrow** (`ciphdocks-auction`) | [`CAMKZ2KCGEAS4TQAWSDDQ5RULXMT57IGV55EPVNF44U343DW5DEVKOKW`](https://stellar.expert/explorer/testnet/contract/CAMKZ2KCGEAS4TQAWSDDQ5RULXMT57IGV55EPVNF44U343DW5DEVKOKW) | `chain_binding=2001`, `is_paused_new=false`; smoke deploy uses deployer account as `usdc` constructor arg |
| **ML-DSA-65 Smart Account v2** (`ciphdocks-mldsa-account`) | [`CCGVDDDDKBTNCN5MLBT27KISMUQSBPHYD4XBATHTK2SGMGCVEZMBNABX`](https://stellar.expert/explorer/testnet/contract/CCGVDDDDKBTNCN5MLBT27KISMUQSBPHYD4XBATHTK2SGMGCVEZMBNABX) | Post-quantum spend-capped account (`per_call_cap=1000000`, `daily_cap=5000000`, `rotation_count=0`) |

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
  LICENSE                 AGPL-3.0-only open-source core license
  LICENSE-COMMERCIAL.md   Commercial white-label licensing notice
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

## Current Caveats

1. **Testnet-only ZK setup:** Circuit keys are single-party dev/testnet artifacts; a multi-party ceremony is required before mainnet.
2. **Base Sepolia pending:** Deployment script is ready, awaiting a funded Base Sepolia deployer key and V2 router/factory addresses.
3. **x402 settlement:** `/api/x402/settle` currently runs local signature verification and in-memory nonce tracking rather than broadcasting on-chain USDC transfers.
4. **Web swap widget:** In-app DEX swap quotes are preview estimates until connected to live Base/Stellar liquidity pools.

---

## License

- **Core:** `AGPL-3.0-only` — see [`LICENSE`](./LICENSE).
- **Commercial / White-Label:** Reserved — see [`LICENSE-COMMERCIAL.md`](./LICENSE-COMMERCIAL.md).
