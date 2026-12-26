# `ciphdocks-cpi`

Apache-2.0 composable, zero-off-chain-crutch Solana CPI client crate targeting the live deployed **CiphDocks** Devnet program:

- **Live Devnet Program ID:** `8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm`
- **Circle Devnet USDC Mint:** `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`
- **Raydium CPMM Devnet Program ID:** `CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW`

## What It Provides

- **Deterministic PDA helpers (`ciphdocks_cpi::pda`):** All 14 CiphDocks PDAs (`config`, `auction`, `vault`, `launch_vault`, `bid`, `credit`, `agent`, `agent_vault`, `treasury`, `treasury_vault`, `lp_reserve`, `lp_authority`, `lp_token_vault`, `lp_quote_vault`) plus canonical Raydium CPMM pool PDAs.
- **Typed Instruction Builders (`ciphdocks_cpi::instruction`):** Exact wire-format encoders and `solana_program::instruction::Instruction` builders for all 25 live instruction tags (`0..=24`), including `create_auction_v2`, `create_fair_launch_atomic_with_lp`, `commit_bid`, `reveal_bid`, `settle_bid`, `push_claim`, `push_refund`, `seed_raydium_cpmm_lp`, and `reclaim_cancelled_lp_reserve`.
- **Typed `invoke` / `invoke_signed` CPI Wrappers (`ciphdocks_cpi::cpi`):** Ready for downstream Solana programs (DAOs, launchpad aggregators, AI-agent treasuries) with `solana-program = "=2.2.1"`.
- **Pre-Flight Fair-Launch Validation (`ciphdocks_cpi::validation`):** Enforces Toly fair-launch invariants before paying transaction fees (`>= 20%` Day-1 circulating supply, `0%` TGE team unlock with hard `>= 365`-day keyless `TreasuryVault` cliff, `min_raise_quote_amount > 0` graduation floor, and `100%` full-supply accounting).
- **Zero-Copy Fixed-Width Account Decoders (`ciphdocks_cpi::state`):** Full V1 / V2 / V3 backward-compatible `Auction`, `TreasuryVault`, `LpReserve`, `Bid`, `Credit`, `Config`, and `Agent` decoders.

## Usage in a Downstream Solana Program

```rust
use ciphdocks_cpi::cpi::{self, CreateFairLaunchAtomicWithLpAccounts};
use ciphdocks_cpi::instruction::CreateFairLaunchAtomicWithLpArgs;
use ciphdocks_cpi::CIPHDOCKS_PROGRAM_ID;

cpi::create_fair_launch_atomic_with_lp(
    &CIPHDOCKS_PROGRAM_ID,
    &accounts,
    auction_id,
    &args,
    &[&[b"launcher_authority", &[bump]]],
)?;
```

## Run Byte-Parity & Downstream CPI Tests

```bash
cd packages/ciphdocks-cpi
cargo test
```
