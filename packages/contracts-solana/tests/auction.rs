mod common;
use common::*;
use ciphdocks_solana::codec::*;
use ciphdocks_solana::error::Error;
use ciphdocks_solana::pda::*;
use ciphdocks_solana::poseidon::{bid_commitment, fr_from_u64, BN254_MODULUS_BE};
use ciphdocks_solana::processor::*;

const CD: i64 = 1_000_100;
const RD: i64 = 1_000_200;

fn forward_with_bidders(n: u8) -> (Env, u64, Vec<(Key, Key)>) {
    let mut e = Env::setup();
    let seller = key(20);
    let seller_ata = key(21);
    e.w.wallet(seller);
    e.w.token_account(seller_ata, e.launch, seller, 1000);
    let id = e.create_forward(seller, seller_ata, 1000, 1_000_000, CD, RD).unwrap();
    let mut bidders = Vec::new();
    for i in 0..n {
        let b = key(30 + i * 2);
        let ata = key(31 + i * 2);
        e.user_usdc(b, ata, 5_000_000);
        bidders.push((b, ata));
    }
    (e, id, bidders)
}

#[test]
fn forward_launch_clears_and_pull_claims_conserve_funds() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, a_ata) = b[0];
    e.commit(id, a, a_ata, 400_000, 77).unwrap();
    e.w.now = CD + 50;
    e.reveal(id, a, 400_000, salt(77)).unwrap();
    e.w.now = RD;
    e.clear(id).unwrap();
    e.settle_bid(id, a).unwrap();
    e.settle_creator(id, key(20)).unwrap();
    let a_launch = key(32);
    e.w.token_account(a_launch, e.launch, a, 0);
    e.claim(id, a, e.launch, a_launch).unwrap();
    e.claim(id, a, e.usdc, a_ata).unwrap();
    let s_usdc = key(22);
    e.w.token_account(s_usdc, e.usdc, key(20), 0);
    e.claim(id, key(20), e.usdc, s_usdc).unwrap();
    assert_eq!(e.claim(id, key(20), e.launch, key(21)), Err(Error::WrongOwner));
    assert_eq!(e.w.balance(&a_launch), 1_000);
    assert_eq!(e.w.balance(&a_ata), 4_600_000);
    assert_eq!(e.w.balance(&s_usdc), 400_000);
    assert_eq!(e.w.balance(&key(21)), 0);
    assert_eq!(e.w.balance(&e.vault(id)), 0);
    assert_eq!(e.w.balance(&e.launch_vault(id)), 0);
    // double claim fails
    assert_eq!(e.claim(id, a, e.usdc, a_ata), Err(Error::NothingToClaim));
    assert_eq!(e.settle_bid(id, a), Err(Error::NotSettled));
}

#[test]
fn reverse_auction_lowest_bid_wins_and_ties_break_on_pubkey() {
    let mut e = Env::setup();
    let poster = key(20);
    let p_ata = key(21);
    e.user_usdc(poster, p_ata, 10_000_000);
    let id = e.create_reverse(poster, p_ata, 2_000_000, CD, RD).unwrap();
    assert_eq!(e.w.balance(&e.vault(id)), 2_000_000);
    let (a, b, c) = (key(40), key(41), key(42));
    for x in [a, b, c] {
        e.w.wallet(x);
    }
    e.commit(id, a, a, 900_000, 1).unwrap();
    e.commit(id, b, b, 700_000, 2).unwrap();
    e.commit(id, c, c, 700_000, 3).unwrap();
    assert_eq!(e.w.balance(&e.vault(id)), 2_000_000, "reverse bidders escrow nothing");
    e.w.now = CD;
    e.reveal(id, a, 900_000, salt(1)).unwrap();
    e.reveal(id, b, 700_000, salt(2)).unwrap();
    e.reveal(id, c, 700_000, salt(3)).unwrap();
    e.w.now = RD;
    e.clear(id).unwrap();
    let st = e.auction_state(id);
    assert_eq!(st.status, Status::Cleared);
    let winner = if b < c { b } else { c };
    let loser = if b < c { c } else { b };
    assert_eq!(st.winner, winner);
    e.settle_bid(id, winner).unwrap();
    e.settle_bid(id, loser).unwrap();
    e.settle_bid(id, a).unwrap();
    e.settle_creator(id, poster).unwrap();
    assert_eq!(e.credit_amount(id, &winner, &e.usdc), 700_000);
    assert_eq!(e.credit_amount(id, &loser, &e.usdc), 0);
    assert_eq!(e.credit_amount(id, &a, &e.usdc), 0);
    assert_eq!(e.credit_amount(id, &poster, &e.usdc), 1_300_000);
    let w_ata = key(50);
    e.w.token_account(w_ata, e.usdc, winner, 0);
    e.claim(id, winner, e.usdc, w_ata).unwrap();
    let p_out = key(51);
    e.w.token_account(p_out, e.usdc, poster, 0);
    e.claim(id, poster, e.usdc, p_out).unwrap();
    assert_eq!(e.w.balance(&w_ata) + e.w.balance(&p_out), 2_000_000);
    assert_eq!(e.w.balance(&e.vault(id)), 0);
}

