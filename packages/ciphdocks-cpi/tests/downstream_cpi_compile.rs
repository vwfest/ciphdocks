// SPDX-License-Identifier: Apache-2.0
//! Compile-time CPI integration test proving a downstream Solana program can invoke
//! `ciphdocks_cpi::cpi::*` via both `invoke` and `invoke_signed` cleanly with zero
//! lifetime, account-meta, or `solana-program` version conflicts.

use ciphdocks_cpi::cpi::{
    self, CommitBidAccounts, CreateAuctionV2Accounts, CreateFairLaunchAtomicWithLpAccounts,
    PushClaimAccounts, ReclaimCancelledLpReserveAccounts, RevealBidAccounts,
    SeedRaydiumCpmmLpAccounts, SettleBidAccounts, WithdrawTreasuryAccounts,
};
use ciphdocks_cpi::instruction::{CreateAuctionV2Args, CreateFairLaunchAtomicWithLpArgs};
use ciphdocks_cpi::{CIPHDOCKS_PROGRAM_ID, DEFAULT_RAYDIUM_FUND_LAMPORTS};
use solana_program::account_info::AccountInfo;
use solana_program::entrypoint::ProgramResult;
use solana_program::pubkey::Pubkey;

#[allow(dead_code)]
fn downstream_launch_via_pda_signer<'info>(
    accounts: &[AccountInfo<'info>],
    auction_id: u64,
    args: &CreateFairLaunchAtomicWithLpArgs,
    bump: u8,
) -> ProgramResult {
    let cpi_accounts = CreateFairLaunchAtomicWithLpAccounts {
        seller: &accounts[0],
        config: &accounts[1],
        auction: &accounts[2],
        vault: &accounts[3],
        launch_vault: &accounts[4],
        treasury: &accounts[5],
        treasury_vault: &accounts[6],
        lp_reserve: &accounts[7],
        lp_authority: &accounts[8],
        lp_token_vault: &accounts[9],
        seller_launch_ata: &accounts[10],
        launch_mint: &accounts[11],
        usdc_mint: &accounts[12],
        token_program: &accounts[13],
        system_program: &accounts[14],
    };
    let seeds: &[&[u8]] = &[b"downstream_launcher", &[bump]];
    cpi::create_fair_launch_atomic_with_lp(
        &CIPHDOCKS_PROGRAM_ID,
        &cpi_accounts,
        auction_id,
        args,
        &[seeds],
    )
}

#[allow(dead_code)]
fn downstream_create_auction_v2<'info>(
    accounts: &[AccountInfo<'info>],
    auction_id: u64,
    args: &CreateAuctionV2Args,
) -> ProgramResult {
    let cpi_accounts = CreateAuctionV2Accounts {
        seller: &accounts[0],
        config: &accounts[1],
        auction: &accounts[2],
        vault: &accounts[3],
        launch_vault: &accounts[4],
        seller_launch_ata: &accounts[5],
        launch_mint: &accounts[6],
        usdc_mint: &accounts[7],
        token_program: &accounts[8],
        system_program: &accounts[9],
    };
    cpi::create_auction_v2(&CIPHDOCKS_PROGRAM_ID, &cpi_accounts, auction_id, args, &[])
}

