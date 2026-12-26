// SPDX-License-Identifier: Apache-2.0
//! Pre-flight Toly fair-launch parameter validation helpers.
//!
//! Callers can run these checks client-side or inside a downstream Solana program before
//! submitting a CPI so invalid configurations fail early with the exact CiphDocks error code.

use solana_program::pubkey::Pubkey;

use crate::{
    BPS_DENOM, CIRCLE_DEVNET_USDC_MINT, CiphDocksError, FAIR_LAUNCH_MIN_AUCTION_BPS,
    MIN_TREASURY_CLIFF_SECS,
};

/// Canonical Raydium CPMM LP USDC carve-out (floor division, identical to on-chain `processor.rs`).
pub fn compute_lp_usdc_amount(raised: u64, lp_quote_bps: u16) -> Result<u64, CiphDocksError> {
    if lp_quote_bps == 0 {
        return Ok(0);
    }
    if (lp_quote_bps as u128) > BPS_DENOM {
        return Err(CiphDocksError::InvalidLpConfig);
    }
    let num = (raised as u128)
        .checked_mul(lp_quote_bps as u128)
        .ok_or(CiphDocksError::Overflow)?;
    u64::try_from(num / BPS_DENOM).map_err(|_| CiphDocksError::Overflow)
}

/// Parameters for validating a 2-bucket atomic fair launch (public auction + 365-day team cliff).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FairLaunchValidationInput {
    pub launch_mint: Pubkey,
    pub total_mint_supply: u64,
    pub sale_supply: u64,
    pub max_budget: u64,
    pub locked_amount: u64,
    pub min_raise_quote_amount: u64,
    pub commit_deadline: i64,
    pub reveal_deadline: i64,
    pub cliff_ts: i64,
    pub now_unix_ts: i64,
    pub agent_spender: Pubkey,
    pub epoch_duration_secs: i64,
    pub epoch_spend_cap: u64,
}

/// Validate a 2-bucket atomic fair launch against Toly fair-launch invariants:
/// - `launch_mint != CIRCLE_DEVNET_USDC_MINT` and non-zero
/// - `sale_supply / total_mint_supply >= 20%` (`2000 bps`)
/// - `sale_supply + locked_amount == total_mint_supply` (0 unlocked creator tokens)
/// - `cliff_ts >= now_unix_ts + 365 days` (0% TGE unlock)
/// - `min_raise_quote_amount > 0` graduation floor
/// - valid deadlines (`now_unix_ts < commit_deadline < reveal_deadline`)
/// - non-zero `agent_spender`, positive `epoch_duration_secs` and `epoch_spend_cap`
pub fn validate_fair_launch_params(input: &FairLaunchValidationInput) -> Result<(), CiphDocksError> {
    if input.launch_mint == Pubkey::default() || input.launch_mint == CIRCLE_DEVNET_USDC_MINT {
        return Err(CiphDocksError::InvalidMint);
    }
    if input.total_mint_supply == 0
        || input.sale_supply == 0
        || input.max_budget == 0
        || input.locked_amount == 0
        || input.min_raise_quote_amount == 0
    {
        return Err(CiphDocksError::InvalidAmount);
    }
    if input.commit_deadline <= input.now_unix_ts
        || input.reveal_deadline <= input.commit_deadline
    {
        return Err(CiphDocksError::InvalidDeadlines);
    }
    // >= 20% Day-1 circulating supply via auction
    let share_num = (input.sale_supply as u128)
        .checked_mul(BPS_DENOM)
        .ok_or(CiphDocksError::Overflow)?;
    let share_bps = share_num / (input.total_mint_supply as u128);
    if share_bps < FAIR_LAUNCH_MIN_AUCTION_BPS {
        return Err(CiphDocksError::FairLaunchShareTooLow);
    }
    // 100% full-supply accounting (zero unlocked creator supply on Day 1)
    let accounted = input
        .sale_supply
        .checked_add(input.locked_amount)
        .ok_or(CiphDocksError::Overflow)?;
    if accounted != input.total_mint_supply {
        return Err(CiphDocksError::FullSupplyNotLocked);
    }
    // Hard >= 365-day cliff floor (0% TGE unlock)
    let min_cliff = input
        .now_unix_ts
        .checked_add(MIN_TREASURY_CLIFF_SECS)
        .ok_or(CiphDocksError::Overflow)?;
    if input.cliff_ts < min_cliff {
        return Err(CiphDocksError::CliffTooShort);
    }
    if input.agent_spender == Pubkey::default() {
        return Err(CiphDocksError::InvalidKey);
    }
    if input.epoch_duration_secs <= 0 {
        return Err(CiphDocksError::InvalidEpochDuration);
    }
    if input.epoch_spend_cap == 0 {
        return Err(CiphDocksError::InvalidCaps);
    }
    Ok(())
}

