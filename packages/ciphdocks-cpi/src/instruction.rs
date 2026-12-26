// SPDX-License-Identifier: Apache-2.0
//! Exact wire-format instruction encoders and `solana_program::instruction::Instruction`
//! builders for all 25 live CiphDocks instructions (tags 0..=24).

use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::pubkey::Pubkey;

use crate::pda::*;
use crate::{
    ASSOCIATED_TOKEN_PROGRAM_ID, CIRCLE_DEVNET_USDC_MINT, RAYDIUM_CPMM_DEVNET_AMM_CONFIG,
    RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE, RAYDIUM_CPMM_DEVNET_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID,
    SYSTEM_PROGRAM_ID, SYSVAR_RENT_ID,
};

pub const TAG_INITIALIZE: u8 = 0;
pub const TAG_SET_PAUSE_NEW: u8 = 1;
pub const TAG_CREATE_FORWARD_LAUNCH: u8 = 2;
pub const TAG_CREATE_REVERSE_AUCTION: u8 = 3;
pub const TAG_COMMIT_BID: u8 = 4;
pub const TAG_REVEAL_BID: u8 = 5;
pub const TAG_CLEAR_AUCTION: u8 = 6;
pub const TAG_EMERGENCY_CANCEL: u8 = 7;
pub const TAG_SETTLE_BID: u8 = 8;
pub const TAG_CLAIM: u8 = 9;
pub const TAG_INIT_AGENT: u8 = 10;
pub const TAG_AGENT_SPEND: u8 = 11;
pub const TAG_ROTATE_AUTHORITY: u8 = 12;
pub const TAG_SET_CAPS: u8 = 13;
pub const TAG_SET_PQ_POLICY: u8 = 14;
pub const TAG_AGENT_OWNER_WITHDRAW: u8 = 15;
pub const TAG_SETTLE_CREATOR: u8 = 16;
pub const TAG_CREATE_TREASURY_VAULT: u8 = 17;
pub const TAG_TREASURY_AGENT_SPEND: u8 = 18;
pub const TAG_WITHDRAW_TREASURY: u8 = 19;
pub const TAG_UPDATE_TREASURY_AGENT: u8 = 20;
pub const TAG_CREATE_FAIR_LAUNCH_ATOMIC: u8 = 21;
pub const TAG_CREATE_FAIR_LAUNCH_ATOMIC_WITH_LP: u8 = 22;
pub const TAG_SEED_RAYDIUM_CPMM_LP: u8 = 23;
pub const TAG_RECLAIM_CANCELLED_LP_RESERVE: u8 = 24;

// ---------------- Wire Encoders (1:1 with packages/contracts-solana/src/codec.rs) ----------------

pub fn encode_initialize(pause_authority: &Pubkey) -> Vec<u8> {
    let mut b = Vec::with_capacity(33);
    b.push(TAG_INITIALIZE);
    b.extend_from_slice(pause_authority.as_ref());
    b
}