#[allow(dead_code)]
fn downstream_bid_reveal_settle_push<'info>(
    accounts: &[AccountInfo<'info>],
    bidder: &Pubkey,
    launch_mint: &Pubkey,
    auction_id: u64,
    commitment: &[u8; 32],
    amount: u64,
    salt: &[u8; 32],
) -> ProgramResult {
    cpi::commit_bid(
        &CIPHDOCKS_PROGRAM_ID,
        &CommitBidAccounts {
            bidder: &accounts[0],
            config: &accounts[1],
            auction: &accounts[2],
            bid: &accounts[3],
            vault: &accounts[4],
            bidder_usdc_ata: &accounts[5],
            usdc_mint: &accounts[6],
            token_program: &accounts[7],
            system_program: &accounts[8],
        },
        auction_id,
        commitment,
        &[],
    )?;
    cpi::reveal_bid(
        &CIPHDOCKS_PROGRAM_ID,
        &RevealBidAccounts {
            bidder: &accounts[0],
            config: &accounts[1],
            auction: &accounts[2],
            bid: &accounts[3],
        },
        auction_id,
        amount,
        salt,
        &[],
    )?;
    cpi::settle_bid(
        &CIPHDOCKS_PROGRAM_ID,
        &SettleBidAccounts {
            payer: &accounts[0],
            config: &accounts[1],
            auction: &accounts[2],
            bid: &accounts[3],
            credit_usdc: &accounts[4],
            credit_launch: &accounts[5],
            system_program: &accounts[6],
        },
        bidder,
        auction_id,
        launch_mint,
        &[],
    )?;
    let claim_accounts = PushClaimAccounts {
        caller: &accounts[0],
        config: &accounts[1],
        auction: &accounts[2],
        credit: &accounts[3],
        vault: &accounts[4],
        launch_vault: &accounts[5],
        destination_ata: &accounts[6],
        mint: &accounts[7],
        token_program: &accounts[8],
    };
    cpi::push_claim(&CIPHDOCKS_PROGRAM_ID, &claim_accounts, bidder, auction_id, &[])?;
    cpi::push_refund(&CIPHDOCKS_PROGRAM_ID, &claim_accounts, bidder, auction_id, &[])
}

#[allow(dead_code)]
fn downstream_seed_and_reclaim_and_withdraw<'info>(
    accounts: &[AccountInfo<'info>],
    auction_id: u64,
    launch_mint: &Pubkey,
) -> ProgramResult {
    cpi::seed_raydium_cpmm_lp(
        &CIPHDOCKS_PROGRAM_ID,
        &SeedRaydiumCpmmLpAccounts {
            caller: &accounts[0],
            config: &accounts[1],
            auction: &accounts[2],
            vault: &accounts[3],
            lp_reserve: &accounts[4],
            lp_authority: &accounts[5],
            lp_token_vault: &accounts[6],
            lp_quote_vault: &accounts[7],
            launch_mint: &accounts[8],
            usdc_mint: &accounts[9],
            raydium_cpmm_program: &accounts[10],
            amm_config: &accounts[11],
            raydium_authority: &accounts[12],
            pool_state: &accounts[13],
            lp_mint: &accounts[14],
            creator_lp_token: &accounts[15],
            token_0_vault: &accounts[16],
            token_1_vault: &accounts[17],
            create_pool_fee: &accounts[18],
            observation_state: &accounts[19],
            token_program: &accounts[20],
            associated_token_program: &accounts[21],
            system_program: &accounts[22],
            rent_sysvar: &accounts[23],
        },
        auction_id,
        DEFAULT_RAYDIUM_FUND_LAMPORTS,
        &[],
    )?;
    cpi::reclaim_cancelled_lp_reserve(
        &CIPHDOCKS_PROGRAM_ID,
        &ReclaimCancelledLpReserveAccounts {
            caller: &accounts[0],
            config: &accounts[1],
            auction: &accounts[2],
            lp_reserve: &accounts[3],
            lp_authority: &accounts[4],
            lp_token_vault: &accounts[5],
            creator_destination_ata: &accounts[6],
            token_program: &accounts[7],
        },
        auction_id,
        launch_mint,
        &[],
    )?;
    cpi::withdraw_treasury(
        &CIPHDOCKS_PROGRAM_ID,
        &WithdrawTreasuryAccounts {
            owner_authority: &accounts[0],
            treasury: &accounts[1],
            treasury_vault: &accounts[2],
            destination: &accounts[3],
            mint: &accounts[4],
            token_program: &accounts[5],
        },
        auction_id,
        1_000,
        &[],
    )
}

#[test]
fn downstream_cpi_surface_compiles_cleanly() {
    // Linking and compiling the CPI functions above verifies account lifetimes,
    // AccountInfo slices, invoke/invoke_signed signatures, and solana-program 2.2.1 parity.
    assert_eq!(CIPHDOCKS_PROGRAM_ID.to_bytes().len(), 32);
}
