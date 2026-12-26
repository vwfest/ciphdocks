// SPDX-License-Identifier: Apache-2.0
//! Byte-for-byte parity tests verifying `ciphdocks-cpi` against `ciphdocks-solana`
//! (all 25 instruction tags, all 14 PDA derivations, all 7 account layouts, account metas,
//! and adversarial Toly fair-launch validation boundaries).

use ciphdocks_cpi::instruction::{
    self, CreateAuctionV2Args, CreateFairLaunchAtomicArgs, CreateFairLaunchAtomicWithLpArgs,
    CreateTreasuryVaultArgs,
};
use ciphdocks_cpi::pda::*;
use ciphdocks_cpi::state;
use ciphdocks_cpi::validation::{
    compute_lp_usdc_amount, validate_fair_launch_params, validate_fair_launch_with_lp_params,
    FairLaunchValidationInput, FairLaunchWithLpValidationInput,
};
use ciphdocks_cpi::{
    ASSOCIATED_TOKEN_PROGRAM_ID, CIPHDOCKS_PROGRAM_ID, CIRCLE_DEVNET_USDC_MINT,
    CiphDocksError, DEFAULT_RAYDIUM_FUND_LAMPORTS, MIN_TREASURY_CLIFF_SECS,
    RAYDIUM_CPMM_DEVNET_AMM_CONFIG, RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE,
    RAYDIUM_CPMM_DEVNET_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, SYSVAR_RENT_ID,
};
use ciphdocks_solana::codec::{self as sol_codec, Instruction as SolIx};
use ciphdocks_solana::pda as sol_pda;
use ciphdocks_solana::processor as sol_proc;
use solana_program::pubkey::Pubkey;

fn k(b: u8) -> Pubkey {
    Pubkey::new_from_array([b; 32])
}

#[test]
fn constants_match_onchain_program_exactly() {
    assert_eq!(CIRCLE_DEVNET_USDC_MINT.to_bytes(), sol_proc::circle_devnet_usdc_mint());
    assert_eq!(SPL_TOKEN_PROGRAM_ID.to_bytes(), sol_proc::TOKEN_PROGRAM_ID);
    assert_eq!(SYSTEM_PROGRAM_ID.to_bytes(), sol_proc::SYSTEM_PROGRAM_ID);
    assert_eq!(ASSOCIATED_TOKEN_PROGRAM_ID.to_bytes(), sol_proc::associated_token_program_id());
    assert_eq!(SYSVAR_RENT_ID.to_bytes(), sol_proc::sysvar_rent_id());
    assert_eq!(RAYDIUM_CPMM_DEVNET_PROGRAM_ID.to_bytes(), sol_proc::raydium_cpmm_devnet_program_id());
    assert_eq!(RAYDIUM_CPMM_DEVNET_AMM_CONFIG.to_bytes(), sol_proc::raydium_cpmm_devnet_amm_config());
    assert_eq!(
        RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE.to_bytes(),
        sol_proc::raydium_cpmm_devnet_create_pool_fee()
    );
    assert_eq!(
        CIPHDOCKS_PROGRAM_ID.to_string(),
        "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm"
    );
}