pub fn encode_set_pause_new(paused: bool) -> Vec<u8> {
    vec![TAG_SET_PAUSE_NEW, u8::from(paused)]
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateAuctionV2Args {
    pub sale_supply: u64,
    pub max_budget: u64,
    pub commit_deadline: i64,
    pub reveal_deadline: i64,
    pub min_raise_quote_amount: u64,
}

pub fn encode_create_forward_launch(args: &CreateAuctionV2Args) -> Vec<u8> {
    let mut b = Vec::with_capacity(41);
    b.push(TAG_CREATE_FORWARD_LAUNCH);
    b.extend_from_slice(&args.sale_supply.to_le_bytes());
    b.extend_from_slice(&args.max_budget.to_le_bytes());
    b.extend_from_slice(&args.commit_deadline.to_le_bytes());
    b.extend_from_slice(&args.reveal_deadline.to_le_bytes());
    b.extend_from_slice(&args.min_raise_quote_amount.to_le_bytes());
    b
}

pub fn encode_create_reverse_auction(
    max_budget: u64,
    commit_deadline: i64,
    reveal_deadline: i64,
) -> Vec<u8> {
    let mut b = Vec::with_capacity(25);
    b.push(TAG_CREATE_REVERSE_AUCTION);
    b.extend_from_slice(&max_budget.to_le_bytes());
    b.extend_from_slice(&commit_deadline.to_le_bytes());
    b.extend_from_slice(&reveal_deadline.to_le_bytes());
    b
}

pub fn encode_commit_bid(auction_id: u64, commitment: &[u8; 32]) -> Vec<u8> {
    let mut b = Vec::with_capacity(41);
    b.push(TAG_COMMIT_BID);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b.extend_from_slice(commitment);
    b
}

pub fn encode_reveal_bid(auction_id: u64, amount: u64, salt: &[u8; 32]) -> Vec<u8> {
    let mut b = Vec::with_capacity(49);
    b.push(TAG_REVEAL_BID);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b.extend_from_slice(&amount.to_le_bytes());
    b.extend_from_slice(salt);
    b
}

pub fn encode_clear_auction(auction_id: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(9);
    b.push(TAG_CLEAR_AUCTION);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b
}

pub fn encode_emergency_cancel(auction_id: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(9);
    b.push(TAG_EMERGENCY_CANCEL);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b
}

pub fn encode_settle_bid(auction_id: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(9);
    b.push(TAG_SETTLE_BID);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b
}

pub fn encode_settle_creator(auction_id: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(9);
    b.push(TAG_SETTLE_CREATOR);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b
}

pub fn encode_claim(auction_id: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(9);
    b.push(TAG_CLAIM);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b
}

pub fn encode_init_agent(authority: &Pubkey, per_call_cap: u64, daily_cap: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(49);
    b.push(TAG_INIT_AGENT);
    b.extend_from_slice(authority.as_ref());
    b.extend_from_slice(&per_call_cap.to_le_bytes());
    b.extend_from_slice(&daily_cap.to_le_bytes());
    b
}

pub fn encode_agent_spend(amount: u64, nonce: u64, pq_policy: &[u8; 32]) -> Vec<u8> {
    let mut b = Vec::with_capacity(49);
    b.push(TAG_AGENT_SPEND);
    b.extend_from_slice(&amount.to_le_bytes());
    b.extend_from_slice(&nonce.to_le_bytes());
    b.extend_from_slice(pq_policy);
    b
}

pub fn encode_rotate_authority(new_authority: &Pubkey) -> Vec<u8> {
    let mut b = Vec::with_capacity(33);
    b.push(TAG_ROTATE_AUTHORITY);
    b.extend_from_slice(new_authority.as_ref());
    b
}

pub fn encode_set_caps(per_call_cap: u64, daily_cap: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(17);
    b.push(TAG_SET_CAPS);
    b.extend_from_slice(&per_call_cap.to_le_bytes());
    b.extend_from_slice(&daily_cap.to_le_bytes());
    b
}

pub fn encode_set_pq_policy(policy: &[u8; 32], required: bool) -> Vec<u8> {
    let mut b = Vec::with_capacity(34);
    b.push(TAG_SET_PQ_POLICY);
    b.extend_from_slice(policy);
    b.push(u8::from(required));
    b
}

pub fn encode_agent_owner_withdraw(amount: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(9);
    b.push(TAG_AGENT_OWNER_WITHDRAW);
    b.extend_from_slice(&amount.to_le_bytes());
    b
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateTreasuryVaultArgs {
    pub auction_id: u64,
    pub locked_amount: u64,
    pub cliff_ts: i64,
    pub agent_spender: Pubkey,
    pub epoch_duration_secs: i64,
    pub epoch_spend_cap: u64,
}

pub fn encode_create_treasury_vault(args: &CreateTreasuryVaultArgs) -> Vec<u8> {
    let mut b = Vec::with_capacity(73);
    b.push(TAG_CREATE_TREASURY_VAULT);
    b.extend_from_slice(&args.auction_id.to_le_bytes());
    b.extend_from_slice(&args.locked_amount.to_le_bytes());
    b.extend_from_slice(&args.cliff_ts.to_le_bytes());
    b.extend_from_slice(args.agent_spender.as_ref());
    b.extend_from_slice(&args.epoch_duration_secs.to_le_bytes());
    b.extend_from_slice(&args.epoch_spend_cap.to_le_bytes());
    b
}

pub fn encode_treasury_agent_spend(auction_id: u64, amount: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(17);
    b.push(TAG_TREASURY_AGENT_SPEND);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b.extend_from_slice(&amount.to_le_bytes());
    b
}

pub fn encode_withdraw_treasury(auction_id: u64, amount: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(17);
    b.push(TAG_WITHDRAW_TREASURY);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b.extend_from_slice(&amount.to_le_bytes());
    b
}

pub fn encode_update_treasury_agent(
    auction_id: u64,
    new_agent_spender: &Pubkey,
    new_epoch_spend_cap: u64,
) -> Vec<u8> {
    let mut b = Vec::with_capacity(49);
    b.push(TAG_UPDATE_TREASURY_AGENT);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b.extend_from_slice(new_agent_spender.as_ref());
    b.extend_from_slice(&new_epoch_spend_cap.to_le_bytes());
    b
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateFairLaunchAtomicArgs {
    pub sale_supply: u64,
    pub max_budget: u64,
    pub commit_deadline: i64,
    pub reveal_deadline: i64,
    pub locked_amount: u64,
    pub cliff_ts: i64,
    pub agent_spender: Pubkey,
    pub epoch_duration_secs: i64,
    pub epoch_spend_cap: u64,
    pub min_raise_quote_amount: u64,
}

pub fn encode_create_fair_launch_atomic(args: &CreateFairLaunchAtomicArgs) -> Vec<u8> {
    let mut b = Vec::with_capacity(105);
    b.push(TAG_CREATE_FAIR_LAUNCH_ATOMIC);
    b.extend_from_slice(&args.sale_supply.to_le_bytes());
    b.extend_from_slice(&args.max_budget.to_le_bytes());
    b.extend_from_slice(&args.commit_deadline.to_le_bytes());
    b.extend_from_slice(&args.reveal_deadline.to_le_bytes());
    b.extend_from_slice(&args.locked_amount.to_le_bytes());
    b.extend_from_slice(&args.cliff_ts.to_le_bytes());
    b.extend_from_slice(args.agent_spender.as_ref());
    b.extend_from_slice(&args.epoch_duration_secs.to_le_bytes());
    b.extend_from_slice(&args.epoch_spend_cap.to_le_bytes());
    b.extend_from_slice(&args.min_raise_quote_amount.to_le_bytes());
    b
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateFairLaunchAtomicWithLpArgs {
    pub sale_supply: u64,
    pub max_budget: u64,
    pub commit_deadline: i64,
    pub reveal_deadline: i64,
    pub locked_amount: u64,
    pub cliff_ts: i64,
    pub agent_spender: Pubkey,
    pub epoch_duration_secs: i64,
    pub epoch_spend_cap: u64,
    pub min_raise_quote_amount: u64,
    pub lp_reserve_amount: u64,
    pub lp_quote_bps: u16,
}

pub fn encode_create_fair_launch_atomic_with_lp(args: &CreateFairLaunchAtomicWithLpArgs) -> Vec<u8> {
    let mut b = Vec::with_capacity(115);
    b.push(TAG_CREATE_FAIR_LAUNCH_ATOMIC_WITH_LP);
    b.extend_from_slice(&args.sale_supply.to_le_bytes());
    b.extend_from_slice(&args.max_budget.to_le_bytes());
    b.extend_from_slice(&args.commit_deadline.to_le_bytes());
    b.extend_from_slice(&args.reveal_deadline.to_le_bytes());
    b.extend_from_slice(&args.locked_amount.to_le_bytes());
    b.extend_from_slice(&args.cliff_ts.to_le_bytes());
    b.extend_from_slice(args.agent_spender.as_ref());
    b.extend_from_slice(&args.epoch_duration_secs.to_le_bytes());
    b.extend_from_slice(&args.epoch_spend_cap.to_le_bytes());
    b.extend_from_slice(&args.min_raise_quote_amount.to_le_bytes());
    b.extend_from_slice(&args.lp_reserve_amount.to_le_bytes());
    b.extend_from_slice(&args.lp_quote_bps.to_le_bytes());
    b
}

pub fn encode_seed_raydium_cpmm_lp(auction_id: u64, fund_lamports: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(17);
    b.push(TAG_SEED_RAYDIUM_CPMM_LP);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b.extend_from_slice(&fund_lamports.to_le_bytes());
    b
}

pub fn encode_reclaim_cancelled_lp_reserve(auction_id: u64) -> Vec<u8> {
    let mut b = Vec::with_capacity(9);
    b.push(TAG_RECLAIM_CANCELLED_LP_RESERVE);
    b.extend_from_slice(&auction_id.to_le_bytes());
    b
}

// ---------------- Typed Solana Instruction Builders ----------------

pub fn initialize(program_id: &Pubkey, payer: &Pubkey, pause_authority: &Pubkey) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(config, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_initialize(pause_authority),
    }
}

pub fn set_pause_new(program_id: &Pubkey, pause_authority: &Pubkey, paused: bool) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*pause_authority, true),
            AccountMeta::new(config, false),
        ],
        data: encode_set_pause_new(paused),
    }
}

