mod common;
use common::*;

use ciphdocks_solana::codec::*;
use ciphdocks_solana::error::Error;
use ciphdocks_solana::pda::*;
use ciphdocks_solana::poseidon::{bid_commitment, fr_from_u64};
use ciphdocks_solana::processor::*;

const ONE_YEAR_SECS: i64 = 365 * 24 * 60 * 60;
const DAY_SECS: i64 = 24 * 60 * 60;

/// Token-2022 program ID (must always be rejected).
fn token_2022_program_id() -> Key {
    base58_pubkey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").expect("token2022")
}

fn ix_init(pause_authority: Key) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(0);
    w.key(&pause_authority);
    w.b
}

fn ix_set_pause(paused: bool) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(1);
    w.bool(paused);
    w.b
}

fn ix_create_forward(sale_supply: u64, max_budget: u64, commit_dl: i64, reveal_dl: i64) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(2);
    w.u64(sale_supply);
    w.u64(max_budget);
    w.i64(commit_dl);
    w.i64(reveal_dl);
    w.b
}

fn ix_commit(auction_id: u64, commitment: [u8; 32]) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(4);
    w.u64(auction_id);
    w.key(&commitment);
    w.b
}

fn ix_emergency_cancel(auction_id: u64) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(7);
    w.u64(auction_id);
    w.b
}

fn ix_create_treasury(
    auction_id: u64,
    locked_amount: u64,
    cliff_ts: i64,
    agent_spender: Key,
    epoch_duration_secs: i64,
    epoch_spend_cap: u64,
) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(17);
    w.u64(auction_id);
    w.u64(locked_amount);
    w.i64(cliff_ts);
    w.key(&agent_spender);
    w.i64(epoch_duration_secs);
    w.u64(epoch_spend_cap);
    w.b
}

fn ix_treasury_agent_spend(auction_id: u64, amount: u64) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(18);
    w.u64(auction_id);
    w.u64(amount);
    w.b
}

fn ix_withdraw_treasury(auction_id: u64, amount: u64) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(19);
    w.u64(auction_id);
    w.u64(amount);
    w.b
}

fn ix_update_treasury_agent(auction_id: u64, new_agent: Key, new_cap: u64) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(20);
    w.u64(auction_id);
    w.key(&new_agent);
    w.u64(new_cap);
    w.b
}

struct LaunchFixture {
    w: World,
    seller: Key,
    agent: Key,
    launch_mint: Key,
    seller_launch_ata: Key,
    seller_usdc_ata: Key,
    auction_id: u64,
    reveal_dl: i64,
}