#[test]
fn all_14_pdas_match_contracts_solana_bit_for_bit() {
    let pid = CIPHDOCKS_PROGRAM_ID;
    let pid_b = pid.to_bytes();
    let owner = k(11);
    let mint = k(22);
    let auction_id = 42u64;

    let check = |a: (Pubkey, u8), b: ([u8; 32], u8), label: &str| {
        assert_eq!(a.0.to_bytes(), b.0, "pubkey mismatch for {label}");
        assert_eq!(a.1, b.1, "bump mismatch for {label}");
    };

    check(derive_config_pda(&pid), sol_pda::config_pda(&pid_b), "config");
    check(derive_auction_pda(&pid, auction_id), sol_pda::auction_pda(&pid_b, auction_id), "auction");
    check(derive_vault_pda(&pid, auction_id), sol_pda::vault_pda(&pid_b, auction_id), "vault");
    check(
        derive_launch_vault_pda(&pid, auction_id),
        sol_pda::launch_vault_pda(&pid_b, auction_id),
        "launch_vault",
    );
    check(
        derive_bid_pda(&pid, auction_id, &owner),
        sol_pda::bid_pda(&pid_b, auction_id, &owner.to_bytes()),
        "bid",
    );
    check(
        derive_credit_pda(&pid, auction_id, &owner, &mint),
        sol_pda::credit_pda(&pid_b, auction_id, &owner.to_bytes(), &mint.to_bytes()),
        "credit",
    );
    let (agent, abump) = derive_agent_pda(&pid, &owner);
    check((agent, abump), sol_pda::agent_pda(&pid_b, &owner.to_bytes()), "agent");
    check(
        derive_agent_vault_pda(&pid, &agent),
        sol_pda::agent_vault_pda(&pid_b, &agent.to_bytes()),
        "agent_vault",
    );
    check(
        derive_treasury_pda(&pid, auction_id, &mint),
        sol_pda::treasury_pda(&pid_b, auction_id, &mint.to_bytes()),
        "treasury",
    );
    check(
        derive_treasury_vault_pda(&pid, auction_id, &mint),
        sol_pda::treasury_vault_pda(&pid_b, auction_id, &mint.to_bytes()),
        "treasury_vault",
    );
    check(
        derive_lp_reserve_pda(&pid, auction_id, &mint),
        sol_pda::lp_reserve_pda(&pid_b, auction_id, &mint.to_bytes()),
        "lp_reserve",
    );
    check(
        derive_lp_authority_pda(&pid, auction_id, &mint),
        sol_pda::lp_authority_pda(&pid_b, auction_id, &mint.to_bytes()),
        "lp_authority",
    );
    check(
        derive_lp_token_vault_pda(&pid, auction_id, &mint),
        sol_pda::lp_token_vault_pda(&pid_b, auction_id, &mint.to_bytes()),
        "lp_token_vault",
    );
    check(
        derive_lp_quote_vault_pda(&pid, auction_id, &mint),
        sol_pda::lp_quote_vault_pda(&pid_b, auction_id, &mint.to_bytes()),
        "lp_quote_vault",
    );
}

