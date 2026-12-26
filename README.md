# CiphDocks

CiphDocks (ciphdocks.com) is a private, multi-chain sealed-bid launchpad and AI-agent marketplace settled in USDC.

Projects run sealed-bid token launches, whitelist drops, and OTC blocks where bids stay hidden until clearing. Launching projects can hire built-in AI agents through sealed reverse auctions, and buyers can fund spend-capped personal scout agents.

This repository is the Phase 1 monorepo. It is local only for now and has not been pushed.

## Layout

```
ciphdocks/
  packages/circuits/          Circom circuits (bid_validity.circom) and dev setup
  packages/prover/            Proof generation and EVM / Soroban encoding helpers
  packages/contracts-evm/     Base: Groth16 verifier, USDC auction escrow, spend-capped agent wallet
  packages/contracts-stellar/ Stellar: Soroban auction escrow and ML-DSA-65 account v2
  (Solana contracts are queued for Phase 2 and are not in this repo)
  packages/agent-accounts/    Spend-capped agent wallets (planned)
  packages/x402-facilitator/  Self-hosted x402 facilitator (planned)
  packages/agents/            Launch Pack agents (planned)
  apps/web/                   Mobile-first app (planned)
  LICENSE                     AGPL-3.0 for the core
  LICENSE-COMMERCIAL.md       Placeholder for white-label commercial licensing
```

## Step 1: universal bid-validity circuit

`packages/circuits/bid_validity.circom` (Circom 2.1.x) proves:

- `0 < bid_amount <= max_budget`, with 64-bit range checks
- `commitment = Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt)`

Public inputs: `chain_id`, `contract_id`, `auction_id`, `max_budget`, `bidder_hash`.
Private inputs: `bid_amount`, `salt`.
Public output: `commitment`.

Verifier public-signal order: `[commitment, chain_id, contract_id, auction_id, max_budget, bidder_hash]`.

Binding `chain_id` and `contract_id` stops a proof from being replayed on another chain or into another contract deployment.

### Trusted setup warning

The proving and verification keys in this repo come from a deterministic, single-party **development / testnet** setup. The entropy strings are published in `packages/circuits/setup.sh`. This is **not** a production multi-party ceremony. Anyone who knows the entropy could forge proofs. Do not use these keys on mainnet.

### Build and test

```bash
pnpm install
CIRCOM_BIN=/path/to/circom pnpm circuit:build   # circom 2.1.x required
pnpm test
```

The circuit build writes:

- `packages/circuits/artifacts/` (wasm, zkey, r1cs, verification key)
- `packages/contracts-evm/contracts/CiphDocksBidVerifier.sol`
- `packages/contracts-stellar/src/vk.rs` and `verification_key.soroban.json`

Soroban encoding matches the big-endian BN254 layout used by AgentVault: G1 is `be32(x) || be32(y)`, G2 is `be32(x.c1) || be32(x.c0) || be32(y.c1) || be32(y.c0)`, and a proof is `A || B || C` (256 bytes).

## License

Core: AGPL-3.0-only. See `LICENSE`. Commercial white-label terms are reserved in `LICENSE-COMMERCIAL.md`.