#[test]
fn timeout_cancel_refunds_every_bidder_and_the_seller() {
    let (mut e, id, b) = forward_with_bidders(2);
    e.commit(id, b[0].0, b[0].1, 400_000, 1).unwrap();
    e.commit(id, b[1].0, b[1].1, 300_000, 2).unwrap();
    assert_eq!(e.cancel(id), Err(Error::CancelTooEarly));
    e.w.now = RD + CANCEL_GRACE - 1;
    assert_eq!(e.cancel(id), Err(Error::CancelTooEarly));
    e.w.now = RD + CANCEL_GRACE;
    e.cancel(id).unwrap();
    for (bidder, ata) in b.iter() {
        e.settle_bid(id, *bidder).unwrap();
        e.claim(id, *bidder, e.usdc, *ata).unwrap();
        assert_eq!(e.w.balance(ata), 5_000_000);
    }
    e.settle_creator(id, key(20)).unwrap();
    e.claim(id, key(20), e.launch, key(21)).unwrap();
    assert_eq!(e.w.balance(&key(21)), 1000);
    assert_eq!(e.w.balance(&e.vault(id)), 0);
}

// ---------------- adversarial: PDA / owner / signer ----------------

#[test]
fn exploit_pda_spoofing_wrong_auction_account_rejected() {
    let (mut e, id, b) = forward_with_bidders(1);
    // second auction so there is another valid auction PDA to substitute
    let id2 = e.create_forward(key(20), key(21), 1, 1_000_000, CD, RD).unwrap_or(2);
    let _ = id2;
    let c = e.commitment(id, &b[0].0, 1, 1);
    let fake = key(99);
    e.w.accounts.insert(fake, Stored { owner: e.w.program_id, lamports: 1, data: e.w.data(&e.auction(id)) });
    let m = vec![sw(b[0].0), r(e.config), wr(fake), wr(e.bid(id, &b[0].0)), wr(e.vault(id)), wr(b[0].1), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.commit_with(id, b[0].0, b[0].1, c, Some(m)), Err(Error::InvalidPda));
}

#[test]
fn exploit_wrong_owner_program_account_rejected() {
    let (mut e, id, b) = forward_with_bidders(1);
    // attacker copies auction bytes into an account owned by another program
    let auction = e.auction(id);
    e.w.accounts.get_mut(&auction).unwrap().owner = key(123);
    let c = e.commitment(id, &b[0].0, 1, 1);
    assert_eq!(e.commit_with(id, b[0].0, b[0].1, c, None), Err(Error::WrongOwner));
}