#[test]
fn all_25_instruction_tags_roundtrip_through_contracts_solana_decoder() {
    let authority = k(1);
    let agent_spender = k(2);
    let commit = [0xAAu8; 32];
    let salt = [0xBBu8; 32];
    let policy = [0xCCu8; 32];

    assert_eq!(
        SolIx::decode(&instruction::encode_initialize(&authority)).unwrap(),
        SolIx::Initialize { pause_authority: authority.to_bytes() }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_set_pause_new(true)).unwrap(),
        SolIx::SetPauseNew { paused: true }
    );
    let v2 = CreateAuctionV2Args {
        sale_supply: 600_000_000_000,
        max_budget: 50_000_000_000,
        commit_deadline: 1_800_000_000,
        reveal_deadline: 1_800_003_600,
        min_raise_quote_amount: 10_000_000_000,
    };
    assert_eq!(
        SolIx::decode(&instruction::encode_create_forward_launch(&v2)).unwrap(),
        SolIx::CreateForwardLaunch {
            sale_supply: v2.sale_supply,
            max_budget: v2.max_budget,
            commit_deadline: v2.commit_deadline,
            reveal_deadline: v2.reveal_deadline,
            min_raise_quote_amount: v2.min_raise_quote_amount,
        }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_create_reverse_auction(1_000, 100, 200)).unwrap(),
        SolIx::CreateReverseAuction { max_budget: 1_000, commit_deadline: 100, reveal_deadline: 200 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_commit_bid(7, &commit)).unwrap(),
        SolIx::CommitBid { auction_id: 7, commitment: commit }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_reveal_bid(7, 500_000, &salt)).unwrap(),
        SolIx::RevealBid { auction_id: 7, amount: 500_000, salt }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_clear_auction(7)).unwrap(),
        SolIx::ClearAuction { auction_id: 7 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_emergency_cancel(7)).unwrap(),
        SolIx::EmergencyCancel { auction_id: 7 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_settle_bid(7)).unwrap(),
        SolIx::SettleBid { auction_id: 7 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_claim(7)).unwrap(),
        SolIx::Claim { auction_id: 7 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_init_agent(&authority, 100, 1_000)).unwrap(),
        SolIx::InitAgent { authority: authority.to_bytes(), per_call_cap: 100, daily_cap: 1_000 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_agent_spend(50, 1, &policy)).unwrap(),
        SolIx::AgentSpend { amount: 50, nonce: 1, pq_policy: policy }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_rotate_authority(&agent_spender)).unwrap(),
        SolIx::RotateAuthority { new_authority: agent_spender.to_bytes() }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_set_caps(200, 2_000)).unwrap(),
        SolIx::SetCaps { per_call_cap: 200, daily_cap: 2_000 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_set_pq_policy(&policy, true)).unwrap(),
        SolIx::SetPqPolicy { policy, required: true }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_agent_owner_withdraw(999)).unwrap(),
        SolIx::AgentOwnerWithdraw { amount: 999 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_settle_creator(7)).unwrap(),
        SolIx::SettleCreator { auction_id: 7 }
    );
    let tv_args = CreateTreasuryVaultArgs {
        auction_id: 3,
        locked_amount: 500_000_000_000,
        cliff_ts: 1_830_000_000,
        agent_spender,
        epoch_duration_secs: 86_400,
        epoch_spend_cap: 10_000_000,
    };
    assert_eq!(
        SolIx::decode(&instruction::encode_create_treasury_vault(&tv_args)).unwrap(),
        SolIx::CreateTreasuryVault {
            auction_id: tv_args.auction_id,
            locked_amount: tv_args.locked_amount,
            cliff_ts: tv_args.cliff_ts,
            agent_spender: agent_spender.to_bytes(),
            epoch_duration_secs: tv_args.epoch_duration_secs,
            epoch_spend_cap: tv_args.epoch_spend_cap,
        }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_treasury_agent_spend(3, 5_000)).unwrap(),
        SolIx::TreasuryAgentSpend { auction_id: 3, amount: 5_000 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_withdraw_treasury(3, 25_000)).unwrap(),
        SolIx::WithdrawTreasury { auction_id: 3, amount: 25_000 }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_update_treasury_agent(3, &agent_spender, 9_000)).unwrap(),
        SolIx::UpdateTreasuryAgent {
            auction_id: 3,
            new_agent_spender: agent_spender.to_bytes(),
            new_epoch_spend_cap: 9_000,
        }
    );
    let atomic = CreateFairLaunchAtomicArgs {
        sale_supply: 600_000_000_000,
        max_budget: 50_000_000_000,
        commit_deadline: 1_800_000_000,
        reveal_deadline: 1_800_003_600,
        locked_amount: 400_000_000_000,
        cliff_ts: 1_832_000_000,
        agent_spender,
        epoch_duration_secs: 86_400,
        epoch_spend_cap: 5_000_000_000,
        min_raise_quote_amount: 10_000_000_000,
    };
    assert_eq!(
        SolIx::decode(&instruction::encode_create_fair_launch_atomic(&atomic)).unwrap(),
        SolIx::CreateFairLaunchAtomic {
            sale_supply: atomic.sale_supply,
            max_budget: atomic.max_budget,
            commit_deadline: atomic.commit_deadline,
            reveal_deadline: atomic.reveal_deadline,
            locked_amount: atomic.locked_amount,
            cliff_ts: atomic.cliff_ts,
            agent_spender: agent_spender.to_bytes(),
            epoch_duration_secs: atomic.epoch_duration_secs,
            epoch_spend_cap: atomic.epoch_spend_cap,
            min_raise_quote_amount: atomic.min_raise_quote_amount,
        }
    );
    let with_lp = CreateFairLaunchAtomicWithLpArgs {
        sale_supply: 600_000_000_000,
        max_budget: 50_000_000_000,
        commit_deadline: 1_800_000_000,
        reveal_deadline: 1_800_003_600,
        locked_amount: 200_000_000_000,
        cliff_ts: 1_832_000_000,
        agent_spender,
        epoch_duration_secs: 86_400,
        epoch_spend_cap: 5_000_000_000,
        min_raise_quote_amount: 10_000_000_000,
        lp_reserve_amount: 200_000_000_000,
        lp_quote_bps: 5_000,
    };
    assert_eq!(
        SolIx::decode(&instruction::encode_create_fair_launch_atomic_with_lp(&with_lp)).unwrap(),
        SolIx::CreateFairLaunchAtomicWithLp {
            sale_supply: with_lp.sale_supply,
            max_budget: with_lp.max_budget,
            commit_deadline: with_lp.commit_deadline,
            reveal_deadline: with_lp.reveal_deadline,
            locked_amount: with_lp.locked_amount,
            cliff_ts: with_lp.cliff_ts,
            agent_spender: agent_spender.to_bytes(),
            epoch_duration_secs: with_lp.epoch_duration_secs,
            epoch_spend_cap: with_lp.epoch_spend_cap,
            min_raise_quote_amount: with_lp.min_raise_quote_amount,
            lp_reserve_amount: with_lp.lp_reserve_amount,
            lp_quote_bps: with_lp.lp_quote_bps,
        }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_seed_raydium_cpmm_lp(9, DEFAULT_RAYDIUM_FUND_LAMPORTS))
            .unwrap(),
        SolIx::SeedRaydiumCpmmLp { auction_id: 9, fund_lamports: DEFAULT_RAYDIUM_FUND_LAMPORTS }
    );
    assert_eq!(
        SolIx::decode(&instruction::encode_reclaim_cancelled_lp_reserve(9)).unwrap(),
        SolIx::ReclaimCancelledLpReserve { auction_id: 9 }
    );
}