/// Build `CreateForwardLaunch` (V2 auction with `min_raise_quote_amount` graduation floor, tag 2).
pub fn create_auction_v2(
    program_id: &Pubkey,
    seller: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
    seller_launch_ata: &Pubkey,
    args: &CreateAuctionV2Args,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    let (launch_vault, _) = derive_launch_vault_pda(program_id, auction_id);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*seller, true),
            AccountMeta::new(config, false),
            AccountMeta::new(auction, false),
            AccountMeta::new(vault, false),
            AccountMeta::new(launch_vault, false),
            AccountMeta::new(*seller_launch_ata, false),
            AccountMeta::new_readonly(*launch_mint, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_create_forward_launch(args),
    }
}

pub fn create_reverse_auction(
    program_id: &Pubkey,
    poster: &Pubkey,
    auction_id: u64,
    poster_usdc_ata: &Pubkey,
    max_budget: u64,
    commit_deadline: i64,
    reveal_deadline: i64,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*poster, true),
            AccountMeta::new(config, false),
            AccountMeta::new(auction, false),
            AccountMeta::new(vault, false),
            AccountMeta::new(*poster_usdc_ata, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_create_reverse_auction(max_budget, commit_deadline, reveal_deadline),
    }
}

pub fn commit_bid(
    program_id: &Pubkey,
    bidder: &Pubkey,
    auction_id: u64,
    bidder_usdc_ata: &Pubkey,
    commitment: &[u8; 32],
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (bid, _) = derive_bid_pda(program_id, auction_id, bidder);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*bidder, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new(auction, false),
            AccountMeta::new(bid, false),
            AccountMeta::new(vault, false),
            AccountMeta::new(*bidder_usdc_ata, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_commit_bid(auction_id, commitment),
    }
}