fn setup_forward_launch_with_mint(
    sale_supply: u64,
    seller_extra_tokens: u64,
    total_mint_supply: u64,
    mint_authority: Option<Key>,
) -> LaunchFixture {
    let mut w = World::new();
    w.programs();
    let usdc = circle_devnet_usdc_mint();
    let launch_mint = key(50);
    let seller = key(10);
    let agent = key(20);
    let seller_launch_ata = key(60);
    let seller_usdc_ata = key(61);
    w.wallet(seller);
    w.wallet(agent);
    w.mint(usdc, 6);
    w.mint_with_supply(launch_mint, 6, total_mint_supply, mint_authority);
    w.token_account(seller_launch_ata, launch_mint, seller, sale_supply + seller_extra_tokens);
    w.token_account(seller_usdc_ata, usdc, seller, 10_000_000);

    let (cfg, _) = config_pda(&w.program_id);
    w.exec(
        &[sw(seller), wr(cfg), r(usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
        &ix_init(seller),
    )
    .expect("init config");

    let auction_id = 1u64;
    let (au, _) = auction_pda(&w.program_id, auction_id);
    let (v, _) = vault_pda(&w.program_id, auction_id);
    let (lv, _) = launch_vault_pda(&w.program_id, auction_id);
    let commit_dl = w.now + 3_600;
    let reveal_dl = w.now + 7_200;
    w.exec(
        &[
            sw(seller),
            wr(cfg),
            wr(au),
            wr(v),
            wr(lv),
            wr(seller_launch_ata),
            r(launch_mint),
            r(usdc),
            r(TOKEN_PROGRAM_ID),
            r(SYSTEM_PROGRAM_ID),
        ],
        &ix_create_forward(sale_supply, 1_000_000, commit_dl, reveal_dl),
    )
    .expect("create forward launch");

    LaunchFixture {
        w,
        seller,
        agent,
        launch_mint,
        seller_launch_ata,
        seller_usdc_ata,
        auction_id,
        reveal_dl,
    }
}

fn setup_forward_launch(sale_supply: u64, seller_extra_tokens: u64) -> LaunchFixture {
    setup_forward_launch_with_mint(sale_supply, seller_extra_tokens, sale_supply + seller_extra_tokens, None)
}

#[test]
fn exploit_creator_self_bid_forbidden() {
    let mut f = setup_forward_launch(200_000_000, 800_000_000);
    let usdc = circle_devnet_usdc_mint();
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (v, _) = vault_pda(&f.w.program_id, f.auction_id);
    let (bid, _) = bid_pda(&f.w.program_id, f.auction_id, &f.seller);
    let salt = fr_from_u64(42);
    let commit = bid_commitment(CHAIN_ID_SOLANA, &f.w.program_id, f.auction_id, &f.seller, 500_000, &salt)
        .expect("commit");

    let err = f
        .w
        .exec(
            &[
                sw(f.seller),
                r(cfg),
                wr(au),
                wr(bid),
                wr(v),
                wr(f.seller_usdc_ata),
                r(usdc),
                r(TOKEN_PROGRAM_ID),
                r(SYSTEM_PROGRAM_ID),
            ],
            &ix_commit(f.auction_id, commit),
        )
        .unwrap_err();
    assert_eq!(err, Error::CreatorSelfBidForbidden);
}

#[test]
fn exploit_high1_active_mint_and_freeze_authority_and_hidden_supply_rejected() {
    // Defense-in-depth on CreateTreasuryVault (CreateAuction also blocks all three up front).
    let mut f = setup_forward_launch(250_000, 750_000);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let metas = [
        sw(f.seller),
        r(cfg),
        r(au),
        wr(tr),
        wr(tv),
        wr(f.seller_launch_ata),
        r(f.launch_mint),
        r(TOKEN_PROGRAM_ID),
        r(SYSTEM_PROGRAM_ID),
    ];

    // 1. Active mint authority (mint_auth_opt == 1) -> MintAuthorityNotRevoked
    f.w.mint_with_authorities(f.launch_mint, 6, 1_000_000, Some(key(10)), None);
    assert_eq!(
        f.w.exec(
            &metas,
            &ix_create_treasury(f.auction_id, 750_000, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::MintAuthorityNotRevoked
    );

    // 2. Active freeze authority (freeze_auth_opt == 1) -> FreezeAuthorityNotRevoked
    f.w.mint_with_authorities(f.launch_mint, 6, 1_000_000, None, Some(key(10)));
    assert_eq!(
        f.w.exec(
            &metas,
            &ix_create_treasury(f.auction_id, 750_000, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::FreezeAuthorityNotRevoked
    );

    // 3. Inflated / hidden mint supply where real share drops below 20% -> FairLaunchShareTooLow
    f.w.mint_with_authorities(f.launch_mint, 6, 5_000_000, None, None);
    assert_eq!(
        f.w.exec(
            &metas,
            &ix_create_treasury(f.auction_id, 50_000, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::FairLaunchShareTooLow
    );
}

#[test]
fn exploit_high2_zero_and_short_cliff_rejected_and_min_365d_cliff_accepted() {
    let mut f = setup_forward_launch(200_000, 800_000);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);

    // 0-second cliff (cliff_ts == now) must be rejected!
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 800_000, f.w.now, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::CliffTooShort
    );

    // 1 second under 365-day floor must be rejected!
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 800_000, f.w.now + MIN_TREASURY_CLIFF_SECS - 1, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::CliffTooShort
    );

    // Exact 365-day floor accepted!
    f.w.exec(
        &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
        &ix_create_treasury(f.auction_id, 800_000, f.w.now + MIN_TREASURY_CLIFF_SECS, f.agent, DAY_SECS, 10_000),
    )
    .expect("exact 365-day cliff floor accepted");
}

#[test]
fn exploit_medium2_paused_protocol_and_cancelled_auction_rejected() {
    // 1. Paused protocol rejects CreateTreasuryVault
    let mut f = setup_forward_launch(200_000, 800_000);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);

    f.w.exec(&[s(f.seller), wr(cfg)], &ix_set_pause(true)).expect("pause");
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 800_000, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::Paused
    );
    f.w.exec(&[s(f.seller), wr(cfg)], &ix_set_pause(false)).expect("unpause");

    // 2. Cancelled auction rejects CreateTreasuryVault
    f.w.now = f.reveal_dl + CANCEL_GRACE + 1;
    f.w.exec(&[s(f.seller), r(cfg), wr(au)], &ix_emergency_cancel(f.auction_id))
        .expect("emergency cancel");
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 800_000, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::WrongStatus
    );
}

#[test]
fn fair_launch_share_below_20_percent_rejected() {
    // CreateAuction itself rejects 199_999 / 1_000_000 (19.9999% < 20%), and
    // CreateTreasuryVault also enforces the same invariant against live mint supply.
    let mut f = setup_forward_launch(200_000, 800_000);
    // Inflate live supply by 1 so 200_000 / 1_000_001 < 20%
    f.w.mint_with_supply(f.launch_mint, 6, 1_000_001, None);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let cliff_ts = f.w.now + ONE_YEAR_SECS;

    let err = f
        .w
        .exec(
            &[
                sw(f.seller),
                r(cfg),
                r(au),
                wr(tr),
                wr(tv),
                wr(f.seller_launch_ata),
                r(f.launch_mint),
                r(TOKEN_PROGRAM_ID),
                r(SYSTEM_PROGRAM_ID),
            ],
            &ix_create_treasury(f.auction_id, 800_000, cliff_ts, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err();
    assert_eq!(err, Error::FairLaunchShareTooLow);
}

#[test]
fn pre_cliff_withdrawal_and_agent_spend_rejected_then_post_cliff_fixed_epoch_cap_and_rollover_work() {
    // Exact 20% auction (200_000) + 80% locked treasury (800_000) = 1_000_000 total
    let mut f = setup_forward_launch(200_000, 800_000);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let cliff_ts = f.w.now + ONE_YEAR_SECS;

    f.w.exec(
        &[
            sw(f.seller),
            r(cfg),
            r(au),
            wr(tr),
            wr(tv),
            wr(f.seller_launch_ata),
            r(f.launch_mint),
            r(TOKEN_PROGRAM_ID),
            r(SYSTEM_PROGRAM_ID),
        ],
        &ix_create_treasury(f.auction_id, 800_000, cliff_ts, f.agent, DAY_SECS, 50_000),
    )
    .expect("create treasury vault");
    assert_eq!(f.w.balance(&tv), 800_000);
    assert_eq!(f.w.balance(&f.seller_launch_ata), 0);

    let recipient = key(30);
    let recipient_ata = key(70);
    f.w.wallet(recipient);
    f.w.token_account(recipient_ata, f.launch_mint, recipient, 0);

    // 1 second before cliff: BOTH agent spend AND owner withdrawal must be rejected!
    f.w.now = cliff_ts - 1;
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(recipient_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 1),
        )
        .unwrap_err(),
        Error::CliffNotReached
    );
    assert_eq!(
        f.w.exec(
            &[s(f.seller), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_withdraw_treasury(f.auction_id, 1),
        )
        .unwrap_err(),
        Error::CliffNotReached
    );

    // At cliff: agent spend exceeding epoch_spend_cap in single tx rejected
    f.w.now = cliff_ts;
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(recipient_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 50_001),
        )
        .unwrap_err(),
        Error::EpochCapExceeded
    );

    // Two spends within fixed epoch 0 summing to 50_000 succeed; 3rd spend of 1 fails
    f.w.exec(
        &[s(f.agent), wr(tr), wr(tv), wr(recipient_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
        &ix_treasury_agent_spend(f.auction_id, 30_000),
    )
    .expect("spend 1");
    f.w.exec(
        &[s(f.agent), wr(tr), wr(tv), wr(recipient_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
        &ix_treasury_agent_spend(f.auction_id, 20_000),
    )
    .expect("spend 2");
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(recipient_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 1),
        )
        .unwrap_err(),
        Error::EpochCapExceeded
    );
    assert_eq!(f.w.balance(&recipient_ata), 50_000);

    // Advance to fixed epoch 1 (cliff_ts + DAY_SECS): cap resets and spend succeeds!
    f.w.now = cliff_ts + DAY_SECS;
    f.w.exec(
        &[s(f.agent), wr(tr), wr(tv), wr(recipient_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
        &ix_treasury_agent_spend(f.auction_id, 50_000),
    )
    .expect("spend after epoch rollover");
    assert_eq!(f.w.balance(&recipient_ata), 100_000);
    assert_eq!(f.w.balance(&tv), 700_000);

    // Post-cliff owner withdrawal succeeds
    f.w.exec(
        &[s(f.seller), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
        &ix_withdraw_treasury(f.auction_id, 100_000),
    )
    .expect("owner post-cliff withdraw");
    assert_eq!(f.w.balance(&f.seller_launch_ata), 100_000);
    assert_eq!(f.w.balance(&tv), 600_000);
}

#[test]
fn exploit_agent_authority_escalation_mint_substitution_and_token2022_rejected() {
    let mut f = setup_forward_launch(200_000, 800_000);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let cliff_ts = f.w.now + ONE_YEAR_SECS;

    f.w.exec(
        &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
        &ix_create_treasury(f.auction_id, 800_000, cliff_ts, f.agent, DAY_SECS, 50_000),
    )
    .expect("create treasury vault");

    f.w.now = cliff_ts;

    // 1. Agent cannot escalate authority or raise its own cap
    assert_eq!(
        f.w.exec(&[s(f.agent), wr(tr)], &ix_update_treasury_agent(f.auction_id, f.agent, u64::MAX))
            .unwrap_err(),
        Error::Unauthorized
    );

    // 2. Agent cannot call owner WithdrawTreasury
    let agent_ata = key(71);
    f.w.token_account(agent_ata, f.launch_mint, f.agent, 0);
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(agent_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_withdraw_treasury(f.auction_id, 10_000),
        )
        .unwrap_err(),
        Error::Unauthorized
    );

    // 3. Mint substitution (rogue mint) rejected
    let rogue_mint = key(88);
    let rogue_ata = key(89);
    f.w.mint(rogue_mint, 6);
    f.w.token_account(rogue_ata, rogue_mint, f.agent, 0);
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(rogue_ata), r(rogue_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 1_000),
        )
        .unwrap_err(),
        Error::InvalidMint
    );
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(rogue_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 1_000),
        )
        .unwrap_err(),
        Error::InvalidMint
    );

    // 4. Token-2022 program ID substitution rejected
    let t22 = token_2022_program_id();
    f.w.accounts.insert(t22, Stored { owner: key(1), lamports: 1, data: vec![] });
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(agent_ata), r(f.launch_mint), r(t22)],
            &ix_treasury_agent_spend(f.auction_id, 1_000),
        )
        .unwrap_err(),
        Error::InvalidTokenProgram
    );

    // 5. Self-transfer back into treasury_vault rejected
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(tv), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 1_000),
        )
        .unwrap_err(),
        Error::InvalidTokenAccount
    );
}

