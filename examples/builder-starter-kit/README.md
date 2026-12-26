# CiphDocks 5-Minute Builder Starter Kit (Solana Devnet)

Clone, verify live Devnet proofs, and compose against CiphDocks in under 5 minutes — **zero external npm dependencies, zero private keys, zero off-chain crutches**.

## Live Solana Devnet Addresses

| Component | Address |
| --- | --- |
| **CiphDocks Program ID** | `8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm` |
| **Circle Devnet USDC Mint** | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |
| **Raydium CPMM Devnet Program** | `CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW` |
| **Live Devnet Auction #3** | `EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s` |
| **Auction #3 Keyless TreasuryVault** | `9qtdXU8YLmEiLoUyte7LeWKLUBFttCBk2QemawcdEnY9` (`500,000` locked, `0` spent, 365-day cliff) |
| **Live Devnet Auction #4** | `9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW` |
| **Auction #4 Keyless TreasuryVault** | `DozU61aKU2xSHgxXF1bg75pjrtNzU8VmJY76Wr2G2GJk` (`500,000` locked, `0` spent, 365-day cliff) |

## 1. Run the TypeScript Devnet Verification & Unsigned 60/20/20 Tx Builder (60 seconds)

Requires Node `>= 22.6` (runs natively with zero `npm install`):

```bash
pnpm --dir examples/builder-starter-kit run verify
# or directly:
node --experimental-strip-types examples/builder-starter-kit/verify-and-build.ts
```

What it verifies live on Devnet:
1. Confirms `8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm` is executable on Solana Devnet and decodes the live `Config` PDA.
2. Reads live **Auctions #3 & #4**, derives their keyless `TreasuryVault` PDAs, and verifies `500,000` locked tokens, `0` spent, and a hard `>= 365`-day cliff.
3. Builds and validates two **unsigned** compliant `60/20/20` transactions (`CreateForwardLaunch` V2 tag `2` and `CreateFairLaunchAtomicWithLp` V3 tag `22`) with `0%` unlocked creator Day-1 tokens, `0%` TGE team unlock, and a `10,000 USDC` graduation floor.

## 2. Call CiphDocks via Composable Rust CPI (`packages/ciphdocks-cpi`)

Add the Apache-2.0 `ciphdocks-cpi` crate (zero off-chain crutches, `solana-program = "=2.2.1"`) to your downstream Solana program:

```toml
[dependencies]
ciphdocks-cpi = { path = "../packages/ciphdocks-cpi" }
```

Invoke CiphDocks from inside your program via `invoke` or `invoke_signed`:

```rust
use ciphdocks_cpi::cpi::{self, CreateFairLaunchAtomicWithLpAccounts};
use ciphdocks_cpi::instruction::CreateFairLaunchAtomicWithLpArgs;
use ciphdocks_cpi::validation::{validate_fair_launch_with_lp_params, FairLaunchWithLpValidationInput};
use ciphdocks_cpi::CIPHDOCKS_PROGRAM_ID;

// Pre-flight Toly fair-launch checks (>=20% Day-1 float, 0% TGE unlock, >=365d cliff, 100% supply locked)
validate_fair_launch_with_lp_params(&validation_input)?;

// Atomic 60/20/20 launch + keyless 365-day TreasuryVault + Raydium CPMM Auto-LP reserve
cpi::create_fair_launch_atomic_with_lp(
    &CIPHDOCKS_PROGRAM_ID,
    &accounts,
    auction_id,
    &args,
    &[&[b"launcher_authority", &[bump]]],
)?;
```

Run the Rust byte-parity and downstream CPI compile tests:

```bash
cd packages/ciphdocks-cpi
cargo test
```

## Toly Fair-Launch Defaults Enforced On-Chain

- **`>= 20%` Day-1 Circulating Supply** via sealed-bid uniform-clearing-price auction (`60%` default in this starter kit).
- **`0%` TGE Team Unlock** with a hard **`>= 365`-day** keyless `TreasuryVault` PDA cliff (`20%` team cliff + `20%` Raydium CPMM Auto-LP reserve = `100%` supply locked, `0` unlocked creator tokens).
- **Minimum USDC Raise Floor** with permissionless push-capable refunds/claims.
- **Native On-Chain Solana Execution** using clean 32-byte `Pubkey` authorities (zero custom post-quantum crypto — ready for Solana's native PQ upgrade).