#[test]
fn exploit_missing_signer_cannot_commit_reveal_or_claim_for_others() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    let c = e.commitment(id, &a, 1, 1);
    let m = vec![wr(a), r(e.config), wr(e.auction(id)), wr(e.bid(id, &a)), wr(e.vault(id)), wr(ata), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.commit_with(id, a, ata, c, Some(m)), Err(Error::NotSigner));
    e.commit(id, a, ata, 400_000, 77).unwrap();
    e.w.now = CD;
    let mut d = vec![5u8];
    d.extend_from_slice(&id.to_le_bytes());
    d.extend_from_slice(&400_000u64.to_le_bytes());
    d.extend_from_slice(&salt(77));
    assert_eq!(e.w.exec(&[r(a), r(e.config), r(e.auction(id)), wr(e.bid(id, &a))], &d), Err(Error::NotSigner));
    // pause authority must sign
    assert_eq!(e.w.exec(&[r(e.pause_auth), wr(e.config)], &[1, 1]), Err(Error::NotSigner));
    assert_eq!(e.pause(key(77), true), Err(Error::Unauthorized));
}

#[test]
fn exploit_bid_pda_for_other_bidder_rejected() {
    let (mut e, id, b) = forward_with_bidders(2);
    let (a, ata) = b[0];
    let (other, _) = b[1];
    e.commit(id, other, b[1].1, 100, 5).unwrap();
    // attacker tries to reuse `other`'s bid account while signing as `a`
    let c = e.commitment(id, &a, 1, 1);
    let m = vec![sw(a), r(e.config), wr(e.auction(id)), wr(e.bid(id, &other)), wr(e.vault(id)), wr(ata), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.commit_with(id, a, ata, c, Some(m)), Err(Error::AlreadyBid));
    e.w.now = CD;
    // `a` cannot reveal `other`'s bid
    let mut d = vec![5u8];
    d.extend_from_slice(&id.to_le_bytes());
    d.extend_from_slice(&100u64.to_le_bytes());
    d.extend_from_slice(&salt(5));
    assert_eq!(e.w.exec(&[s(a), r(e.config), r(e.auction(id)), wr(e.bid(id, &other))], &d), Err(Error::Unauthorized));
}

#[test]
fn exploit_wrong_bump_or_non_canonical_pda_rejected() {
    let pid = key(200);
    let (addr, bump) = auction_pda(&pid, 1);
    assert!(verify_pda(&addr, &[SEED_AUCTION, &1u64.to_le_bytes()], bump, &pid).is_ok());
    let wrong = bump.wrapping_sub(1);
    assert_eq!(verify_pda(&addr, &[SEED_AUCTION, &1u64.to_le_bytes()], wrong, &pid), Err(Error::InvalidPda));
    // same seeds, different auction id
    assert_eq!(verify_pda(&addr, &[SEED_AUCTION, &2u64.to_le_bytes()], bump, &pid), Err(Error::InvalidPda));
    // different program id
    assert_eq!(verify_pda(&addr, &[SEED_AUCTION, &1u64.to_le_bytes()], bump, &key(201)), Err(Error::InvalidPda));
    // seed confusion: ["auction", id] vs ["vault", id]
    assert_ne!(auction_pda(&pid, 1).0, vault_pda(&pid, 1).0);
    assert!(!is_on_curve(&addr));
}

#[test]
fn exploit_substituted_vault_pda_rejected() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    let c = e.commitment(id, &a, 1, 1);
    // attacker's own USDC account passed as the vault
    let m = vec![sw(a), r(e.config), wr(e.auction(id)), wr(e.bid(id, &a)), wr(ata), wr(ata), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.commit_with(id, a, ata, c, Some(m)), Err(Error::InvalidPda));
    // launch vault substituted for USDC vault
    let m = vec![sw(a), r(e.config), wr(e.auction(id)), wr(e.bid(id, &a)), wr(e.launch_vault(id)), wr(ata), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.commit_with(id, a, ata, c, Some(m)), Err(Error::InvalidPda));
}

// ---------------- adversarial: mint / token program ----------------