#[test]
fn edge_cases_zero_amount_invalid_epoch_and_token2022_mint_rejected() {
    let mut f = setup_forward_launch(200_000, 800_000);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);

    // Zero locked amount
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 0, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::InvalidAmount
    );

    // Zero / negative epoch duration
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 100_000, f.w.now + ONE_YEAR_SECS, f.agent, 0, 10_000),
        )
        .unwrap_err(),
        Error::InvalidEpochDuration
    );
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 100_000, f.w.now + ONE_YEAR_SECS, f.agent, -10, 10_000),
        )
        .unwrap_err(),
        Error::InvalidEpochDuration
    );

    // Zero epoch cap
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 100_000, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 0),
        )
        .unwrap_err(),
        Error::InvalidCaps
    );

    // Zero agent_spender pubkey
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 100_000, f.w.now + ONE_YEAR_SECS, ZERO_KEY, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::InvalidKey
    );

    // Mutate launch_mint owner to Token-2022 and verify CreateTreasuryVault rejects it
    let t22 = token_2022_program_id();
    f.w.accounts.get_mut(&f.launch_mint).unwrap().owner = t22;
    assert_eq!(
        f.w.exec(
            &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_create_treasury(f.auction_id, 100_000, f.w.now + ONE_YEAR_SECS, f.agent, DAY_SECS, 10_000),
        )
        .unwrap_err(),
        Error::InvalidTokenProgram
    );
}