pub fn reveal_bid(
    program_id: &Pubkey,
    bidder: &Pubkey,
    auction_id: u64,
    amount: u64,
    salt: &[u8; 32],
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (bid, _) = derive_bid_pda(program_id, auction_id, bidder);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*bidder, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new_readonly(auction, false),
            AccountMeta::new(bid, false),
        ],
        data: encode_reveal_bid(auction_id, amount, salt),
    }
}

pub fn clear_auction(
    program_id: &Pubkey,
    caller: &Pubkey,
    auction_id: u64,
    bidders_in_commit_order: &[Pubkey],
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    let (launch_vault, _) = derive_launch_vault_pda(program_id, auction_id);
    let mut accounts = Vec::with_capacity(5 + bidders_in_commit_order.len());
    accounts.push(AccountMeta::new_readonly(*caller, true));
    accounts.push(AccountMeta::new_readonly(config, false));
    accounts.push(AccountMeta::new(auction, false));
    accounts.push(AccountMeta::new_readonly(vault, false));
    accounts.push(AccountMeta::new_readonly(launch_vault, false));
    for bidder in bidders_in_commit_order {
        let (bid, _) = derive_bid_pda(program_id, auction_id, bidder);
        accounts.push(AccountMeta::new(bid, false));
    }
    Instruction {
        program_id: *program_id,
        accounts,
        data: encode_clear_auction(auction_id),
    }
}