#[test]
fn exploit_wrong_spl_mint_rejected() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    let fake_mint = key(151);
    e.w.mint(fake_mint, 6);
    let c = e.commitment(id, &a, 1, 1);
    let m = vec![sw(a), r(e.config), wr(e.auction(id)), wr(e.bid(id, &a)), wr(e.vault(id)), wr(ata), r(fake_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.commit_with(id, a, ata, c, Some(m)), Err(Error::InvalidMint));
    // bidder token account of a fake mint cannot fund escrow
    let fake_ata = key(60);
    e.w.token_account(fake_ata, fake_mint, a, 5_000_000);
    let m = vec![sw(a), r(e.config), wr(e.auction(id)), wr(e.bid(id, &a)), wr(e.vault(id)), wr(fake_ata), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.commit_with(id, a, ata, c, Some(m)), Err(Error::InvalidMint));
}

#[test]
fn exploit_fake_token_program_or_token2022_substitution_rejected() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    let c = e.commitment(id, &a, 1, 1);
    let token_2022 = base58_pubkey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").unwrap();
    let fake_program = key(170);
    for tp in [token_2022, fake_program] {
        let m = vec![sw(a), r(e.config), wr(e.auction(id)), wr(e.bid(id, &a)), wr(e.vault(id)), wr(ata), r(e.usdc), r(tp), r(SYSTEM_PROGRAM_ID)];
        assert_eq!(e.commit_with(id, a, ata, c, Some(m)), Err(Error::InvalidTokenProgram));
    }
    // token account owned by Token-2022 is rejected even if the program account is correct
    e.w.accounts.get_mut(&ata).unwrap().owner = token_2022;
    assert_eq!(e.commit_with(id, a, ata, c, None), Err(Error::InvalidTokenProgram));
}

#[test]
fn exploit_initialize_with_non_circle_mint_rejected() {
    let mut w = World::new();
    w.programs();
    let fake = key(151);
    w.mint(fake, 6);
    let payer = key(10);
    w.wallet(payer);
    let (config, _) = config_pda(&w.program_id);
    let mut d = vec![0u8];
    d.extend_from_slice(&payer);
    assert_eq!(w.exec(&[sw(payer), wr(config), r(fake), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)], &d), Err(Error::InvalidMint));
    // USDC mint with wrong decimals rejected
    let usdc = circle_devnet_usdc_mint();
    w.mint(usdc, 9);
    assert_eq!(w.exec(&[sw(payer), wr(config), r(usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)], &d), Err(Error::InvalidMint));
    // re-initialization of an existing config rejected
    w.mint(usdc, 6);
    w.exec(&[sw(payer), wr(config), r(usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)], &d).unwrap();
    assert_eq!(w.exec(&[sw(payer), wr(config), r(usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)], &d), Err(Error::AccountAlreadyInUse));
}

#[test]
fn exploit_fee_on_transfer_delta_mismatch_detected() {
    let (mut e, id, b) = forward_with_bidders(1);
    e.w.fee_bps = 100;
    assert_eq!(e.commit(id, b[0].0, b[0].1, 10, 1), Err(Error::BalanceDeltaMismatch));
    assert_eq!(e.w.balance(&e.vault(id)), 0, "failed tx must not commit");
}

#[test]
fn exploit_launch_token_equal_usdc_rejected() {
    let mut e = Env::setup();
    let seller = key(20);
    e.user_usdc(seller, key(21), 1000);
    let id = e.next_id();
    let mut d = vec![2u8];
    d.extend_from_slice(&1000u64.to_le_bytes());
    d.extend_from_slice(&1_000_000u64.to_le_bytes());
    d.extend_from_slice(&CD.to_le_bytes());
    d.extend_from_slice(&RD.to_le_bytes());
    let m = [sw(seller), wr(e.config), wr(e.auction(id)), wr(e.vault(id)), wr(e.launch_vault(id)), wr(key(21)), r(e.usdc), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.w.exec(&m, &d), Err(Error::InvalidMint));
}

// ---------------- adversarial: replay / domain binding ----------------