#[test]
fn owner_can_rotate_agent_spender_without_mutating_cliff_and_zero_spend_rejected() {
    let mut f = setup_forward_launch(250_000, 750_000);
    let (cfg, _) = config_pda(&f.w.program_id);
    let (au, _) = auction_pda(&f.w.program_id, f.auction_id);
    let (tr, _) = treasury_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let (tv, _) = treasury_vault_pda(&f.w.program_id, f.auction_id, &f.launch_mint);
    let cliff_ts = f.w.now + ONE_YEAR_SECS;

    f.w.exec(
        &[sw(f.seller), r(cfg), r(au), wr(tr), wr(tv), wr(f.seller_launch_ata), r(f.launch_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
        &ix_create_treasury(f.auction_id, 750_000, cliff_ts, f.agent, DAY_SECS, 25_000),
    )
    .expect("create treasury");

    let new_agent = key(21);
    f.w.wallet(new_agent);
    f.w.exec(&[s(f.seller), wr(tr)], &ix_update_treasury_agent(f.auction_id, new_agent, 40_000))
        .expect("rotate agent");

    let decoded = TreasuryVault::decode(&f.w.data(&tr)).expect("decode treasury");
    assert_eq!(decoded.agent_spender, new_agent);
    assert_eq!(decoded.epoch_spend_cap, 40_000);
    assert_eq!(decoded.cliff_ts, cliff_ts, "cliff_ts must remain immutable");

    let dest = key(72);
    f.w.token_account(dest, f.launch_mint, key(31), 0);
    f.w.now = cliff_ts;

    // Old agent is immediately revoked
    assert_eq!(
        f.w.exec(
            &[s(f.agent), wr(tr), wr(tv), wr(dest), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 1_000),
        )
        .unwrap_err(),
        Error::Unauthorized
    );

    // Zero spend amount rejected
    assert_eq!(
        f.w.exec(
            &[s(new_agent), wr(tr), wr(tv), wr(dest), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
            &ix_treasury_agent_spend(f.auction_id, 0),
        )
        .unwrap_err(),
        Error::InvalidAmount
    );

    // New agent succeeds within updated cap
    f.w.exec(
        &[s(new_agent), wr(tr), wr(tv), wr(dest), r(f.launch_mint), r(TOKEN_PROGRAM_ID)],
        &ix_treasury_agent_spend(f.auction_id, 40_000),
    )
    .expect("new agent spend");
    assert_eq!(f.w.balance(&dest), 40_000);
}

fn ix_create_fair_launch_atomic(
    sale_supply: u64,
    max_budget: u64,
    commit_dl: i64,
    reveal_dl: i64,
    locked_amount: u64,
    cliff_ts: i64,
    agent_spender: Key,
    epoch_duration_secs: i64,
    epoch_spend_cap: u64,
) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(21);
    w.u64(sale_supply);
    w.u64(max_budget);
    w.i64(commit_dl);
    w.i64(reveal_dl);
    w.u64(locked_amount);
    w.i64(cliff_ts);
    w.key(&agent_spender);
    w.i64(epoch_duration_secs);
    w.u64(epoch_spend_cap);
    w.b
}

struct AtomicSetup {
    w: World,
    seller: Key,
    agent: Key,
    launch_mint: Key,
    seller_launch_ata: Key,
    usdc: Key,
    cfg: Key,
}

fn setup_atomic_world(
    mint_supply: u64,
    seller_balance: u64,
    mint_authority: Option<Key>,
    freeze_authority: Option<Key>,
) -> AtomicSetup {
    let mut w = World::new();
    w.programs();
    let usdc = circle_devnet_usdc_mint();
    w.mint(usdc, 6);
    let seller = key(10);
    let agent = key(20);
    let launch_mint = key(30);
    let seller_launch_ata = key(31);
    w.wallet(seller);
    w.wallet(agent);
    w.mint_with_authorities(launch_mint, 6, mint_supply, mint_authority, freeze_authority);
    w.token_account(seller_launch_ata, launch_mint, seller, seller_balance);

    let (cfg, _) = config_pda(&w.program_id);
    w.exec(
        &[sw(seller), wr(cfg), r(usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
        &ix_init(seller),
    )
    .expect("init config");

    AtomicSetup { w, seller, agent, launch_mint, seller_launch_ata, usdc, cfg }
}

fn atomic_metas(s: &AtomicSetup, auction_id: u64, token_program: Key) -> Vec<Meta> {
    let (au, _) = auction_pda(&s.w.program_id, auction_id);
    let (v, _) = vault_pda(&s.w.program_id, auction_id);
    let (lv, _) = launch_vault_pda(&s.w.program_id, auction_id);
    let (tv, _) = treasury_pda(&s.w.program_id, auction_id, &s.launch_mint);
    let (tv_vault, _) = treasury_vault_pda(&s.w.program_id, auction_id, &s.launch_mint);
    vec![
        sw(s.seller),
        wr(s.cfg),
        wr(au),
        wr(v),
        wr(lv),
        wr(tv),
        wr(tv_vault),
        wr(s.seller_launch_ata),
        r(s.launch_mint),
        r(s.usdc),
        r(token_program),
        r(SYSTEM_PROGRAM_ID),
    ]
}

#[test]
fn atomic_fair_launch_locks_100_percent_non_auction_supply_and_enforces_cliff_and_no_self_bid() {
    let mint_supply = 1_000_000;
    let sale_supply = 300_000; // 30% >= 20%
    let locked_amount = 700_000; // 70% => 100% of non-auction supply
    let mut s = setup_atomic_world(mint_supply, mint_supply, None, None);
    let commit_dl = s.w.now + 3_600;
    let reveal_dl = s.w.now + 7_200;
    let cliff_ts = s.w.now + ONE_YEAR_SECS;

    let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
    s.w.exec(
        &metas,
        &ix_create_fair_launch_atomic(
            sale_supply,
            1_000_000_000,
            commit_dl,
            reveal_dl,
            locked_amount,
            cliff_ts,
            s.agent,
            DAY_SECS,
            10_000,
        ),
    )
    .expect("atomic create succeeds");

    // Creator wallet ends with 0 unlocked launch tokens.
    assert_eq!(s.w.balance(&s.seller_launch_ata), 0);

    let (au, _) = auction_pda(&s.w.program_id, 1);
    let (lv, _) = launch_vault_pda(&s.w.program_id, 1);
    let (tv, _) = treasury_pda(&s.w.program_id, 1, &s.launch_mint);
    let (tv_vault, _) = treasury_vault_pda(&s.w.program_id, 1, &s.launch_mint);
    assert_eq!(s.w.balance(&lv), sale_supply);
    assert_eq!(s.w.balance(&tv_vault), locked_amount);

    let decoded_au = Auction::decode(&s.w.data(&au)).expect("decode auction");
    assert_eq!(decoded_au.id, 1);
    assert_eq!(decoded_au.kind, Kind::ForwardLaunch);
    assert_eq!(decoded_au.sale_supply, sale_supply);
    assert_eq!(decoded_au.creator, s.seller);

    let decoded_tv = TreasuryVault::decode(&s.w.data(&tv)).expect("decode treasury");
    assert_eq!(decoded_tv.auction_id, 1);
    assert_eq!(decoded_tv.locked_amount, locked_amount);
    assert_eq!(decoded_tv.cliff_ts, cliff_ts);
    assert_eq!(decoded_tv.agent_spender, s.agent);
    assert_eq!(decoded_tv.owner_authority, s.seller);

    // Pre-cliff agent spend is rejected with CliffNotReached.
    let agent_dest = key(60);
    s.w.token_account(agent_dest, s.launch_mint, s.agent, 0);
    let err = s.w.exec(
        &[sw(s.agent), wr(tv), wr(tv_vault), wr(agent_dest), r(s.launch_mint), r(TOKEN_PROGRAM_ID)],
        &ix_treasury_agent_spend(1, 5_000),
    ).unwrap_err();
    assert_eq!(err, Error::CliffNotReached);

    // Creator self-bidding on the atomically created auction is forbidden.
    let seller_usdc = key(61);
    s.w.token_account(seller_usdc, s.usdc, s.seller, 1_000_000_000);
    let (v, _) = vault_pda(&s.w.program_id, 1);
    let (bid, _) = bid_pda(&s.w.program_id, 1, &s.seller);
    let commitment = bid_commitment(
        CHAIN_ID_SOLANA,
        &s.w.program_id,
        1,
        &s.seller,
        500_000_000,
        &fr_from_u64(42),
    ).expect("commitment");
    let err = s.w.exec(
        &[
            sw(s.seller), r(s.cfg), wr(au), wr(bid), wr(v),
            wr(seller_usdc), r(s.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID),
        ],
        &ix_commit(1, commitment),
    ).unwrap_err();
    assert_eq!(err, Error::CreatorSelfBidForbidden);

    // Post-cliff fixed-epoch agent spend works.
    s.w.now = cliff_ts;
    s.w.exec(
        &[sw(s.agent), wr(tv), wr(tv_vault), wr(agent_dest), r(s.launch_mint), r(TOKEN_PROGRAM_ID)],
        &ix_treasury_agent_spend(1, 10_000),
    )
    .expect("post-cliff spend succeeds");
    assert_eq!(s.w.balance(&agent_dest), 10_000);
    assert_eq!(s.w.balance(&tv_vault), locked_amount - 10_000);
}

#[test]
fn exploit_atomic_partial_lock_over_lock_and_zero_lock_rejected() {
    let mint_supply = 1_000_000;
    let mut s = setup_atomic_world(mint_supply, mint_supply, None, None);
    let commit_dl = s.w.now + 3_600;
    let reveal_dl = s.w.now + 7_200;
    let cliff_ts = s.w.now + ONE_YEAR_SECS;
    let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);

    // 1. Partial lock (30% auction + 50% treasury = 80% < 100%, leaving 20% unlocked in creator wallet)
    let err = s.w.exec(
        &metas,
        &ix_create_fair_launch_atomic(300_000, 1_000_000_000, commit_dl, reveal_dl, 500_000, cliff_ts, s.agent, DAY_SECS, 10_000),
    ).unwrap_err();
    assert_eq!(err, Error::FullSupplyNotLocked);
    assert_eq!(s.w.balance(&s.seller_launch_ata), mint_supply); // atomic rollback

    // 2. Over-allocation (30% auction + 80% treasury = 110% > 100%)
    let err = s.w.exec(
        &metas,
        &ix_create_fair_launch_atomic(300_000, 1_000_000_000, commit_dl, reveal_dl, 800_000, cliff_ts, s.agent, DAY_SECS, 10_000),
    ).unwrap_err();
    assert_eq!(err, Error::FullSupplyNotLocked);

    // 3. 100% auction / 0 locked rejected (atomic instruction always requires non-empty TreasuryVault)
    let err = s.w.exec(
        &metas,
        &ix_create_fair_launch_atomic(1_000_000, 1_000_000_000, commit_dl, reveal_dl, 0, cliff_ts, s.agent, DAY_SECS, 10_000),
    ).unwrap_err();
    assert_eq!(err, Error::InvalidAmount);

    // 4. < 20% Day-1 auction supply (19.99% auction + 80.01% locked) rejected with FairLaunchShareTooLow
    let err = s.w.exec(
        &metas,
        &ix_create_fair_launch_atomic(199_999, 1_000_000_000, commit_dl, reveal_dl, 800_001, cliff_ts, s.agent, DAY_SECS, 10_000),
    ).unwrap_err();
    assert_eq!(err, Error::FairLaunchShareTooLow);
}

#[test]
fn exploit_atomic_active_authorities_token2022_short_cliff_and_insufficient_balance_rejected() {
    let mint_supply = 1_000_000;

    // 1. Active mint authority rejected (Custom(51))
    {
        let mut s = setup_atomic_world(mint_supply, mint_supply, Some(key(10)), None);
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::MintAuthorityNotRevoked);
    }

    // 2. Active freeze authority rejected (Custom(53))
    {
        let mut s = setup_atomic_world(mint_supply, mint_supply, None, Some(key(10)));
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::FreezeAuthorityNotRevoked);
    }

    // 3. Token-2022 mint rejected (Custom(7))
    {
        let mut s = setup_atomic_world(mint_supply, mint_supply, None, None);
        let t22 = token_2022_program_id();
        s.w.accounts.get_mut(&s.launch_mint).unwrap().owner = t22;
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::InvalidTokenProgram);
    }

    // 4. Short cliff (< 365 days) rejected (Custom(52))
    {
        let mut s = setup_atomic_world(mint_supply, mint_supply, None, None);
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS - 1, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::CliffTooShort);
    }

    // 5. Creator missing even 1 base unit of mint_supply rejected (Custom(44))
    {
        let mut s = setup_atomic_world(mint_supply, mint_supply - 1, None, None);
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::InsufficientFunds);
    }

    // 6. Zero agent_spender, invalid epoch duration, zero epoch cap, and paused protocol rejected
    {
        let mut s = setup_atomic_world(mint_supply, mint_supply, None, None);
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, ZERO_KEY, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::InvalidKey);

        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, s.agent, 0, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::InvalidEpochDuration);

        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, s.agent, DAY_SECS, 0),
        ).unwrap_err();
        assert_eq!(err, Error::InvalidCaps);

        // Pause protocol and verify Custom(9) Paused
        s.w.exec(&[common::s(s.seller), wr(s.cfg)], &ix_set_pause(true)).expect("pause");
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, s.w.now + 3600, s.w.now + 7200, 700_000, s.w.now + ONE_YEAR_SECS, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::Paused);
    }
}