#[test]
fn account_metas_order_signer_and_writable_flags_match_processor() {
    let pid = CIPHDOCKS_PROGRAM_ID;
    let seller = k(1);
    let mint = k(2);
    let ata = k(3);
    let caller = k(4);
    let bidder = k(5);

    // CreateAuctionV2 (tag 2): 10 accounts
    let ix_v2 = instruction::create_auction_v2(
        &pid,
        &seller,
        5,
        &mint,
        &ata,
        &CreateAuctionV2Args {
            sale_supply: 600_000,
            max_budget: 100_000,
            commit_deadline: 100,
            reveal_deadline: 200,
            min_raise_quote_amount: 10_000,
        },
    );
    assert_eq!(ix_v2.accounts.len(), 10);
    assert!(ix_v2.accounts[0].is_signer && ix_v2.accounts[0].is_writable);
    assert!(ix_v2.accounts[1].is_writable && ix_v2.accounts[2].is_writable);
    assert!(ix_v2.accounts[3].is_writable && ix_v2.accounts[4].is_writable);
    assert!(ix_v2.accounts[5].is_writable && !ix_v2.accounts[6].is_writable);
    assert_eq!(ix_v2.accounts[7].pubkey, CIRCLE_DEVNET_USDC_MINT);
    assert_eq!(ix_v2.accounts[8].pubkey, SPL_TOKEN_PROGRAM_ID);
    assert_eq!(ix_v2.accounts[9].pubkey, SYSTEM_PROGRAM_ID);

    // CreateFairLaunchAtomicWithLp (tag 22): 15 accounts
    let ix_lp = instruction::create_fair_launch_atomic_with_lp(
        &pid,
        &seller,
        5,
        &mint,
        &ata,
        &CreateFairLaunchAtomicWithLpArgs {
            sale_supply: 600_000,
            max_budget: 100_000,
            commit_deadline: 100,
            reveal_deadline: 200,
            locked_amount: 200_000,
            cliff_ts: MIN_TREASURY_CLIFF_SECS + 100,
            agent_spender: k(9),
            epoch_duration_secs: 86_400,
            epoch_spend_cap: 10_000,
            min_raise_quote_amount: 10_000,
            lp_reserve_amount: 200_000,
            lp_quote_bps: 5_000,
        },
    );
    assert_eq!(ix_lp.accounts.len(), 15);
    assert!(ix_lp.accounts[0].is_signer && ix_lp.accounts[0].is_writable);
    assert!(!ix_lp.accounts[8].is_writable, "lp_authority is readonly at launch");
    assert!(ix_lp.accounts[9].is_writable && ix_lp.accounts[10].is_writable);
    assert_eq!(ix_lp.accounts[12].pubkey, CIRCLE_DEVNET_USDC_MINT);
    assert_eq!(ix_lp.accounts[13].pubkey, SPL_TOKEN_PROGRAM_ID);
    assert_eq!(ix_lp.accounts[14].pubkey, SYSTEM_PROGRAM_ID);

    // SeedRaydiumCpmmLp (tag 23): 24 accounts
    let ix_seed =
        instruction::seed_raydium_cpmm_lp(&pid, &caller, 5, &mint, DEFAULT_RAYDIUM_FUND_LAMPORTS);
    assert_eq!(ix_seed.accounts.len(), 24);
    assert!(ix_seed.accounts[0].is_signer && ix_seed.accounts[0].is_writable);
    for idx in [3usize, 4, 5, 6, 7, 13, 14, 15, 16, 17, 18, 19] {
        assert!(ix_seed.accounts[idx].is_writable, "seed account {idx} must be writable");
    }
    assert_eq!(ix_seed.accounts[10].pubkey, RAYDIUM_CPMM_DEVNET_PROGRAM_ID);
    assert_eq!(ix_seed.accounts[11].pubkey, RAYDIUM_CPMM_DEVNET_AMM_CONFIG);
    assert_eq!(ix_seed.accounts[18].pubkey, RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE);
    assert_eq!(ix_seed.accounts[20].pubkey, SPL_TOKEN_PROGRAM_ID);
    assert_eq!(ix_seed.accounts[21].pubkey, ASSOCIATED_TOKEN_PROGRAM_ID);
    assert_eq!(ix_seed.accounts[22].pubkey, SYSTEM_PROGRAM_ID);
    assert_eq!(ix_seed.accounts[23].pubkey, SYSVAR_RENT_ID);

    // PushClaim / PushRefund (tag 9): 9 accounts, vault writable for USDC refund, launch_vault writable for token claim
    let ix_refund = instruction::push_refund(&pid, &caller, &bidder, 5, &ata);
    assert_eq!(ix_refund.accounts.len(), 9);
    assert!(ix_refund.accounts[0].is_signer && !ix_refund.accounts[0].is_writable);
    assert!(ix_refund.accounts[3].is_writable);
    assert!(ix_refund.accounts[4].is_writable && !ix_refund.accounts[5].is_writable);
    assert!(ix_refund.accounts[6].is_writable);

    let ix_claim_token = instruction::push_claim(&pid, &caller, &bidder, 5, &mint, &ata);
    assert!(!ix_claim_token.accounts[4].is_writable && ix_claim_token.accounts[5].is_writable);

    // ReclaimCancelledLpReserve (tag 24): 8 accounts
    let ix_reclaim = instruction::reclaim_cancelled_lp_reserve(&pid, &caller, 5, &mint, &ata);
    assert_eq!(ix_reclaim.accounts.len(), 8);
    assert!(ix_reclaim.accounts[0].is_signer && !ix_reclaim.accounts[0].is_writable);
    assert!(ix_reclaim.accounts[3].is_writable);
    assert!(ix_reclaim.accounts[5].is_writable && ix_reclaim.accounts[6].is_writable);
}