#[test]
fn exploit_cross_chain_program_auction_bidder_replay_rejected() {
    let (mut e, id, b) = forward_with_bidders(2);
    let (a, ata) = b[0];
    let (other, _) = b[1];
    let pid = e.w.program_id;
    let cases = [
        bid_commitment(901, &pid, id, &a, 400_000, &salt(77)).unwrap(),          // other chain
        bid_commitment(2001, &pid, id, &a, 400_000, &salt(77)).unwrap(),         // stellar binding
        bid_commitment(84532, &pid, id, &a, 400_000, &salt(77)).unwrap(),        // base sepolia
        bid_commitment(900, &key(201), id, &a, 400_000, &salt(77)).unwrap(),     // other program
        bid_commitment(900, &pid, id + 1, &a, 400_000, &salt(77)).unwrap(),      // other auction
        bid_commitment(900, &pid, id, &other, 400_000, &salt(77)).unwrap(),      // other bidder (front-run copy)
    ];
    for c in cases {
        e.commit_with(id, a, ata, c, None).unwrap();
        e.w.now = CD;
        assert_eq!(e.reveal(id, a, 400_000, salt(77)), Err(Error::CommitmentMismatch));
        // reset bid by... cannot; so use a fresh env per case
        let (ne, nid, nb) = forward_with_bidders(2);
        e = ne;
        assert_eq!(nid, id);
        assert_eq!(nb[0].0, a);
    }
}

#[test]
fn exploit_reveal_with_wrong_amount_or_salt_rejected_and_double_reveal_rejected() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    e.commit(id, a, ata, 400_000, 77).unwrap();
    assert_eq!(e.reveal(id, a, 400_000, salt(77)), Err(Error::RevealNotOpen));
    e.w.now = CD;
    assert_eq!(e.reveal(id, a, 399_999, salt(77)), Err(Error::CommitmentMismatch));
    assert_eq!(e.reveal(id, a, 400_000, salt(78)), Err(Error::CommitmentMismatch));
    e.reveal(id, a, 400_000, salt(77)).unwrap();
    assert_eq!(e.reveal(id, a, 400_000, salt(77)), Err(Error::AlreadyRevealed));
    e.w.now = RD;
    let (mut e2, id2, b2) = forward_with_bidders(1);
    e2.commit(id2, b2[0].0, b2[0].1, 1, 1).unwrap();
    e2.w.now = RD;
    assert_eq!(e2.reveal(id2, b2[0].0, 1, salt(1)), Err(Error::RevealClosed));
}

#[test]
fn exploit_duplicate_commit_rejected() {
    let (mut e, id, b) = forward_with_bidders(1);
    e.commit(id, b[0].0, b[0].1, 10, 1).unwrap();
    assert_eq!(e.commit(id, b[0].0, b[0].1, 20, 2), Err(Error::AlreadyBid));
    assert_eq!(e.w.balance(&e.vault(id)), 1_000_000, "no double escrow");
}

// ---------------- adversarial: admin withdrawal / pause ----------------

#[test]
fn exploit_admin_withdrawal_instruction_does_not_exist() {
    let (mut e, id, b) = forward_with_bidders(1);
    e.commit(id, b[0].0, b[0].1, 10, 1).unwrap();
    let before = e.w.balance(&e.vault(id));
    for tag in 17u8..=255 {
        let mut d = vec![tag];
        d.extend_from_slice(&id.to_le_bytes());
        let m = [sw(e.pause_auth), wr(e.config), wr(e.auction(id)), wr(e.vault(id)), wr(key(21)), r(e.usdc), r(TOKEN_PROGRAM_ID)];
        if tag == 24 {
            // Tag 24 is ReclaimCancelledLpReserve(auction_id: u64) — must reject Open auction.
            assert_eq!(e.w.exec(&m, &d), Err(Error::WrongStatus), "tag {tag}");
        } else {
            assert_eq!(e.w.exec(&m, &d), Err(Error::InvalidInstruction), "tag {tag}");
        }
    }
    // pause authority cannot claim someone else's credit
    assert_eq!(e.w.balance(&e.vault(id)), before);
    let credit = e.credit(id, &b[0].0, &e.usdc);
    assert_eq!(e.claim_with(id, e.pause_auth, e.usdc, key(21), credit, true), Err(Error::WrongStatus));
}

