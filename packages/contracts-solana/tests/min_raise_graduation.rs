//! Adversarial & regression tests for PR #15:
//! - On-chain minimum USDC raise graduation threshold (`min_raise_quote_amount`)
//! - 100% permissionless bidder USDC refunds & blocked creator USDC settlement on below-floor raises
//! - Pro-rata rounding edge cases (true collected `raised` vs raw `total_demand`)
//! - Exact-boundary, above-floor, and zero-bid / zero-reveal wind-down behavior
//! - 100% V1 backward-compatibility (2235-byte live Devnet Auctions #3 & #4 decode + re-encode)

mod common;

use common::*;
use ciphdocks_solana::{
    codec::*,
    error::Error,
    pda::*,
    processor::{Outcome, MIN_TREASURY_CLIFF_SECS, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID},
};

const SELLER: Key = [11; 32];
const SELLER_LAUNCH: Key = [12; 32];
const SELLER_USDC: Key = [13; 32];
const AGENT: Key = [14; 32];
const BIDDER_A: Key = [21; 32];
const BIDDER_A_USDC: Key = [22; 32];
const BIDDER_A_LAUNCH: Key = [23; 32];
const BIDDER_B: Key = [31; 32];
const BIDDER_B_USDC: Key = [32; 32];
const BIDDER_B_LAUNCH: Key = [33; 32];
const BIDDER_C: Key = [41; 32];
const BIDDER_C_USDC: Key = [42; 32];
const BIDDER_C_LAUNCH: Key = [43; 32];

fn setup_fair_launch_env(total_supply: u64) -> Env {
    let mut e = Env::setup();
    e.w.mint_with_supply(e.launch, 6, total_supply, None);
    e.w.wallet(SELLER);
    e.w.token_account(SELLER_LAUNCH, e.launch, SELLER, total_supply);
    e.w.token_account(SELLER_USDC, e.usdc, SELLER, 0);
    e.w.wallet(AGENT);
    for (b, bu, bl) in [
        (BIDDER_A, BIDDER_A_USDC, BIDDER_A_LAUNCH),
        (BIDDER_B, BIDDER_B_USDC, BIDDER_B_LAUNCH),
        (BIDDER_C, BIDDER_C_USDC, BIDDER_C_LAUNCH),
    ] {
        e.user_usdc(b, bu, 10_000_000);
        e.w.token_account(bl, e.launch, b, 0);
    }
    e
}