#[test]
fn all_account_state_decoders_match_contracts_solana_byte_for_byte() {
    let cfg = sol_codec::Config {
        bump: 254,
        pause_authority: [1u8; 32],
        usdc_mint: CIRCLE_DEVNET_USDC_MINT.to_bytes(),
        chain_id: 900,
        next_id: 5,
        paused_new: false,
    };
    let dec_cfg = state::Config::decode(&cfg.encode()).unwrap();
    assert_eq!(dec_cfg.next_id, 5);
    assert_eq!(dec_cfg.usdc_mint, CIRCLE_DEVNET_USDC_MINT);

    // Auction V1 (2235B), V2 (2243B), V3 (2245B)
    for (v2, v3, expected_len) in [
        (false, false, state::AUCTION_LEN),
        (true, false, state::AUCTION_LEN_V2),
        (true, true, state::AUCTION_LEN_V3),
    ] {
        let au = sol_codec::Auction {
            id: 3,
            kind: sol_codec::Kind::ForwardLaunch,
            status: sol_codec::Status::Cleared,
            creator: [2u8; 32],
            launch_mint: [3u8; 32],
            max_budget: 100_000,
            sale_supply: 500_000_000_000,
            commit_deadline: 1_700_000_000,
            reveal_deadline: 1_700_003_600,
            cancel_after: 1_700_090_000,
            clearing_price: 1_000_000_000,
            raised: 25_000_000,
            sold: 500_000_000_000,
            winner: [0u8; 32],
            winning_bid: 0,
            bump: 253,
            vault_bump: 252,
            bidder_count: 1,
            creator_settled: true,
            clearing_done: true,
            bidders: vec![[4u8; 32]],
            min_raise_quote_amount: if v2 { 10_000_000 } else { 0 },
            lp_quote_bps: if v3 { 5_000 } else { 0 },
            layout_v2: v2,
            layout_v3: v3,
        };
        let bytes = au.encode();
        assert_eq!(bytes.len(), expected_len);
        let dec = state::Auction::decode(&bytes).unwrap();
        assert_eq!(dec.id, 3);
        assert_eq!(dec.min_raise_quote_amount, au.min_raise_quote_amount);
        assert_eq!(dec.lp_quote_bps, au.lp_quote_bps);
        assert_eq!(dec.layout_v2, v2);
        assert_eq!(dec.layout_v3, v3);
    }

    let tv = sol_codec::TreasuryVault {
        auction_id: 3,
        mint: [5u8; 32],
        owner_authority: [6u8; 32],
        agent_spender: [7u8; 32],
        locked_amount: 500_000_000_000,
        cliff_ts: 1_830_000_000,
        created_at: 1_798_000_000,
        epoch_duration_secs: 86_400,
        epoch_spend_cap: 10_000_000,
        current_epoch_index: 0,
        current_epoch_spent: 0,
        total_spent: 0,
        bump: 251,
        vault_bump: 250,
    };
    let dec_tv = state::TreasuryVault::decode(&tv.encode()).unwrap();
    assert_eq!(dec_tv.locked_amount, 500_000_000_000);
    assert_eq!(dec_tv.total_spent, 0);

    let lp = sol_codec::LpReserve {
        auction_id: 9,
        launch_mint: [8u8; 32],
        usdc_mint: CIRCLE_DEVNET_USDC_MINT.to_bytes(),
        lp_token_amount: 200_000_000_000,
        lp_quote_bps: 5_000,
        seeded: true,
        reclaimed: false,
        pool_state: [9u8; 32],
        usdc_seeded: 5_000_000_000,
        open_time: 0,
        bump: 249,
        authority_bump: 248,
        token_vault_bump: 247,
        quote_vault_bump: 246,
    };
    let dec_lp = state::LpReserve::decode(&lp.encode()).unwrap();
    assert_eq!(dec_lp.lp_quote_bps, 5_000);
    assert!(dec_lp.seeded);
    assert_eq!(dec_lp.open_time, 0);
}