/// Parameters for validating a 3-bucket atomic fair launch with Raydium CPMM Auto-LP reserve.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FairLaunchWithLpValidationInput {
    pub launch_mint: Pubkey,
    pub total_mint_supply: u64,
    pub sale_supply: u64,
    pub max_budget: u64,
    pub locked_amount: u64,
    pub lp_reserve_amount: u64,
    pub lp_quote_bps: u16,
    pub min_raise_quote_amount: u64,
    pub commit_deadline: i64,
    pub reveal_deadline: i64,
    pub cliff_ts: i64,
    pub now_unix_ts: i64,
    pub agent_spender: Pubkey,
    pub epoch_duration_secs: i64,
    pub epoch_spend_cap: u64,
}

/// Validate a 3-bucket atomic fair launch with Raydium CPMM Auto-LP reserve:
/// - `sale_supply / total_mint_supply >= 20%` (`2000 bps`)
/// - `sale_supply + locked_amount + lp_reserve_amount == total_mint_supply` (0 unlocked creator tokens)
/// - `cliff_ts >= now_unix_ts + 365 days` (0% TGE unlock)
/// - `lp_reserve_amount > 0`, `1 <= lp_quote_bps <= 10_000`, `min_raise_quote_amount > 0`, and
///   `compute_lp_usdc_amount(min_raise_quote_amount, lp_quote_bps) > 0` (prevents zero-USDC stranded LP)
pub fn validate_fair_launch_with_lp_params(
    input: &FairLaunchWithLpValidationInput,
) -> Result<(), CiphDocksError> {
    if input.launch_mint == Pubkey::default() || input.launch_mint == CIRCLE_DEVNET_USDC_MINT {
        return Err(CiphDocksError::InvalidMint);
    }
    if input.total_mint_supply == 0
        || input.sale_supply == 0
        || input.max_budget == 0
        || input.locked_amount == 0
        || input.lp_reserve_amount == 0
        || input.min_raise_quote_amount == 0
    {
        return Err(CiphDocksError::InvalidAmount);
    }
    if input.lp_quote_bps == 0 || (input.lp_quote_bps as u128) > BPS_DENOM {
        return Err(CiphDocksError::InvalidLpConfig);
    }
    // Prevent zero-USDC stranded LP if auction graduates right at min_raise_quote_amount
    if compute_lp_usdc_amount(input.min_raise_quote_amount, input.lp_quote_bps)? == 0 {
        return Err(CiphDocksError::InvalidLpConfig);
    }
    if input.commit_deadline <= input.now_unix_ts
        || input.reveal_deadline <= input.commit_deadline
    {
        return Err(CiphDocksError::InvalidDeadlines);
    }
    let share_num = (input.sale_supply as u128)
        .checked_mul(BPS_DENOM)
        .ok_or(CiphDocksError::Overflow)?;
    let share_bps = share_num / (input.total_mint_supply as u128);
    if share_bps < FAIR_LAUNCH_MIN_AUCTION_BPS {
        return Err(CiphDocksError::FairLaunchShareTooLow);
    }
    let accounted = input
        .sale_supply
        .checked_add(input.locked_amount)
        .and_then(|v| v.checked_add(input.lp_reserve_amount))
        .ok_or(CiphDocksError::Overflow)?;
    if accounted != input.total_mint_supply {
        return Err(CiphDocksError::FullSupplyNotLocked);
    }
    let min_cliff = input
        .now_unix_ts
        .checked_add(MIN_TREASURY_CLIFF_SECS)
        .ok_or(CiphDocksError::Overflow)?;
    if input.cliff_ts < min_cliff {
        return Err(CiphDocksError::CliffTooShort);
    }
    if input.agent_spender == Pubkey::default() {
        return Err(CiphDocksError::InvalidKey);
    }
    if input.epoch_duration_secs <= 0 {
        return Err(CiphDocksError::InvalidEpochDuration);
    }
    if input.epoch_spend_cap == 0 {
        return Err(CiphDocksError::InvalidCaps);
    }
    Ok(())
}