fn create_forward_with_min_raise(
    e: &mut Env,
    sale_supply: u64,
    max_budget: u64,
    cd: i64,
    rd: i64,
    min_raise: u64,
) -> Result<u64, Error> {
    let id = e.next_id();
    let mut d = vec![2u8];
    d.extend_from_slice(&sale_supply.to_le_bytes());
    d.extend_from_slice(&max_budget.to_le_bytes());
    d.extend_from_slice(&cd.to_le_bytes());
    d.extend_from_slice(&rd.to_le_bytes());
    d.extend_from_slice(&min_raise.to_le_bytes());
    let m = [
        sw(SELLER),
        wr(e.config),
        wr(e.auction(id)),
        wr(e.vault(id)),
        wr(e.launch_vault(id)),
        wr(SELLER_LAUNCH),
        r(e.launch),
        r(e.usdc),
        r(TOKEN_PROGRAM_ID),
        r(SYSTEM_PROGRAM_ID),
    ];
    e.w.exec(&m, &d)?;
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
fn create_atomic_with_min_raise(
    e: &mut Env,
    sale_supply: u64,
    max_budget: u64,
    cd: i64,
    rd: i64,
    locked_amount: u64,
    cliff_ts: i64,
    min_raise: u64,
) -> Result<u64, Error> {
    let id = e.next_id();
    let (treasury, _) = treasury_pda(&e.w.program_id, id, &e.launch);
    let (treasury_vault, _) = treasury_vault_pda(&e.w.program_id, id, &e.launch);
    let mut d = vec![21u8];
    d.extend_from_slice(&sale_supply.to_le_bytes());
    d.extend_from_slice(&max_budget.to_le_bytes());
    d.extend_from_slice(&cd.to_le_bytes());
    d.extend_from_slice(&rd.to_le_bytes());
    d.extend_from_slice(&locked_amount.to_le_bytes());
    d.extend_from_slice(&cliff_ts.to_le_bytes());
    d.extend_from_slice(&AGENT);
    d.extend_from_slice(&86_400i64.to_le_bytes());
    d.extend_from_slice(&10_000u64.to_le_bytes());
    d.extend_from_slice(&min_raise.to_le_bytes());
    let m = [
        sw(SELLER),
        wr(e.config),
        wr(e.auction(id)),
        wr(e.vault(id)),
        wr(e.launch_vault(id)),
        wr(treasury),
        wr(treasury_vault),
        wr(SELLER_LAUNCH),
        r(e.launch),
        r(e.usdc),
        r(TOKEN_PROGRAM_ID),
        r(SYSTEM_PROGRAM_ID),
    ];
    e.w.exec(&m, &d)?;
    Ok(id)
}

#[test]
fn below_floor_atomic_launch_fails_graduation_blocks_creator_usdc_and_refunds_all_bidders_100_percent() {
    let mut e = setup_fair_launch_env(1_000_000);
    let cd = e.w.now + 100;
    let rd = e.w.now + 200;
    let cliff = e.w.now + MIN_TREASURY_CLIFF_SECS + 120;
    // Floor: 500_000 USDC base units ($0.50); per-wallet cap: 300_000 ($0.30)
    let id = create_atomic_with_min_raise(&mut e, 300_000, 300_000, cd, rd, 700_000, cliff, 500_000).unwrap();

    // Seller ends with 0 unlocked tokens; 700_000 locked in TreasuryVault PDA.
    assert_eq!(e.w.balance(&SELLER_LAUNCH), 0);
    let (treasury_vault, _) = treasury_vault_pda(&e.w.program_id, id, &e.launch);
    assert_eq!(e.w.balance(&treasury_vault), 700_000);

    // Three bidders commit (each escrows 300_000 USDC => 900_000 USDC in vault):
    // A reveals 200_000, B reveals 250_000 (total 450_000 < 500_000 floor), C never reveals.
    e.commit(id, BIDDER_A, BIDDER_A_USDC, 200_000, 1).unwrap();
    e.commit(id, BIDDER_B, BIDDER_B_USDC, 250_000, 2).unwrap();
    e.commit(id, BIDDER_C, BIDDER_C_USDC, 150_000, 3).unwrap();
    assert_eq!(e.w.balance(&e.vault(id)), 900_000);

    e.w.now = cd;
    e.reveal(id, BIDDER_A, 200_000, salt(1)).unwrap();
    e.reveal(id, BIDDER_B, 250_000, salt(2)).unwrap();

    // Pause protocol before clearing/refunding to prove wind-down refunds are 100% permissionless.
    e.pause(e.pause_auth, true).unwrap();

    e.w.now = rd;
    e.clear(id).unwrap();

    let au = e.auction_state(id);
    assert_eq!(au.status, Status::Cancelled);
    assert!(au.clearing_done);
    assert_eq!(au.min_raise_quote_amount, 500_000);
    assert_eq!(au.raised, 0);
    assert_eq!(au.sold, 0);
    assert_eq!(au.clearing_price, 0);

    // Verify all bid accounts have zeroed allocation/payment.
    for bidder in [BIDDER_A, BIDDER_B, BIDDER_C] {
        let bid = Bid::decode(&e.w.data(&e.bid(id, &bidder))).unwrap();
        assert_eq!(bid.allocation, 0);
        assert_eq!(bid.payment, 0);
    }

    // Creator settles: receives 0 USDC credit (cannot steal any USDC!) and reclaims sale_supply launch tokens.
    e.settle_creator(id, SELLER).unwrap();
    assert_eq!(e.credit_amount(id, &SELLER, &e.usdc), 0);
    assert_eq!(e.credit_amount(id, &SELLER, &e.launch), 300_000);
    // Creator attempting to claim USDC is strictly rejected on-chain.
    assert!(e.claim(id, SELLER, e.usdc, SELLER_USDC).is_err());
    assert_eq!(e.w.balance(&SELLER_USDC), 0);
    // Creator reclaims unsold auction tokens; 365-day TreasuryVault remains untouched with 700_000 locked.
    e.claim(id, SELLER, e.launch, SELLER_LAUNCH).unwrap();
    assert_eq!(e.w.balance(&SELLER_LAUNCH), 300_000);
    assert_eq!(e.w.balance(&treasury_vault), 700_000);

    // Every bidder (revealed A & B, unrevealed C) permissionlessly recovers 100% of escrowed USDC.
    for (bidder, usdc_ata, launch_ata) in [
        (BIDDER_A, BIDDER_A_USDC, BIDDER_A_LAUNCH),
        (BIDDER_B, BIDDER_B_USDC, BIDDER_B_LAUNCH),
        (BIDDER_C, BIDDER_C_USDC, BIDDER_C_LAUNCH),
    ] {
        e.settle_bid(id, bidder).unwrap();
        // Double-settle rejected.
        assert_eq!(e.settle_bid(id, bidder).unwrap_err(), Error::NotSettled);
        assert_eq!(e.credit_amount(id, &bidder, &e.usdc), 300_000);
        assert_eq!(e.credit_amount(id, &bidder, &e.launch), 0);

        e.claim(id, bidder, e.usdc, usdc_ata).unwrap();
        // Double-claim rejected.
        assert_eq!(e.claim(id, bidder, e.usdc, usdc_ata).unwrap_err(), Error::NothingToClaim);
        // Launch claim rejected (no tokens allocated).
        assert!(e.claim(id, bidder, e.launch, launch_ata).is_err());
        assert_eq!(e.w.balance(&usdc_ata), 10_000_000);
        assert_eq!(e.w.balance(&launch_ata), 0);
    }

    // Quote vault drains cleanly to exact 0 (zero stuck dust).
    assert_eq!(e.w.balance(&e.vault(id)), 0);
    assert_eq!(e.w.balance(&e.launch_vault(id)), 0);
}

#[test]
fn exact_boundary_raise_graduates_normally() {
    let mut e = setup_fair_launch_env(1_000_000);
    let cd = e.w.now + 100;
    let rd = e.w.now + 200;
    let id = create_forward_with_min_raise(&mut e, 200_000, 300_000, cd, rd, 400_000).unwrap();

    e.commit(id, BIDDER_A, BIDDER_A_USDC, 200_000, 11).unwrap();
    e.commit(id, BIDDER_B, BIDDER_B_USDC, 200_000, 22).unwrap();

    e.w.now = cd;
    e.reveal(id, BIDDER_A, 200_000, salt(11)).unwrap();
    e.reveal(id, BIDDER_B, 200_000, salt(22)).unwrap();

    e.w.now = rd;
    e.clear(id).unwrap();

    let au = e.auction_state(id);
    assert_eq!(au.status, Status::Cleared);
    assert!(au.clearing_done);
    assert_eq!(au.raised, 400_000);
    assert_eq!(au.sold, 200_000);

    e.settle_creator(id, SELLER).unwrap();
    e.claim(id, SELLER, e.usdc, SELLER_USDC).unwrap();
    assert_eq!(e.w.balance(&SELLER_USDC), 400_000);

    for (bidder, usdc_ata, launch_ata) in [
        (BIDDER_A, BIDDER_A_USDC, BIDDER_A_LAUNCH),
        (BIDDER_B, BIDDER_B_USDC, BIDDER_B_LAUNCH),
    ] {
        e.settle_bid(id, bidder).unwrap();
        e.claim(id, bidder, e.usdc, usdc_ata).unwrap();
        e.claim(id, bidder, e.launch, launch_ata).unwrap();
        assert_eq!(e.w.balance(&usdc_ata), 9_800_000);
        assert_eq!(e.w.balance(&launch_ata), 100_000);
    }
    assert_eq!(e.w.balance(&e.vault(id)), 0);
}

#[test]
fn above_floor_raise_graduates_normally() {
    let mut e = setup_fair_launch_env(1_000_000);
    let cd = e.w.now + 100;
    let rd = e.w.now + 200;
    let cliff = e.w.now + MIN_TREASURY_CLIFF_SECS + 120;
    let id = create_atomic_with_min_raise(&mut e, 250_000, 500_000, cd, rd, 750_000, cliff, 300_000).unwrap();

    e.commit(id, BIDDER_A, BIDDER_A_USDC, 250_000, 1).unwrap();
    e.commit(id, BIDDER_B, BIDDER_B_USDC, 250_000, 2).unwrap();

    e.w.now = cd;
    e.reveal(id, BIDDER_A, 250_000, salt(1)).unwrap();
    e.reveal(id, BIDDER_B, 250_000, salt(2)).unwrap();

    e.w.now = rd;
    e.clear(id).unwrap();

    let au = e.auction_state(id);
    assert_eq!(au.status, Status::Cleared);
    assert_eq!(au.raised, 500_000);
    assert_eq!(au.sold, 250_000);
}

#[test]
fn pro_rata_rounding_edge_case_uses_true_collected_usdc_not_raw_demand() {
    // Adversarial edge case:
    // Mint supply = 5, sale_supply = 2 (40% >= 20%).
    // 3 bidders each reveal 100 USDC => raw total_demand = 300 >= min_raise (200),
    // BUT floor(2 * 100 / 300) = 0 tokens per bidder => actual collected USDC raised = 0 < 200!
    // Program MUST compare TRUE collected `raised` (0) against min_raise (200) and fail graduation.
    let mut e = setup_fair_launch_env(5);
    let cd = e.w.now + 100;
    let rd = e.w.now + 200;
    let id = create_forward_with_min_raise(&mut e, 2, 100, cd, rd, 200).unwrap();

    e.commit(id, BIDDER_A, BIDDER_A_USDC, 100, 1).unwrap();
    e.commit(id, BIDDER_B, BIDDER_B_USDC, 100, 2).unwrap();
    e.commit(id, BIDDER_C, BIDDER_C_USDC, 100, 3).unwrap();

    e.w.now = cd;
    e.reveal(id, BIDDER_A, 100, salt(1)).unwrap();
    e.reveal(id, BIDDER_B, 100, salt(2)).unwrap();
    e.reveal(id, BIDDER_C, 100, salt(3)).unwrap();

    e.w.now = rd;
    e.clear(id).unwrap();

    let au = e.auction_state(id);
    assert_eq!(au.status, Status::Cancelled);
    assert_eq!(au.raised, 0);
    assert_eq!(au.sold, 0);

    // Creator gets 0 USDC; all 3 bidders recover 100% of escrowed USDC.
    e.settle_creator(id, SELLER).unwrap();
    assert_eq!(e.credit_amount(id, &SELLER, &e.usdc), 0);
    for (bidder, usdc_ata) in [
        (BIDDER_A, BIDDER_A_USDC),
        (BIDDER_B, BIDDER_B_USDC),
        (BIDDER_C, BIDDER_C_USDC),
    ] {
        e.settle_bid(id, bidder).unwrap();
        e.claim(id, bidder, e.usdc, usdc_ata).unwrap();
        assert_eq!(e.w.balance(&usdc_ata), 10_000_000);
    }
    assert_eq!(e.w.balance(&e.vault(id)), 0);
}

#[test]
fn zero_bid_and_zero_reveal_auctions_with_min_raise_fail_graduation_cleanly() {
    // Case A: zero bidders at all
    let mut e1 = setup_fair_launch_env(1_000_000);
    let cd = e1.w.now + 100;
    let rd = e1.w.now + 200;
    let id1 = create_forward_with_min_raise(&mut e1, 200_000, 100_000, cd, rd, 1).unwrap();
    e1.w.now = rd;
    e1.clear(id1).unwrap();
    let au1 = e1.auction_state(id1);
    assert_eq!(au1.status, Status::Cancelled);
    assert!(au1.clearing_done);
    e1.settle_creator(id1, SELLER).unwrap();
    assert_eq!(e1.credit_amount(id1, &SELLER, &e1.usdc), 0);
    e1.claim(id1, SELLER, e1.launch, SELLER_LAUNCH).unwrap();
    assert_eq!(e1.w.balance(&SELLER_LAUNCH), 1_000_000);

    // Case B: committed bidder who never reveals
    let mut e2 = setup_fair_launch_env(1_000_000);
    let cd2 = e2.w.now + 100;
    let rd2 = e2.w.now + 200;
    let id2 = create_forward_with_min_raise(&mut e2, 200_000, 100_000, cd2, rd2, 50_000).unwrap();
    e2.commit(id2, BIDDER_A, BIDDER_A_USDC, 80_000, 99).unwrap();
    e2.w.now = rd2;
    e2.clear(id2).unwrap();
    assert_eq!(e2.auction_state(id2).status, Status::Cancelled);
    e2.settle_bid(id2, BIDDER_A).unwrap();
    e2.claim(id2, BIDDER_A, e2.usdc, BIDDER_A_USDC).unwrap();
    assert_eq!(e2.w.balance(&BIDDER_A_USDC), 10_000_000);
    assert_eq!(e2.w.balance(&e2.vault(id2)), 0);
}

#[test]
fn v1_auction_account_decodes_and_reencodes_at_exact_2235_bytes_through_full_lifecycle() {
    let mut e = setup_fair_launch_env(1_000_000);
    let cd = e.w.now + 100;
    let rd = e.w.now + 200;
    let id = e.create_forward(SELLER, SELLER_LAUNCH, 200_000, 100_000, cd, rd).unwrap();

    // Simulate a legacy on-chain V1 account (exact 2235 bytes, like live Devnet Auctions #3 & #4).
    let auction_key = e.auction(id);
    {
        let stored = e.w.accounts.get_mut(&auction_key).unwrap();
        assert_eq!(stored.data.len(), AUCTION_LEN_V2);
        stored.data.truncate(AUCTION_LEN);
        assert_eq!(stored.data.len(), AUCTION_LEN);
    }

    let decoded = Auction::decode(&e.w.data(&auction_key)).unwrap();
    assert!(!decoded.layout_v2);
    assert_eq!(decoded.min_raise_quote_amount, 0);
    assert_eq!(decoded.encode().len(), AUCTION_LEN);

    // Mutate V1 account across commit, reveal, clear, settle_creator and assert exact 2235-byte preservation.
    e.commit(id, BIDDER_A, BIDDER_A_USDC, 80_000, 7).unwrap();
    assert_eq!(e.w.data(&auction_key).len(), AUCTION_LEN);

    e.w.now = cd;
    e.reveal(id, BIDDER_A, 80_000, salt(7)).unwrap();
    e.w.now = rd;
    e.clear(id).unwrap();
    assert_eq!(e.w.data(&auction_key).len(), AUCTION_LEN);
    assert_eq!(e.auction_state(id).status, Status::Cleared);
    assert_eq!(e.auction_state(id).raised, 80_000);

    e.settle_creator(id, SELLER).unwrap();
    assert_eq!(e.w.data(&auction_key).len(), AUCTION_LEN);
    e.claim(id, SELLER, e.usdc, SELLER_USDC).unwrap();
    assert_eq!(e.w.balance(&SELLER_USDC), 80_000);
}

#[test]
fn instruction_codec_accepts_legacy_and_v2_min_raise_and_rejects_malformed_lengths() {
    // Tag 2 legacy 33-byte payload
    let mut legacy_fwd = vec![2u8];
    legacy_fwd.extend_from_slice(&1000u64.to_le_bytes());
    legacy_fwd.extend_from_slice(&500u64.to_le_bytes());
    legacy_fwd.extend_from_slice(&100i64.to_le_bytes());
    legacy_fwd.extend_from_slice(&200i64.to_le_bytes());
    assert_eq!(legacy_fwd.len(), 33);
    match Instruction::decode(&legacy_fwd).unwrap() {
        Instruction::CreateForwardLaunch { min_raise_quote_amount, .. } => assert_eq!(min_raise_quote_amount, 0),
        _ => panic!("wrong variant"),
    }

    // Tag 2 V2 41-byte payload
    let mut v2_fwd = legacy_fwd.clone();
    v2_fwd.extend_from_slice(&123_456u64.to_le_bytes());
    assert_eq!(v2_fwd.len(), 41);
    match Instruction::decode(&v2_fwd).unwrap() {
        Instruction::CreateForwardLaunch { min_raise_quote_amount, .. } => assert_eq!(min_raise_quote_amount, 123_456),
        _ => panic!("wrong variant"),
    }

    // Malformed trailing lengths rejected
    let mut bad_fwd = legacy_fwd.clone();
    bad_fwd.extend_from_slice(&[1, 2, 3]);
    assert_eq!(Instruction::decode(&bad_fwd).unwrap_err(), Error::InvalidInstruction);

    // Tag 21 legacy 97-byte payload
    let mut legacy_atomic = vec![21u8];
    legacy_atomic.extend_from_slice(&200_000u64.to_le_bytes());
    legacy_atomic.extend_from_slice(&50_000u64.to_le_bytes());
    legacy_atomic.extend_from_slice(&100i64.to_le_bytes());
    legacy_atomic.extend_from_slice(&200i64.to_le_bytes());
    legacy_atomic.extend_from_slice(&800_000u64.to_le_bytes());
    legacy_atomic.extend_from_slice(&31_536_500i64.to_le_bytes());
    legacy_atomic.extend_from_slice(&AGENT);
    legacy_atomic.extend_from_slice(&86_400i64.to_le_bytes());
    legacy_atomic.extend_from_slice(&10_000u64.to_le_bytes());
    assert_eq!(legacy_atomic.len(), 97);
    match Instruction::decode(&legacy_atomic).unwrap() {
        Instruction::CreateFairLaunchAtomic { min_raise_quote_amount, .. } => assert_eq!(min_raise_quote_amount, 0),
        _ => panic!("wrong variant"),
    }

    // Tag 21 V2 105-byte payload
    let mut v2_atomic = legacy_atomic.clone();
    v2_atomic.extend_from_slice(&999_999u64.to_le_bytes());
    assert_eq!(v2_atomic.len(), 105);
    match Instruction::decode(&v2_atomic).unwrap() {
        Instruction::CreateFairLaunchAtomic { min_raise_quote_amount, .. } => assert_eq!(min_raise_quote_amount, 999_999),
        _ => panic!("wrong variant"),
    }

    // Malformed trailing lengths rejected
    let mut bad_atomic = v2_atomic.clone();
    bad_atomic.push(0);
    assert_eq!(Instruction::decode(&bad_atomic).unwrap_err(), Error::InvalidInstruction);
}

const CRANK: Key = [77; 32];
const CRANK_USDC: Key = [78; 32];
const CRANK_LAUNCH: Key = [79; 32];

fn settle_bid_as(e: &mut Env, id: u64, payer: Key, bidder: Key) -> Result<Outcome, Error> {
    let mut d = vec![8u8];
    d.extend_from_slice(&id.to_le_bytes());
    let m = [
        sw(payer),
        r(e.config),
        r(e.auction(id)),
        wr(e.bid(id, &bidder)),
        wr(e.credit(id, &bidder, &e.usdc)),
        wr(e.credit(id, &bidder, &e.launch)),
        r(SYSTEM_PROGRAM_ID),
    ];
    e.w.exec(&m, &d)
}

fn claim_as(e: &mut Env, id: u64, caller: Key, credit_owner: Key, mint: Key, dest: Key) -> Result<Outcome, Error> {
    let mut d = vec![9u8];
    d.extend_from_slice(&id.to_le_bytes());
    let credit = e.credit(id, &credit_owner, &mint);
    let m = [
        s(caller),
        r(e.config),
        r(e.auction(id)),
        wr(credit),
        wr(e.vault(id)),
        wr(e.launch_vault(id)),
        wr(dest),
        r(mint),
        r(TOKEN_PROGRAM_ID),
    ];
    e.w.exec(&m, &d)
}

#[test]
fn permissionless_crank_pushes_winning_tokens_and_excess_usdc_to_bidder_without_bidder_signature() {
    let mut e = setup_fair_launch_env(1_000_000);
    e.w.wallet(CRANK);
    e.w.token_account(CRANK_USDC, e.usdc, CRANK, 0);
    e.w.token_account(CRANK_LAUNCH, e.launch, CRANK, 0);

    let cd = e.w.now + 100;
    let rd = e.w.now + 200;
    let id = create_forward_with_min_raise(&mut e, 200_000, 300_000, cd, rd, 200_000).unwrap();

    e.commit(id, BIDDER_A, BIDDER_A_USDC, 200_000, 11).unwrap();
    e.w.now = cd;
    e.reveal(id, BIDDER_A, 200_000, salt(11)).unwrap();
    e.w.now = rd;
    e.clear(id).unwrap();
    assert_eq!(e.auction_state(id).status, Status::Cleared);

    let launch = e.launch;
    let usdc = e.usdc;
    // Third-party CRANK settles BIDDER_A's bid without BIDDER_A signing!
    settle_bid_as(&mut e, id, CRANK, BIDDER_A).unwrap();
    // Double-settle by crank or bidder rejected.
    assert_eq!(settle_bid_as(&mut e, id, CRANK, BIDDER_A).unwrap_err(), Error::NotSettled);
    assert_eq!(e.settle_bid(id, BIDDER_A).unwrap_err(), Error::NotSettled);

    // Attacker/CRANK attempting to redirect BIDDER_A's launch tokens OR USDC refund to CRANK's own ATA MUST FAIL!
    assert_eq!(
        claim_as(&mut e, id, CRANK, BIDDER_A, launch, CRANK_LAUNCH).unwrap_err(),
        Error::InvalidTokenAccount
    );
    assert_eq!(
        claim_as(&mut e, id, CRANK, BIDDER_A, usdc, CRANK_USDC).unwrap_err(),
        Error::InvalidTokenAccount
    );
    assert_eq!(e.w.balance(&CRANK_LAUNCH), 0);
    assert_eq!(e.w.balance(&CRANK_USDC), 0);

    // CRANK permissionlessly pushes BOTH winning launch tokens AND excess USDC refund straight to BIDDER_A's ATAs!
    claim_as(&mut e, id, CRANK, BIDDER_A, launch, BIDDER_A_LAUNCH).unwrap();
    claim_as(&mut e, id, CRANK, BIDDER_A, usdc, BIDDER_A_USDC).unwrap();

    // Double-claim rejected.
    assert_eq!(
        claim_as(&mut e, id, CRANK, BIDDER_A, launch, BIDDER_A_LAUNCH).unwrap_err(),
        Error::NothingToClaim
    );
    assert_eq!(
        claim_as(&mut e, id, CRANK, BIDDER_A, usdc, BIDDER_A_USDC).unwrap_err(),
        Error::NothingToClaim
    );

    assert_eq!(e.w.balance(&BIDDER_A_LAUNCH), 200_000);
    assert_eq!(e.w.balance(&BIDDER_A_USDC), 9_800_000); // 10_000_000 - 200_000 spent
    assert_eq!(e.w.balance(&CRANK_LAUNCH), 0);
    assert_eq!(e.w.balance(&CRANK_USDC), 0);
}

#[test]
fn permissionless_crank_pushes_100_percent_usdc_refunds_on_missed_floor_and_blocks_redirection() {
    let mut e = setup_fair_launch_env(1_000_000);
    e.w.wallet(CRANK);
    e.w.token_account(CRANK_USDC, e.usdc, CRANK, 0);

    let cd = e.w.now + 100;
    let rd = e.w.now + 200;
    // Floor 500_000 > revealed 150_000 => failed graduation
    let id = create_forward_with_min_raise(&mut e, 200_000, 300_000, cd, rd, 500_000).unwrap();

    e.commit(id, BIDDER_A, BIDDER_A_USDC, 150_000, 1).unwrap();
    e.commit(id, BIDDER_B, BIDDER_B_USDC, 100_000, 2).unwrap(); // unrevealed
    e.w.now = cd;
    e.reveal(id, BIDDER_A, 150_000, salt(1)).unwrap();
    e.w.now = rd;
    e.clear(id).unwrap();
    assert_eq!(e.auction_state(id).status, Status::Cancelled);

    // Pause protocol to verify permissionless push refunds work even while paused!
    e.pause(e.pause_auth, true).unwrap();

    let usdc = e.usdc;
    // Creator (or any third-party crank) settles & pushes 100% USDC refund to BIDDER_A without BIDDER_A's signature.
    settle_bid_as(&mut e, id, SELLER, BIDDER_A).unwrap();
    // Creator trying to redirect BIDDER_A's refund to SELLER_USDC is strictly rejected!
    assert_eq!(
        claim_as(&mut e, id, SELLER, BIDDER_A, usdc, SELLER_USDC).unwrap_err(),
        Error::InvalidTokenAccount
    );
    assert_eq!(e.w.balance(&SELLER_USDC), 0);

    // Pushing to BIDDER_A_USDC succeeds cleanly.
    claim_as(&mut e, id, SELLER, BIDDER_A, usdc, BIDDER_A_USDC).unwrap();
    assert_eq!(e.w.balance(&BIDDER_A_USDC), 10_000_000);

    // Self-service BIDDER_B-signed settle & claim continues to work identically.
    e.settle_bid(id, BIDDER_B).unwrap();
    e.claim(id, BIDDER_B, e.usdc, BIDDER_B_USDC).unwrap();
    assert_eq!(e.w.balance(&BIDDER_B_USDC), 10_000_000);

    // Quote vault drains cleanly to exact 0.
    assert_eq!(e.w.balance(&e.vault(id)), 0);
}