#[test]
fn pause_blocks_only_new_auctions_never_withdraw_claim_or_refund() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    e.commit(id, a, ata, 400_000, 77).unwrap();
    e.pause(e.pause_auth, true).unwrap();
    assert!(Config::decode(&e.w.data(&e.config)).unwrap().paused_new);
    // new auctions blocked
    assert_eq!(e.create_forward(key(20), key(21), 10, 10, CD, RD), Err(Error::Paused));
    e.user_usdc(key(25), key(26), 100);
    assert_eq!(e.create_reverse(key(25), key(26), 10, CD, RD), Err(Error::Paused));
    // existing auction continues: reveal, clear, settle, claim all succeed while paused
    e.w.now = CD;
    e.reveal(id, a, 400_000, salt(77)).unwrap();
    e.w.now = RD;
    e.clear(id).unwrap();
    e.settle_bid(id, a).unwrap();
    e.claim(id, a, e.usdc, ata).unwrap();
    assert_eq!(e.w.balance(&ata), 4_600_000);

    // refund path while paused
    e.pause(e.pause_auth, false).unwrap();
    let now = e.w.now;
    e.w.set_balance(&key(21), 200);
    let id2 = e.create_forward(key(20), key(21), 200, 1_000_000, now + 100, now + 200).unwrap();
    e.commit(id2, a, ata, 1, 1).unwrap();
    e.pause(e.pause_auth, true).unwrap();
    e.w.now = now + 200 + CANCEL_GRACE;
    e.cancel(id2).unwrap();
    e.settle_bid(id2, a).unwrap();
    e.claim(id2, a, e.usdc, ata).unwrap();
    assert_eq!(e.w.balance(&ata), 4_600_000);
}

#[test]
fn exploit_claim_requires_owner_signature_and_owner_destination() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    e.commit(id, a, ata, 400_000, 77).unwrap();
    e.w.now = RD + CANCEL_GRACE;
    e.cancel(id).unwrap();
    e.settle_bid(id, a).unwrap();
    let credit = e.credit(id, &a, &e.usdc);
    assert_eq!(e.claim_with(id, a, e.usdc, ata, credit, false), Err(Error::NotSigner));
    // attacker signs but points the credit account of `a` ... credit PDA seeds include owner, so attacker's own credit is empty
    let attacker = key(90);
    e.w.wallet(attacker);
    assert!(e.claim(id, attacker, e.usdc, ata).is_err());
    // destination owned by someone else rejected
    let other_ata = key(91);
    e.w.token_account(other_ata, e.usdc, attacker, 0);
    assert_eq!(e.claim(id, a, e.usdc, other_ata), Err(Error::InvalidTokenAccount));
    // vault as destination rejected
    assert!(e.claim(id, a, e.usdc, e.vault(id)).is_err());
    e.claim(id, a, e.usdc, ata).unwrap();
    assert_eq!(e.w.balance(&ata), 5_000_000);
}

// ---------------- adversarial: amounts / dust ----------------

