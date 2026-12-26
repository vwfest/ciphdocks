// SPDX-License-Identifier: Apache-2.0
//! Typed `invoke` and `invoke_signed` CPI wrappers for downstream Solana programs.

use solana_program::account_info::AccountInfo;
use solana_program::entrypoint::ProgramResult;
use solana_program::program::{invoke, invoke_signed};
use solana_program::pubkey::Pubkey;

use crate::instruction::{
    self, CreateAuctionV2Args, CreateFairLaunchAtomicArgs, CreateFairLaunchAtomicWithLpArgs,
};

fn dispatch_cpi(
    ix: &solana_program::instruction::Instruction,
    accounts: &[AccountInfo],
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    if signer_seeds.is_empty() {
        invoke(ix, accounts)
    } else {
        invoke_signed(ix, accounts, signer_seeds)
    }
}

pub struct CreateAuctionV2Accounts<'a, 'info> {
    pub seller: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub vault: &'a AccountInfo<'info>,
    pub launch_vault: &'a AccountInfo<'info>,
    pub seller_launch_ata: &'a AccountInfo<'info>,
    pub launch_mint: &'a AccountInfo<'info>,
    pub usdc_mint: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
}

pub fn create_auction_v2(
    program_id: &Pubkey,
    accounts: &CreateAuctionV2Accounts,
    auction_id: u64,
    args: &CreateAuctionV2Args,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::create_auction_v2(
        program_id,
        accounts.seller.key,
        auction_id,
        accounts.launch_mint.key,
        accounts.seller_launch_ata.key,
        args,
    );
    let infos = [
        accounts.seller.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.vault.clone(),
        accounts.launch_vault.clone(),
        accounts.seller_launch_ata.clone(),
        accounts.launch_mint.clone(),
        accounts.usdc_mint.clone(),
        accounts.token_program.clone(),
        accounts.system_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct CreateFairLaunchAtomicAccounts<'a, 'info> {
    pub seller: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub vault: &'a AccountInfo<'info>,
    pub launch_vault: &'a AccountInfo<'info>,
    pub treasury: &'a AccountInfo<'info>,
    pub treasury_vault: &'a AccountInfo<'info>,
    pub seller_launch_ata: &'a AccountInfo<'info>,
    pub launch_mint: &'a AccountInfo<'info>,
    pub usdc_mint: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
}

pub fn create_fair_launch_atomic(
    program_id: &Pubkey,
    accounts: &CreateFairLaunchAtomicAccounts,
    auction_id: u64,
    args: &CreateFairLaunchAtomicArgs,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::create_fair_launch_atomic(
        program_id,
        accounts.seller.key,
        auction_id,
        accounts.launch_mint.key,
        accounts.seller_launch_ata.key,
        args,
    );
    let infos = [
        accounts.seller.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.vault.clone(),
        accounts.launch_vault.clone(),
        accounts.treasury.clone(),
        accounts.treasury_vault.clone(),
        accounts.seller_launch_ata.clone(),
        accounts.launch_mint.clone(),
        accounts.usdc_mint.clone(),
        accounts.token_program.clone(),
        accounts.system_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct CreateFairLaunchAtomicWithLpAccounts<'a, 'info> {
    pub seller: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub vault: &'a AccountInfo<'info>,
    pub launch_vault: &'a AccountInfo<'info>,
    pub treasury: &'a AccountInfo<'info>,
    pub treasury_vault: &'a AccountInfo<'info>,
    pub lp_reserve: &'a AccountInfo<'info>,
    pub lp_authority: &'a AccountInfo<'info>,
    pub lp_token_vault: &'a AccountInfo<'info>,
    pub seller_launch_ata: &'a AccountInfo<'info>,
    pub launch_mint: &'a AccountInfo<'info>,
    pub usdc_mint: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
}

pub fn create_fair_launch_atomic_with_lp(
    program_id: &Pubkey,
    accounts: &CreateFairLaunchAtomicWithLpAccounts,
    auction_id: u64,
    args: &CreateFairLaunchAtomicWithLpArgs,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::create_fair_launch_atomic_with_lp(
        program_id,
        accounts.seller.key,
        auction_id,
        accounts.launch_mint.key,
        accounts.seller_launch_ata.key,
        args,
    );
    let infos = [
        accounts.seller.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.vault.clone(),
        accounts.launch_vault.clone(),
        accounts.treasury.clone(),
        accounts.treasury_vault.clone(),
        accounts.lp_reserve.clone(),
        accounts.lp_authority.clone(),
        accounts.lp_token_vault.clone(),
        accounts.seller_launch_ata.clone(),
        accounts.launch_mint.clone(),
        accounts.usdc_mint.clone(),
        accounts.token_program.clone(),
        accounts.system_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct CommitBidAccounts<'a, 'info> {
    pub bidder: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub bid: &'a AccountInfo<'info>,
    pub vault: &'a AccountInfo<'info>,
    pub bidder_usdc_ata: &'a AccountInfo<'info>,
    pub usdc_mint: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
}

pub fn commit_bid(
    program_id: &Pubkey,
    accounts: &CommitBidAccounts,
    auction_id: u64,
    commitment: &[u8; 32],
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::commit_bid(
        program_id,
        accounts.bidder.key,
        auction_id,
        accounts.bidder_usdc_ata.key,
        commitment,
    );
    let infos = [
        accounts.bidder.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.bid.clone(),
        accounts.vault.clone(),
        accounts.bidder_usdc_ata.clone(),
        accounts.usdc_mint.clone(),
        accounts.token_program.clone(),
        accounts.system_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct RevealBidAccounts<'a, 'info> {
    pub bidder: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub bid: &'a AccountInfo<'info>,
}

pub fn reveal_bid(
    program_id: &Pubkey,
    accounts: &RevealBidAccounts,
    auction_id: u64,
    amount: u64,
    salt: &[u8; 32],
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::reveal_bid(program_id, accounts.bidder.key, auction_id, amount, salt);
    let infos = [
        accounts.bidder.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.bid.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct SettleBidAccounts<'a, 'info> {
    pub payer: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub bid: &'a AccountInfo<'info>,
    pub credit_usdc: &'a AccountInfo<'info>,
    pub credit_launch: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
}

pub fn settle_bid(
    program_id: &Pubkey,
    accounts: &SettleBidAccounts,
    bidder: &Pubkey,
    auction_id: u64,
    launch_mint: &Pubkey,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::settle_bid(program_id, accounts.payer.key, bidder, auction_id, launch_mint);
    let infos = [
        accounts.payer.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.bid.clone(),
        accounts.credit_usdc.clone(),
        accounts.credit_launch.clone(),
        accounts.system_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct PushClaimAccounts<'a, 'info> {
    pub caller: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub credit: &'a AccountInfo<'info>,
    pub vault: &'a AccountInfo<'info>,
    pub launch_vault: &'a AccountInfo<'info>,
    pub destination_ata: &'a AccountInfo<'info>,
    pub mint: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

pub fn push_claim(
    program_id: &Pubkey,
    accounts: &PushClaimAccounts,
    owner: &Pubkey,
    auction_id: u64,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::push_claim(
        program_id,
        accounts.caller.key,
        owner,
        auction_id,
        accounts.mint.key,
        accounts.destination_ata.key,
    );
    let infos = [
        accounts.caller.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.credit.clone(),
        accounts.vault.clone(),
        accounts.launch_vault.clone(),
        accounts.destination_ata.clone(),
        accounts.mint.clone(),
        accounts.token_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub fn push_refund(
    program_id: &Pubkey,
    accounts: &PushClaimAccounts,
    owner: &Pubkey,
    auction_id: u64,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::push_refund(
        program_id,
        accounts.caller.key,
        owner,
        auction_id,
        accounts.destination_ata.key,
    );
    let infos = [
        accounts.caller.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.credit.clone(),
        accounts.vault.clone(),
        accounts.launch_vault.clone(),
        accounts.destination_ata.clone(),
        accounts.mint.clone(),
        accounts.token_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct WithdrawTreasuryAccounts<'a, 'info> {
    pub owner_authority: &'a AccountInfo<'info>,
    pub treasury: &'a AccountInfo<'info>,
    pub treasury_vault: &'a AccountInfo<'info>,
    pub destination: &'a AccountInfo<'info>,
    pub mint: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

pub fn withdraw_treasury(
    program_id: &Pubkey,
    accounts: &WithdrawTreasuryAccounts,
    auction_id: u64,
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::withdraw_treasury(
        program_id,
        accounts.owner_authority.key,
        auction_id,
        accounts.mint.key,
        accounts.destination.key,
        amount,
    );
    let infos = [
        accounts.owner_authority.clone(),
        accounts.treasury.clone(),
        accounts.treasury_vault.clone(),
        accounts.destination.clone(),
        accounts.mint.clone(),
        accounts.token_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct SeedRaydiumCpmmLpAccounts<'a, 'info> {
    pub caller: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub vault: &'a AccountInfo<'info>,
    pub lp_reserve: &'a AccountInfo<'info>,
    pub lp_authority: &'a AccountInfo<'info>,
    pub lp_token_vault: &'a AccountInfo<'info>,
    pub lp_quote_vault: &'a AccountInfo<'info>,
    pub launch_mint: &'a AccountInfo<'info>,
    pub usdc_mint: &'a AccountInfo<'info>,
    pub raydium_cpmm_program: &'a AccountInfo<'info>,
    pub amm_config: &'a AccountInfo<'info>,
    pub raydium_authority: &'a AccountInfo<'info>,
    pub pool_state: &'a AccountInfo<'info>,
    pub lp_mint: &'a AccountInfo<'info>,
    pub creator_lp_token: &'a AccountInfo<'info>,
    pub token_0_vault: &'a AccountInfo<'info>,
    pub token_1_vault: &'a AccountInfo<'info>,
    pub create_pool_fee: &'a AccountInfo<'info>,
    pub observation_state: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub associated_token_program: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
    pub rent_sysvar: &'a AccountInfo<'info>,
}

pub fn seed_raydium_cpmm_lp(
    program_id: &Pubkey,
    accounts: &SeedRaydiumCpmmLpAccounts,
    auction_id: u64,
    fund_lamports: u64,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::seed_raydium_cpmm_lp(
        program_id,
        accounts.caller.key,
        auction_id,
        accounts.launch_mint.key,
        fund_lamports,
    );
    let infos = [
        accounts.caller.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.vault.clone(),
        accounts.lp_reserve.clone(),
        accounts.lp_authority.clone(),
        accounts.lp_token_vault.clone(),
        accounts.lp_quote_vault.clone(),
        accounts.launch_mint.clone(),
        accounts.usdc_mint.clone(),
        accounts.raydium_cpmm_program.clone(),
        accounts.amm_config.clone(),
        accounts.raydium_authority.clone(),
        accounts.pool_state.clone(),
        accounts.lp_mint.clone(),
        accounts.creator_lp_token.clone(),
        accounts.token_0_vault.clone(),
        accounts.token_1_vault.clone(),
        accounts.create_pool_fee.clone(),
        accounts.observation_state.clone(),
        accounts.token_program.clone(),
        accounts.associated_token_program.clone(),
        accounts.system_program.clone(),
        accounts.rent_sysvar.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}

pub struct ReclaimCancelledLpReserveAccounts<'a, 'info> {
    pub caller: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub auction: &'a AccountInfo<'info>,
    pub lp_reserve: &'a AccountInfo<'info>,
    pub lp_authority: &'a AccountInfo<'info>,
    pub lp_token_vault: &'a AccountInfo<'info>,
    pub creator_destination_ata: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
}

pub fn reclaim_cancelled_lp_reserve(
    program_id: &Pubkey,
    accounts: &ReclaimCancelledLpReserveAccounts,
    auction_id: u64,
    launch_mint: &Pubkey,
    signer_seeds: &[&[&[u8]]],
) -> ProgramResult {
    let ix = instruction::reclaim_cancelled_lp_reserve(
        program_id,
        accounts.caller.key,
        auction_id,
        launch_mint,
        accounts.creator_destination_ata.key,
    );
    let infos = [
        accounts.caller.clone(),
        accounts.config.clone(),
        accounts.auction.clone(),
        accounts.lp_reserve.clone(),
        accounts.lp_authority.clone(),
        accounts.lp_token_vault.clone(),
        accounts.creator_destination_ata.clone(),
        accounts.token_program.clone(),
    ];
    dispatch_cpi(&ix, &infos, signer_seeds)
}