pub fn emergency_cancel(program_id: &Pubkey, caller: &Pubkey, auction_id: u64) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*caller, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new(auction, false),
        ],
        data: encode_emergency_cancel(auction_id),
    }
}

/// Permissionless push-capable bid settlement: `payer` (bidder or any crank) materializes
/// `bidder`'s USDC refund and launch-token allocation Credit PDAs.
pub fn settle_bid(
    program_id: &Pubkey,
    payer: &Pubkey,
    bidder: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (bid, _) = derive_bid_pda(program_id, auction_id, bidder);
    let (credit_usdc, _) = derive_credit_pda(program_id, auction_id, bidder, &CIRCLE_DEVNET_USDC_MINT);
    let (credit_launch, _) = derive_credit_pda(program_id, auction_id, bidder, launch_mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new_readonly(auction, false),
            AccountMeta::new(bid, false),
            AccountMeta::new(credit_usdc, false),
            AccountMeta::new(credit_launch, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_settle_bid(auction_id),
    }
}

pub fn settle_creator(
    program_id: &Pubkey,
    creator: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (credit_usdc, _) = derive_credit_pda(program_id, auction_id, creator, &CIRCLE_DEVNET_USDC_MINT);
    let (credit_launch, _) = derive_credit_pda(program_id, auction_id, creator, launch_mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*creator, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new(auction, false),
            AccountMeta::new(credit_usdc, false),
            AccountMeta::new(credit_launch, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_settle_creator(auction_id),
    }
}

/// Permissionless push-capable claim / refund (tag 9). Never checks the pause flag.
/// `caller` may be `owner` or any third-party crank; `destination_ata` MUST be owned by `owner`.
pub fn push_claim(
    program_id: &Pubkey,
    caller: &Pubkey,
    owner: &Pubkey,
    auction_id: u64,
    mint: &Pubkey,
    destination_ata: &Pubkey,
) -> Instruction {
    let is_launch = *mint != CIRCLE_DEVNET_USDC_MINT;
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (credit, _) = derive_credit_pda(program_id, auction_id, owner, mint);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    let (launch_vault, _) = derive_launch_vault_pda(program_id, auction_id);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*caller, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new_readonly(auction, false),
            AccountMeta::new(credit, false),
            if is_launch {
                AccountMeta::new_readonly(vault, false)
            } else {
                AccountMeta::new(vault, false)
            },
            if is_launch {
                AccountMeta::new(launch_vault, false)
            } else {
                AccountMeta::new_readonly(launch_vault, false)
            },
            AccountMeta::new(*destination_ata, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        ],
        data: encode_claim(auction_id),
    }
}

/// Convenience alias for pushing a USDC refund to `owner`'s USDC ATA via tag 9.
pub fn push_refund(
    program_id: &Pubkey,
    caller: &Pubkey,
    owner: &Pubkey,
    auction_id: u64,
    owner_usdc_ata: &Pubkey,
) -> Instruction {
    push_claim(
        program_id,
        caller,
        owner,
        auction_id,
        &CIRCLE_DEVNET_USDC_MINT,
        owner_usdc_ata,
    )
}

pub fn init_agent(
    program_id: &Pubkey,
    owner: &Pubkey,
    authority: &Pubkey,
    per_call_cap: u64,
    daily_cap: u64,
) -> Instruction {
    let (agent, _) = derive_agent_pda(program_id, owner);
    let (agent_vault, _) = derive_agent_vault_pda(program_id, &agent);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*owner, true),
            AccountMeta::new(agent, false),
            AccountMeta::new(agent_vault, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_init_agent(authority, per_call_cap, daily_cap),
    }
}