#[test]
fn zero_overflow_and_dust_bid_edges() {
    let (mut e, id, b) = forward_with_bidders(1);
    let (a, ata) = b[0];
    // zero / empty commitment
    assert_eq!(e.commit_with(id, a, ata, [0u8; 32], None), Err(Error::EmptyCommitment));
    // non-canonical commitment (>= modulus)
    assert_eq!(e.commit_with(id, a, ata, BN254_MODULUS_BE, None), Err(Error::NonCanonicalField));
    assert_eq!(e.commit_with(id, a, ata, [0xff; 32], None), Err(Error::NonCanonicalField));
    e.commit(id, a, ata, 1, 1).unwrap();
    e.w.now = CD;
    // zero bid reveal
    assert_eq!(e.reveal(id, a, 0, salt(1)), Err(Error::InvalidReveal));
    // bid above cap
    assert_eq!(e.reveal(id, a, 1_000_001, salt(1)), Err(Error::InvalidReveal));
    assert_eq!(e.reveal(id, a, u64::MAX, salt(1)), Err(Error::InvalidReveal));
    // non-canonical salt
    assert_eq!(e.reveal(id, a, 1, BN254_MODULUS_BE), Err(Error::NonCanonicalField));
    // smallest valid bid (1 base unit) reveals and settles without dust loss
    e.reveal(id, a, 1, salt(1)).unwrap();
    e.w.now = RD;
    e.clear(id).unwrap();
    let st = e.auction_state(id);
    assert_eq!(st.clearing_price, (PRICE_SCALE / 1_000) as u64);
    assert_eq!(st.sold, 1_000);
    assert_eq!(st.raised, 1);
    e.settle_bid(id, a).unwrap();
    e.settle_creator(id, key(20)).unwrap();
    let total = e.credit_amount(id, &a, &e.usdc) + e.credit_amount(id, &key(20), &e.usdc);
    assert_eq!(total, 1_000_000, "escrow conserved to the base unit");
    assert_eq!(e.credit_amount(id, &a, &e.launch) + e.credit_amount(id, &key(20), &e.launch), 1000);
}

#[test]
fn create_rejects_zero_amounts_and_bad_deadlines() {
    let mut e = Env::setup();
    let seller = key(20);
    e.w.wallet(seller);
    e.w.token_account(key(21), e.launch, seller, 1000);
    assert_eq!(e.create_forward(seller, key(21), 0, 10, CD, RD), Err(Error::InvalidAmount));
    assert_eq!(e.create_forward(seller, key(21), 10, 0, CD, RD), Err(Error::InvalidAmount));
    assert_eq!(e.create_forward(seller, key(21), 10, 10, 999_999, RD), Err(Error::InvalidDeadlines));
    assert_eq!(e.create_forward(seller, key(21), 10, 10, CD, CD), Err(Error::InvalidDeadlines));
    assert_eq!(e.create_forward(seller, key(21), 10, 10, CD, i64::MAX), Err(Error::Overflow));
    e.user_usdc(key(25), key(26), 100);
    assert_eq!(e.create_reverse(key(25), key(26), 0, CD, RD), Err(Error::InvalidAmount));
    assert_eq!(e.create_reverse(key(25), key(26), 101, CD, RD), Err(Error::InsufficientFunds));
}

#[test]
fn pro_rata_rounding_never_oversells_supply() {
    let mut e = Env::setup();
    e.w.mint_with_supply(e.launch, 6, 10, None);
    let seller = key(20);
    e.w.wallet(seller);
    e.w.token_account(key(21), e.launch, seller, 10);
    let id = e.create_forward(seller, key(21), 10, 1_000_000, CD, RD).unwrap();
    let mut bs = Vec::new();
    for i in 0..3u8 {
        let b = key(60 + i);
        let ata = key(70 + i);
        e.user_usdc(b, ata, 2_000_000);
        e.commit(id, b, ata, 100_000, 10 + i as u64).unwrap();
        bs.push((b, ata));
    }
    e.w.now = CD;
    for (i, (b, _)) in bs.iter().enumerate() {
        e.reveal(id, *b, 100_000, salt(10 + i as u64)).unwrap();
    }
    e.w.now = RD;
    e.clear(id).unwrap();
    let st = e.auction_state(id);
    assert!(st.sold <= 10);
    let mut tokens = 0;
    let mut usdc = 0;
    for (b, _) in bs.iter() {
        e.settle_bid(id, *b).unwrap();
        tokens += e.credit_amount(id, b, &e.launch);
        usdc += e.credit_amount(id, b, &e.usdc);
    }
    e.settle_creator(id, seller).unwrap();
    tokens += e.credit_amount(id, &seller, &e.launch);
    usdc += e.credit_amount(id, &seller, &e.usdc);
    assert_eq!(tokens, 10);
    assert_eq!(usdc, 3_000_000);
}