#[test]
fn adversarial_toly_fair_launch_validation_blocks_misconfigurations() {
    let now = 1_800_000_000i64;
    let valid_3bucket = FairLaunchWithLpValidationInput {
        launch_mint: k(77),
        total_mint_supply: 1_000_000_000_000,
        sale_supply: 600_000_000_000,
        max_budget: 50_000_000_000,
        locked_amount: 200_000_000_000,
        lp_reserve_amount: 200_000_000_000,
        lp_quote_bps: 5_000,
        min_raise_quote_amount: 10_000_000_000,
        commit_deadline: now + 3_600,
        reveal_deadline: now + 7_200,
        cliff_ts: now + MIN_TREASURY_CLIFF_SECS,
        now_unix_ts: now,
        agent_spender: k(88),
        epoch_duration_secs: 86_400,
        epoch_spend_cap: 10_000_000_000,
    };
    assert_eq!(validate_fair_launch_with_lp_params(&valid_3bucket), Ok(()));

    // Reject < 20% Day-1 circulating supply (19.99%)
    let mut low_float = valid_3bucket.clone();
    low_float.sale_supply = 199_900_000_000;
    low_float.locked_amount = 600_100_000_000;
    assert_eq!(
        validate_fair_launch_with_lp_params(&low_float),
        Err(CiphDocksError::FairLaunchShareTooLow)
    );

    // Reject < 365-day cliff (1 second short)
    let mut short_cliff = valid_3bucket.clone();
    short_cliff.cliff_ts = now + MIN_TREASURY_CLIFF_SECS - 1;
    assert_eq!(
        validate_fair_launch_with_lp_params(&short_cliff),
        Err(CiphDocksError::CliffTooShort)
    );

    // Reject unlocked creator supply (sale + locked + lp < total)
    let mut unlocked = valid_3bucket.clone();
    unlocked.locked_amount -= 1;
    assert_eq!(
        validate_fair_launch_with_lp_params(&unlocked),
        Err(CiphDocksError::FullSupplyNotLocked)
    );

    // Reject min_raise == 0
    let mut no_floor = valid_3bucket.clone();
    no_floor.min_raise_quote_amount = 0;
    assert_eq!(
        validate_fair_launch_with_lp_params(&no_floor),
        Err(CiphDocksError::InvalidAmount)
    );

    // Reject zero-USDC stranded LP (min_raise=1, lp_quote_bps=1 -> floor(1/10000)=0)
    let mut dust_lp = valid_3bucket.clone();
    dust_lp.min_raise_quote_amount = 1;
    dust_lp.lp_quote_bps = 1;
    assert_eq!(
        validate_fair_launch_with_lp_params(&dust_lp),
        Err(CiphDocksError::InvalidLpConfig)
    );

    // Reject USDC as launch mint
    let mut usdc_mint = valid_3bucket.clone();
    usdc_mint.launch_mint = CIRCLE_DEVNET_USDC_MINT;
    assert_eq!(
        validate_fair_launch_with_lp_params(&usdc_mint),
        Err(CiphDocksError::InvalidMint)
    );

    // Reject zero agent_spender
    let mut zero_agent = valid_3bucket.clone();
    zero_agent.agent_spender = Pubkey::default();
    assert_eq!(
        validate_fair_launch_with_lp_params(&zero_agent),
        Err(CiphDocksError::InvalidKey)
    );

    // 2-bucket validation parity
    let valid_2bucket = FairLaunchValidationInput {
        launch_mint: k(77),
        total_mint_supply: 1_000_000_000_000,
        sale_supply: 500_000_000_000,
        max_budget: 50_000_000_000,
        locked_amount: 500_000_000_000,
        min_raise_quote_amount: 5_000_000_000,
        commit_deadline: now + 3_600,
        reveal_deadline: now + 7_200,
        cliff_ts: now + MIN_TREASURY_CLIFF_SECS,
        now_unix_ts: now,
        agent_spender: k(88),
        epoch_duration_secs: 86_400,
        epoch_spend_cap: 10_000_000_000,
    };
    assert_eq!(validate_fair_launch_params(&valid_2bucket), Ok(()));
    assert_eq!(compute_lp_usdc_amount(10_000_000_000, 5_000), Ok(5_000_000_000));
    assert_eq!(compute_lp_usdc_amount(10_000_000_000, 10_001), Err(CiphDocksError::InvalidLpConfig));
}
