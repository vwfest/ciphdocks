// SPDX-License-Identifier: Apache-2.0
//! Deterministic PDA derivation helpers matching `packages/contracts-solana/src/pda.rs`
//! and Raydium CPMM canonical pool PDAs bit-for-bit.

use solana_program::pubkey::Pubkey;

use crate::{ASSOCIATED_TOKEN_PROGRAM_ID, RAYDIUM_CPMM_DEVNET_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID};

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_AUCTION: &[u8] = b"auction";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_LAUNCH_VAULT: &[u8] = b"launch_vault";
pub const SEED_BID: &[u8] = b"bid";
pub const SEED_CREDIT: &[u8] = b"credit";
pub const SEED_AGENT: &[u8] = b"agent";
pub const SEED_AGENT_VAULT: &[u8] = b"agent_vault";
pub const SEED_TREASURY: &[u8] = b"treasury";
pub const SEED_TREASURY_VAULT: &[u8] = b"treasury_vault";
pub const SEED_LP_RESERVE: &[u8] = b"lp_reserve";
pub const SEED_LP_AUTHORITY: &[u8] = b"lp_authority";
pub const SEED_LP_TOKEN_VAULT: &[u8] = b"lp_token_vault";
pub const SEED_LP_QUOTE_VAULT: &[u8] = b"lp_quote_vault";

pub fn derive_config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_CONFIG], program_id)
}

pub fn derive_auction_pda(program_id: &Pubkey, auction_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_AUCTION, &auction_id.to_le_bytes()], program_id)
}

pub fn derive_vault_pda(program_id: &Pubkey, auction_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_VAULT, &auction_id.to_le_bytes()], program_id)
}

pub fn derive_launch_vault_pda(program_id: &Pubkey, auction_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_LAUNCH_VAULT, &auction_id.to_le_bytes()], program_id)
}

pub fn derive_bid_pda(program_id: &Pubkey, auction_id: u64, bidder: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_BID, &auction_id.to_le_bytes(), bidder.as_ref()], program_id)
}

pub fn derive_credit_pda(
    program_id: &Pubkey,
    auction_id: u64,
    owner: &Pubkey,
    mint: &Pubkey,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_CREDIT, &auction_id.to_le_bytes(), owner.as_ref(), mint.as_ref()],
        program_id,
    )
}

pub fn derive_agent_pda(program_id: &Pubkey, owner: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_AGENT, owner.as_ref()], program_id)
}

pub fn derive_agent_vault_pda(program_id: &Pubkey, agent: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[SEED_AGENT_VAULT, agent.as_ref()], program_id)
}

pub fn derive_treasury_pda(program_id: &Pubkey, auction_id: u64, mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_TREASURY, &auction_id.to_le_bytes(), mint.as_ref()],
        program_id,
    )
}

pub fn derive_treasury_vault_pda(
    program_id: &Pubkey,
    auction_id: u64,
    mint: &Pubkey,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_TREASURY_VAULT, &auction_id.to_le_bytes(), mint.as_ref()],
        program_id,
    )
}

pub fn derive_lp_reserve_pda(
    program_id: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_LP_RESERVE, &auction_id.to_le_bytes(), launch_mint.as_ref()],
        program_id,
    )
}

pub fn derive_lp_authority_pda(
    program_id: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_LP_AUTHORITY, &auction_id.to_le_bytes(), launch_mint.as_ref()],
        program_id,
    )
}

pub fn derive_lp_token_vault_pda(
    program_id: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_LP_TOKEN_VAULT, &auction_id.to_le_bytes(), launch_mint.as_ref()],
        program_id,
    )
}

pub fn derive_lp_quote_vault_pda(
    program_id: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[SEED_LP_QUOTE_VAULT, &auction_id.to_le_bytes(), launch_mint.as_ref()],
        program_id,
    )
}

/// Derive the classic SPL Associated Token Account address for `(owner, mint)`.
pub fn derive_associated_token_address(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), SPL_TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()],
        &ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    .0
}

/// Sort two mints into Raydium CPMM canonical order (`token_0 < token_1` lexicographically by bytes).
pub fn sort_raydium_mints(mint_a: &Pubkey, mint_b: &Pubkey) -> (Pubkey, Pubkey) {
    if mint_a.as_ref() < mint_b.as_ref() {
        (*mint_a, *mint_b)
    } else {
        (*mint_b, *mint_a)
    }
}

/// Derive Raydium CPMM authority PDA (`["vault_and_lp_mint_auth_seed"]`).
pub fn derive_raydium_authority_pda() -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[b"vault_and_lp_mint_auth_seed"],
        &RAYDIUM_CPMM_DEVNET_PROGRAM_ID,
    )
}

/// Derive canonical Raydium CPMM `pool_state` PDA for `(amm_config, token_0, token_1)`.
pub fn derive_raydium_pool_state_pda(
    amm_config: &Pubkey,
    mint_a: &Pubkey,
    mint_b: &Pubkey,
) -> (Pubkey, u8) {
    let (token_0, token_1) = sort_raydium_mints(mint_a, mint_b);
    Pubkey::find_program_address(
        &[b"pool", amm_config.as_ref(), token_0.as_ref(), token_1.as_ref()],
        &RAYDIUM_CPMM_DEVNET_PROGRAM_ID,
    )
}

/// Derive Raydium CPMM `lp_mint` PDA (`["pool_lp_mint", pool_state]`).
pub fn derive_raydium_lp_mint_pda(pool_state: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[b"pool_lp_mint", pool_state.as_ref()],
        &RAYDIUM_CPMM_DEVNET_PROGRAM_ID,
    )
}

/// Derive Raydium CPMM token vault PDA (`["pool_vault", pool_state, mint]`).
pub fn derive_raydium_vault_pda(pool_state: &Pubkey, mint: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[b"pool_vault", pool_state.as_ref(), mint.as_ref()],
        &RAYDIUM_CPMM_DEVNET_PROGRAM_ID,
    )
}

/// Derive Raydium CPMM observation state PDA (`["observation", pool_state]`).
pub fn derive_raydium_observation_pda(pool_state: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[b"observation", pool_state.as_ref()],
        &RAYDIUM_CPMM_DEVNET_PROGRAM_ID,
    )
}