pub fn agent_spend(
    program_id: &Pubkey,
    authority: &Pubkey,
    owner: &Pubkey,
    destination: &Pubkey,
    amount: u64,
    nonce: u64,
    pq_policy: &[u8; 32],
) -> Instruction {
    let (agent, _) = derive_agent_pda(program_id, owner);
    let (agent_vault, _) = derive_agent_vault_pda(program_id, &agent);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*authority, true),
            AccountMeta::new(agent, false),
            AccountMeta::new(agent_vault, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        ],
        data: encode_agent_spend(amount, nonce, pq_policy),
    }
}

pub fn rotate_authority(
    program_id: &Pubkey,
    authority: &Pubkey,
    owner: &Pubkey,
    new_authority: &Pubkey,
) -> Instruction {
    let (agent, _) = derive_agent_pda(program_id, owner);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*authority, true),
            AccountMeta::new(agent, false),
        ],
        data: encode_rotate_authority(new_authority),
    }
}

pub fn set_caps(
    program_id: &Pubkey,
    owner: &Pubkey,
    per_call_cap: u64,
    daily_cap: u64,
) -> Instruction {
    let (agent, _) = derive_agent_pda(program_id, owner);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(agent, false),
        ],
        data: encode_set_caps(per_call_cap, daily_cap),
    }
}

pub fn set_pq_policy(
    program_id: &Pubkey,
    owner: &Pubkey,
    policy: &[u8; 32],
    required: bool,
) -> Instruction {
    let (agent, _) = derive_agent_pda(program_id, owner);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new(agent, false),
        ],
        data: encode_set_pq_policy(policy, required),
    }
}

pub fn agent_owner_withdraw(
    program_id: &Pubkey,
    owner: &Pubkey,
    destination: &Pubkey,
    amount: u64,
) -> Instruction {
    let (agent, _) = derive_agent_pda(program_id, owner);
    let (agent_vault, _) = derive_agent_vault_pda(program_id, &agent);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*owner, true),
            AccountMeta::new_readonly(agent, false),
            AccountMeta::new(agent_vault, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        ],
        data: encode_agent_owner_withdraw(amount),
    }
}

pub fn create_treasury_vault(
    program_id: &Pubkey,
    owner_authority: &Pubkey,
    mint: &Pubkey,
    owner_token_ata: &Pubkey,
    args: &CreateTreasuryVaultArgs,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, args.auction_id);
    let (treasury, _) = derive_treasury_pda(program_id, args.auction_id, mint);
    let (treasury_vault, _) = derive_treasury_vault_pda(program_id, args.auction_id, mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*owner_authority, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new_readonly(auction, false),
            AccountMeta::new(treasury, false),
            AccountMeta::new(treasury_vault, false),
            AccountMeta::new(*owner_token_ata, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_create_treasury_vault(args),
    }
}

pub fn treasury_agent_spend(
    program_id: &Pubkey,
    agent_spender: &Pubkey,
    auction_id: u64,
    mint: &Pubkey,
    destination: &Pubkey,
    amount: u64,
) -> Instruction {
    let (treasury, _) = derive_treasury_pda(program_id, auction_id, mint);
    let (treasury_vault, _) = derive_treasury_vault_pda(program_id, auction_id, mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*agent_spender, true),
            AccountMeta::new(treasury, false),
            AccountMeta::new(treasury_vault, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        ],
        data: encode_treasury_agent_spend(auction_id, amount),
    }
}