#[test]
fn exploit_atomic_pda_spoof_usdc_mint_trailing_bytes_fee_on_transfer_and_overflow_rejected() {
    let mint_supply = 1_000_000;
    let mut s = setup_atomic_world(mint_supply, mint_supply, None, None);
    let commit_dl = s.w.now + 3_600;
    let reveal_dl = s.w.now + 7_200;
    let cliff_ts = s.w.now + ONE_YEAR_SECS;

    // 1. Launch mint == USDC mint rejected (Custom(6))
    {
        let mut metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        metas[8] = r(s.usdc);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, commit_dl, reveal_dl, 700_000, cliff_ts, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::InvalidMint);
    }

    // 2. Spoofed treasury PDA rejected (Custom(4))
    {
        let mut metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        metas[5] = wr(key(99));
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, commit_dl, reveal_dl, 700_000, cliff_ts, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::InvalidPda);
    }

    // 3. Non-writable seller_launch_ata rejected (Custom(3))
    {
        let mut metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        metas[7] = r(s.seller_launch_ata);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, commit_dl, reveal_dl, 700_000, cliff_ts, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::NotWritable);
    }

    // 4. Trailing garbage bytes rejected (Custom(1))
    {
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let mut ix = ix_create_fair_launch_atomic(300_000, 1_000_000_000, commit_dl, reveal_dl, 700_000, cliff_ts, s.agent, DAY_SECS, 10_000);
        ix.push(0xff);
        let err = s.w.exec(&metas, &ix).unwrap_err();
        assert_eq!(err, Error::InvalidInstruction);
    }

    // 5. u64::MAX overflow in sale_supply + locked_amount rejected (Custom(28))
    {
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(u64::MAX, 1_000_000_000, commit_dl, reveal_dl, 1, cliff_ts, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::Overflow);
    }

    // 6. Fee-on-transfer / balance-delta mismatch rolls back atomically (Custom(39))
    {
        s.w.fee_bps = 100;
        let metas = atomic_metas(&s, 1, TOKEN_PROGRAM_ID);
        let err = s.w.exec(
            &metas,
            &ix_create_fair_launch_atomic(300_000, 1_000_000_000, commit_dl, reveal_dl, 700_000, cliff_ts, s.agent, DAY_SECS, 10_000),
        ).unwrap_err();
        assert_eq!(err, Error::BalanceDeltaMismatch);
        assert_eq!(s.w.balance(&s.seller_launch_ata), mint_supply);
    }
}