#[test]
fn clear_requires_every_bid_account_in_commit_order() {
    let (mut e, id, b) = forward_with_bidders(2);
    e.commit(id, b[0].0, b[0].1, 10, 1).unwrap();
    e.commit(id, b[1].0, b[1].1, 20, 2).unwrap();
    assert_eq!(e.clear(id), Err(Error::ClearTooEarly));
    e.w.now = RD;
    let mut d = vec![6u8];
    d.extend_from_slice(&id.to_le_bytes());
    let base = [s(e.pause_auth), r(e.config), wr(e.auction(id)), r(e.vault(id)), r(e.launch_vault(id))];
    // omit a bid (would let a caller hide the highest bid)
    let mut m = base.to_vec();
    m.push(wr(e.bid(id, &b[0].0)));
    assert_eq!(e.w.exec(&m, &d), Err(Error::MissingAccount));
    // duplicate a bid
    let mut m = base.to_vec();
    m.push(wr(e.bid(id, &b[0].0)));
    m.push(wr(e.bid(id, &b[0].0)));
    assert_eq!(e.w.exec(&m, &d), Err(Error::BidNotFound));
    e.clear(id).unwrap();
    assert_eq!(e.clear(id), Err(Error::WrongStatus));
}

#[test]
fn malformed_instruction_data_rejected() {
    let mut e = Env::setup();
    assert_eq!(e.w.exec(&[s(e.pause_auth)], &[]), Err(Error::InvalidInstruction));
    assert_eq!(e.w.exec(&[s(e.pause_auth), wr(e.config)], &[1, 2]), Err(Error::InvalidInstruction));
    assert_eq!(e.w.exec(&[s(e.pause_auth), wr(e.config)], &[1, 1, 0]), Err(Error::InvalidInstruction));
    assert_eq!(e.w.exec(&[s(e.pause_auth), wr(e.config)], &[4, 1]), Err(Error::InvalidInstruction));
}

#[test]
fn bidder_cap_is_enforced() {
    let (mut e, id, _) = forward_with_bidders(0);
    for i in 0..64u16 {
        let mut b = [0u8; 32];
        b[0] = (i & 0xff) as u8;
        b[1] = (i >> 8) as u8;
        b[2] = 0xAB;
        let mut ata = b;
        ata[3] = 1;
        e.user_usdc(b, ata, 2_000_000);
        e.commit(id, b, ata, 10, 1).unwrap();
    }
    let b = key(250);
    let ata = key(251);
    e.user_usdc(b, ata, 2_000_000);
    assert_eq!(e.commit(id, b, ata, 10, 1), Err(Error::TooManyBidders));
}

#[test]
fn unrevealed_forward_bid_is_refunded_in_full() {
    let (mut e, id, b) = forward_with_bidders(2);
    e.commit(id, b[0].0, b[0].1, 400_000, 1).unwrap();
    e.commit(id, b[1].0, b[1].1, 300_000, 2).unwrap();
    e.w.now = CD;
    e.reveal(id, b[0].0, 400_000, salt(1)).unwrap();
    e.w.now = RD;
    e.clear(id).unwrap();
    e.settle_bid(id, b[1].0).unwrap();
    assert_eq!(e.credit_amount(id, &b[1].0, &e.usdc), 1_000_000);
    assert_eq!(e.credit_amount(id, &b[1].0, &e.launch), 0);
}

#[test]
fn reverse_auction_with_no_reveals_refunds_poster() {
    let mut e = Env::setup();
    e.user_usdc(key(20), key(21), 10_000_000);
    let id = e.create_reverse(key(20), key(21), 2_000_000, CD, RD).unwrap();
    e.w.wallet(key(40));
    e.commit(id, key(40), key(40), 5, 5).unwrap();
    e.w.now = RD;
    e.clear(id).unwrap();
    assert_eq!(e.auction_state(id).status, Status::Cancelled);
    e.settle_creator(id, key(20)).unwrap();
    assert_eq!(e.credit_amount(id, &key(20), &e.usdc), 2_000_000);
    e.settle_bid(id, key(40)).unwrap();
    assert_eq!(e.credit_amount(id, &key(40), &e.usdc), 0);
}