pub fn withdraw_treasury(
    program_id: &Pubkey,
    owner_authority: &Pubkey,
    auction_id: u64,
    mint: &Pubkey,
    destination: &Pubkey,
    amount: u64,
) -> Instruction {
    let (treasury, _) = derive_treasury_pda(program_id, auction_id, mint);
    let (treasury_vault, _) = derive_treasury_vault_pda(program_id, auction_id, mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*owner_authority, true),
            AccountMeta::new(treasury, false),
            AccountMeta::new(treasury_vault, false),
            AccountMeta::new(*destination, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        ],
        data: encode_withdraw_treasury(auction_id, amount),
    }
}

pub fn update_treasury_agent(
    program_id: &Pubkey,
    owner_authority: &Pubkey,
    auction_id: u64,
    mint: &Pubkey,
    new_agent_spender: &Pubkey,
    new_epoch_spend_cap: u64,
) -> Instruction {
    let (treasury, _) = derive_treasury_pda(program_id, auction_id, mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*owner_authority, true),
            AccountMeta::new(treasury, false),
        ],
        data: encode_update_treasury_agent(auction_id, new_agent_spender, new_epoch_spend_cap),
    }
}

/// Build `CreateFairLaunchAtomic` (tag 21): 2-bucket atomic fair launch locking 100% of
/// non-auction supply in a keyless 365-day `TreasuryVault` PDA.
pub fn create_fair_launch_atomic(
    program_id: &Pubkey,
    seller: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
    seller_launch_ata: &Pubkey,
    args: &CreateFairLaunchAtomicArgs,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    let (launch_vault, _) = derive_launch_vault_pda(program_id, auction_id);
    let (treasury, _) = derive_treasury_pda(program_id, auction_id, launch_mint);
    let (treasury_vault, _) = derive_treasury_vault_pda(program_id, auction_id, launch_mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*seller, true),
            AccountMeta::new(config, false),
            AccountMeta::new(auction, false),
            AccountMeta::new(vault, false),
            AccountMeta::new(launch_vault, false),
            AccountMeta::new(treasury, false),
            AccountMeta::new(treasury_vault, false),
            AccountMeta::new(*seller_launch_ata, false),
            AccountMeta::new_readonly(*launch_mint, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_create_fair_launch_atomic(args),
    }
}

/// Build `CreateFairLaunchAtomicWithLp` (tag 22): 3-bucket atomic fair launch carving
/// public auction + Raydium CPMM Auto-LP reserve + 365-day keyless `TreasuryVault` == 100% supply.
pub fn create_fair_launch_atomic_with_lp(
    program_id: &Pubkey,
    seller: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
    seller_launch_ata: &Pubkey,
    args: &CreateFairLaunchAtomicWithLpArgs,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    let (launch_vault, _) = derive_launch_vault_pda(program_id, auction_id);
    let (treasury, _) = derive_treasury_pda(program_id, auction_id, launch_mint);
    let (treasury_vault, _) = derive_treasury_vault_pda(program_id, auction_id, launch_mint);
    let (lp_reserve, _) = derive_lp_reserve_pda(program_id, auction_id, launch_mint);
    let (lp_authority, _) = derive_lp_authority_pda(program_id, auction_id, launch_mint);
    let (lp_token_vault, _) = derive_lp_token_vault_pda(program_id, auction_id, launch_mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*seller, true),
            AccountMeta::new(config, false),
            AccountMeta::new(auction, false),
            AccountMeta::new(vault, false),
            AccountMeta::new(launch_vault, false),
            AccountMeta::new(treasury, false),
            AccountMeta::new(treasury_vault, false),
            AccountMeta::new(lp_reserve, false),
            AccountMeta::new_readonly(lp_authority, false),
            AccountMeta::new(lp_token_vault, false),
            AccountMeta::new(*seller_launch_ata, false),
            AccountMeta::new_readonly(*launch_mint, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
        ],
        data: encode_create_fair_launch_atomic_with_lp(args),
    }
}

/// Build `SeedRaydiumCpmmLp` (tag 23, 24 accounts): permissionless single-tx Raydium CPMM
/// Devnet CPI Auto-LP seeder with permanent keyless PDA LP-token lock.
pub fn seed_raydium_cpmm_lp(
    program_id: &Pubkey,
    caller: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
    fund_lamports: u64,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (vault, _) = derive_vault_pda(program_id, auction_id);
    let (lp_reserve, _) = derive_lp_reserve_pda(program_id, auction_id, launch_mint);
    let (lp_authority, _) = derive_lp_authority_pda(program_id, auction_id, launch_mint);
    let (lp_token_vault, _) = derive_lp_token_vault_pda(program_id, auction_id, launch_mint);
    let (lp_quote_vault, _) = derive_lp_quote_vault_pda(program_id, auction_id, launch_mint);

    let (token_0, token_1) = sort_raydium_mints(launch_mint, &CIRCLE_DEVNET_USDC_MINT);
    let (raydium_authority, _) = derive_raydium_authority_pda();
    let (pool_state, _) =
        derive_raydium_pool_state_pda(&RAYDIUM_CPMM_DEVNET_AMM_CONFIG, launch_mint, &CIRCLE_DEVNET_USDC_MINT);
    let (lp_mint, _) = derive_raydium_lp_mint_pda(&pool_state);
    let creator_lp_token = derive_associated_token_address(&lp_authority, &lp_mint);
    let (token_0_vault, _) = derive_raydium_vault_pda(&pool_state, &token_0);
    let (token_1_vault, _) = derive_raydium_vault_pda(&pool_state, &token_1);
    let (observation_state, _) = derive_raydium_observation_pda(&pool_state);

    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new(*caller, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new_readonly(auction, false),
            AccountMeta::new(vault, false),
            AccountMeta::new(lp_reserve, false),
            AccountMeta::new(lp_authority, false),
            AccountMeta::new(lp_token_vault, false),
            AccountMeta::new(lp_quote_vault, false),
            AccountMeta::new_readonly(*launch_mint, false),
            AccountMeta::new_readonly(CIRCLE_DEVNET_USDC_MINT, false),
            AccountMeta::new_readonly(RAYDIUM_CPMM_DEVNET_PROGRAM_ID, false),
            AccountMeta::new_readonly(RAYDIUM_CPMM_DEVNET_AMM_CONFIG, false),
            AccountMeta::new_readonly(raydium_authority, false),
            AccountMeta::new(pool_state, false),
            AccountMeta::new(lp_mint, false),
            AccountMeta::new(creator_lp_token, false),
            AccountMeta::new(token_0_vault, false),
            AccountMeta::new(token_1_vault, false),
            AccountMeta::new(RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE, false),
            AccountMeta::new(observation_state, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(ASSOCIATED_TOKEN_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(SYSVAR_RENT_ID, false),
        ],
        data: encode_seed_raydium_cpmm_lp(auction_id, fund_lamports),
    }
}

/// Build `ReclaimCancelledLpReserve` (tag 24, 8 accounts): permissionless push-capable
/// wind-down reclaim of unused LP reserve tokens back to `auction.creator`'s ATA.
pub fn reclaim_cancelled_lp_reserve(
    program_id: &Pubkey,
    caller: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
    creator_destination_ata: &Pubkey,
) -> Instruction {
    let (config, _) = derive_config_pda(program_id);
    let (auction, _) = derive_auction_pda(program_id, auction_id);
    let (lp_reserve, _) = derive_lp_reserve_pda(program_id, auction_id, launch_mint);
    let (lp_authority, _) = derive_lp_authority_pda(program_id, auction_id, launch_mint);
    let (lp_token_vault, _) = derive_lp_token_vault_pda(program_id, auction_id, launch_mint);
    Instruction {
        program_id: *program_id,
        accounts: vec![
            AccountMeta::new_readonly(*caller, true),
            AccountMeta::new_readonly(config, false),
            AccountMeta::new_readonly(auction, false),
            AccountMeta::new(lp_reserve, false),
            AccountMeta::new_readonly(lp_authority, false),
            AccountMeta::new(lp_token_vault, false),
            AccountMeta::new(*creator_destination_ata, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        ],
        data: encode_reclaim_cancelled_lp_reserve(auction_id),
    }
}
