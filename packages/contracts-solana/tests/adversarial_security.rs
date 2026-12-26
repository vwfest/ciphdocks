//! Adversarial regression tests. Every call goes through the encoded instruction
//! processor used by the SBF entrypoint. Rejected calls must leave every account
//! (owner, lamports, data and token balance) unchanged.
mod common;
use common::*;
use std::collections::BTreeMap;

use ciphdocks_solana::codec::*;
use ciphdocks_solana::error::Error;
use ciphdocks_solana::pda::*;
use ciphdocks_solana::poseidon::{bid_commitment, BN254_MODULUS_BE};
use ciphdocks_solana::processor::*;

const CREATOR: Key = [20; 32];
const A: Key = [30; 32];
const B: Key = [31; 32];
const C: Key = [32; 32];
const AGENT: Key = [40; 32];
const AGENT2: Key = [41; 32];
const ATTACKER: Key = [50; 32];
const CD: i64 = 1_000_100;
const RD: i64 = 1_000_200;
const USERS: [Key; 6] = [CREATOR, A, B, C, AGENT, ATTACKER];

fn usdc_of(u: Key) -> Key { let mut k = u; k[1] = 1; k }
fn launch_of(u: Key) -> Key { let mut k = u; k[1] = 2; k }

fn data(tag: u8, id: u64) -> Vec<u8> {
    let mut d = vec![tag];
    d.extend_from_slice(&id.to_le_bytes());
    d
}
fn with_u64(mut d: Vec<u8>, v: u64) -> Vec<u8> {
    d.extend_from_slice(&v.to_le_bytes());
    d
}

type Snapshot = BTreeMap<Key, (Key, u64, Vec<u8>)>;

#[derive(Clone, Copy)]
struct Params {
    locked: u64,
    cliff: i64,
    agent: Key,
    duration: i64,
    cap: u64,
}

struct T {
    e: Env,
    id: u64,
}

impl T {
    fn base(total: u64, usdc: u64) -> Self {
        let mut e = Env::setup();
        let (u, l) = (e.usdc, e.launch);
        e.w.mint_with_supply(l, 6, total, None);
        for user in USERS.into_iter().chain([AGENT2]) {
            e.w.wallet(user);
            e.w.token_account(usdc_of(user), u, user, usdc);
            e.w.token_account(launch_of(user), l, user, if user == CREATOR { total } else { 0 });
        }
        T { e, id: 0 }
    }
    fn new() -> Self { Self::with(300_000, 1_000_000, 1_000_000, 10_000_000) }
    fn with(sale: u64, budget: u64, total: u64, usdc: u64) -> Self {
        let mut t = Self::base(total, usdc);
        t.id = t.create(sale, budget).unwrap();
        t
    }
    fn snapshot(&self) -> Snapshot {
        self.e.w.accounts.iter().map(|(k, v)| (*k, (v.owner, v.lamports, v.data.clone()))).collect()
    }
    #[track_caller]
    fn fail(&mut self, metas: Vec<Meta>, d: Vec<u8>, expected: Error) {
        let before = self.snapshot();
        let got = self.e.w.exec(&metas, &d);
        assert_eq!(got.as_ref().err().copied(), Some(expected), "instruction {:?}", d);
        assert_eq!(got.err().map(u32::from), Some(expected as u32));
        assert!(before == self.snapshot(), "rejected instruction changed account state");
    }
    fn ok(&mut self, metas: Vec<Meta>, d: Vec<u8>) {
        self.e.w.exec(&metas, &d).unwrap();
    }
    fn bal(&self, k: Key) -> u64 { self.e.w.balance(&k) }
    fn bid(&self, id: u64, u: Key) -> Bid { Bid::decode(&self.e.w.data(&self.e.bid(id, &u))).unwrap() }
    fn treasury(&self, id: u64) -> Key { treasury_pda(&self.e.w.program_id, id, &self.e.launch).0 }
    fn tvault(&self, id: u64) -> Key { treasury_vault_pda(&self.e.w.program_id, id, &self.e.launch).0 }
    fn tv(&self) -> TreasuryVault { TreasuryVault::decode(&self.e.w.data(&self.treasury(self.id))).unwrap() }

    fn create_call(&self, sale: u64, budget: u64, cd: i64, rd: i64) -> (Vec<Meta>, Vec<u8>) {
        let id = self.e.next_id();
        let mut d = with_u64(with_u64(vec![2], sale), budget);
        d.extend_from_slice(&cd.to_le_bytes());
        d.extend_from_slice(&rd.to_le_bytes());
        (vec![sw(CREATOR), wr(self.e.config), wr(self.e.auction(id)), wr(self.e.vault(id)),
            wr(self.e.launch_vault(id)), wr(launch_of(CREATOR)), r(self.e.launch), r(self.e.usdc),
            r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)], d)
    }
    fn create(&mut self, sale: u64, budget: u64) -> Result<u64, Error> {
        let id = self.e.next_id();
        let (m, d) = self.create_call(sale, budget, CD, RD);
        self.e.w.exec(&m, &d)?;
        Ok(id)
    }
    fn commit_call(&self, id: u64, u: Key, c: [u8; 32]) -> (Vec<Meta>, Vec<u8>) {
        let mut d = data(4, id);
        d.extend_from_slice(&c);
        (vec![sw(u), r(self.e.config), wr(self.e.auction(id)), wr(self.e.bid(id, &u)),
            wr(self.e.vault(id)), wr(usdc_of(u)), r(self.e.usdc), r(TOKEN_PROGRAM_ID),
            r(SYSTEM_PROGRAM_ID)], d)
    }
    fn commit_c(&mut self, id: u64, u: Key, c: [u8; 32]) {
        let (m, d) = self.commit_call(id, u, c);
        self.ok(m, d);
    }
    fn commit(&mut self, id: u64, u: Key, amount: u64) {
        let c = self.e.commitment(id, &u, amount, 77);
        self.commit_c(id, u, c);
    }
    fn reveal_call(&self, id: u64, u: Key, amount: u64, salt: u64) -> (Vec<Meta>, Vec<u8>) {
        let mut d = with_u64(data(5, id), amount);
        d.extend_from_slice(&common::salt(salt));
        (vec![s(u), r(self.e.config), r(self.e.auction(id)), wr(self.e.bid(id, &u))], d)
    }
    fn reveal(&mut self, id: u64, u: Key, amount: u64) {
        let (m, d) = self.reveal_call(id, u, amount, 77);
        self.ok(m, d);
    }
    fn clear_call(&self, id: u64) -> (Vec<Meta>, Vec<u8>) {
        let a = self.e.auction_state(id);
        let mut m = vec![s(ATTACKER), r(self.e.config), wr(self.e.auction(id)), r(self.e.vault(id)), r(self.e.launch_vault(id))];
        for j in 0..a.bidder_count as usize { m.push(wr(self.e.bid(id, &a.bidders[j]))); }
        (m, data(6, id))
    }
    fn clear(&mut self, id: u64) {
        self.e.w.now = self.e.w.now.max(RD);
        let (m, d) = self.clear_call(id);
        self.ok(m, d);
    }
    fn cancel_call(&self, id: u64) -> (Vec<Meta>, Vec<u8>) {
        (vec![s(ATTACKER), r(self.e.config), wr(self.e.auction(id))], data(7, id))
    }
    fn settle_call(&self, id: u64, u: Key) -> (Vec<Meta>, Vec<u8>) {
        (vec![sw(u), r(self.e.config), r(self.e.auction(id)), wr(self.e.bid(id, &u)),
            wr(self.e.credit(id, &u, &self.e.usdc)), wr(self.e.credit(id, &u, &self.e.launch)),
            r(SYSTEM_PROGRAM_ID)], data(8, id))
    }
    fn creator_call(&self, id: u64) -> (Vec<Meta>, Vec<u8>) {
        (vec![sw(CREATOR), r(self.e.config), wr(self.e.auction(id)),
            wr(self.e.credit(id, &CREATOR, &self.e.usdc)), wr(self.e.credit(id, &CREATOR, &self.e.launch)),
            r(SYSTEM_PROGRAM_ID)], data(16, id))
    }
    fn claim_call(&self, id: u64, u: Key, launch: bool) -> (Vec<Meta>, Vec<u8>) {
        let mint = if launch { self.e.launch } else { self.e.usdc };
        let dest = if launch { launch_of(u) } else { usdc_of(u) };
        (vec![s(u), r(self.e.config), r(self.e.auction(id)), wr(self.e.credit(id, &u, &mint)),
            wr(self.e.vault(id)), wr(self.e.launch_vault(id)), wr(dest), r(mint), r(TOKEN_PROGRAM_ID)], data(9, id))
    }
    fn settle_all(&mut self, id: u64) {
        let a = self.e.auction_state(id);
        let mut users: Vec<Key> = a.bidders[..a.bidder_count as usize].to_vec();
        for u in &users {
            let (m, d) = self.settle_call(id, *u);
            self.ok(m, d);
        }
        let (m, d) = self.creator_call(id);
        self.ok(m, d);
        users.push(CREATOR);
        for u in users {
            for launch in [false, true] {
                let mint = if launch { self.e.launch } else { self.e.usdc };
                if self.e.credit_amount(id, &u, &mint) > 0 {
                    let (m, d) = self.claim_call(id, u, launch);
                    self.ok(m, d);
                }
            }
        }
        assert_eq!(self.bal(self.e.vault(id)), 0, "USDC escrow fully distributed");
        assert_eq!(self.bal(self.e.launch_vault(id)), 0, "launch escrow fully distributed");
    }
    fn params(&self) -> Params {
        Params { locked: 500_000, cliff: 1_000_000 + MIN_TREASURY_CLIFF_SECS, agent: AGENT, duration: 100, cap: 1_000 }
    }
    fn treasury_call(&self, id: u64, p: Params) -> (Vec<Meta>, Vec<u8>) {
        let mut d = with_u64(data(17, id), p.locked);
        d.extend_from_slice(&p.cliff.to_le_bytes());
        d.extend_from_slice(&p.agent);
        d.extend_from_slice(&p.duration.to_le_bytes());
        d.extend_from_slice(&p.cap.to_le_bytes());
        (vec![sw(CREATOR), r(self.e.config), r(self.e.auction(id)), wr(self.treasury(id)),
            wr(self.tvault(id)), wr(launch_of(CREATOR)), r(self.e.launch), r(TOKEN_PROGRAM_ID),
            r(SYSTEM_PROGRAM_ID)], d)
    }
    fn lock(&mut self, p: Params) {
        let (m, d) = self.treasury_call(self.id, p);
        self.ok(m, d);
    }
    fn locked() -> Self {
        let mut t = Self::new();
        let p = t.params();
        t.lock(p);
        t
    }
    fn spend_call(&self, u: Key, amount: u64) -> (Vec<Meta>, Vec<u8>) {
        (vec![s(u), wr(self.treasury(self.id)), wr(self.tvault(self.id)), wr(launch_of(u)),
            r(self.e.launch), r(TOKEN_PROGRAM_ID)], with_u64(data(18, self.id), amount))
    }
    fn withdraw_call(&self, u: Key, amount: u64) -> (Vec<Meta>, Vec<u8>) {
        (vec![s(u), wr(self.treasury(self.id)), wr(self.tvault(self.id)), wr(launch_of(u)),
            r(self.e.launch), r(TOKEN_PROGRAM_ID)], with_u64(data(19, self.id), amount))
    }
    fn update_call(&self, u: Key, agent: Key, cap: u64) -> (Vec<Meta>, Vec<u8>) {
        let mut d = data(20, self.id);
        d.extend_from_slice(&agent);
        d.extend_from_slice(&cap.to_le_bytes());
        (vec![s(u), wr(self.treasury(self.id))], d)
    }
    fn spend(&mut self, amount: u64) {
        let (m, d) = self.spend_call(AGENT, amount);
        self.ok(m, d);
    }
    fn spend_fails(&mut self, amount: u64, err: Error) {
        let (m, d) = self.spend_call(AGENT, amount);
        self.fail(m, d, err);
    }
    fn set_mint_supply(&mut self, supply: u64) {
        self.e.w.accounts.get_mut(&self.e.launch).unwrap().data[36..44].copy_from_slice(&supply.to_le_bytes());
    }
    fn pause(&mut self) {
        let p = self.e.pause_auth;
        self.e.pause(p, true).unwrap();
        assert!(Config::decode(&self.e.w.data(&self.e.config)).unwrap().paused_new);
    }
}

macro_rules! reject {
    ($t:expr, $call:expr, $err:expr) => {{
        let (m, d) = $call;
        $t.fail(m, d, $err);
    }};
}
macro_rules! accept {
    ($t:expr, $call:expr) => {{
        let (m, d) = $call;
        $t.ok(m, d);
    }};
}

// ---------- 1. Commit-reveal isolation ----------

#[test]
fn commitments_store_only_salted_hashes_with_uniform_escrow() {
    let mut t = T::new();
    let id = t.id;
    let c1 = t.e.commitment(id, &A, 123_457, 77);
    let c2 = t.e.commitment(id, &B, 123_457, 78);
    let same_bidder_other_salt = t.e.commitment(id, &A, 123_457, 78);
    assert_ne!(c1, c2);
    assert_ne!(c1, same_bidder_other_salt);
    t.commit_c(id, A, c1);
    t.commit_c(id, B, c2);
    for (u, c) in [(A, c1), (B, c2)] {
        let b = t.bid(id, u);
        assert_eq!(b.commitment, c);
        assert_eq!(b.amount, 0);
        assert_eq!(b.allocation, 0);
        assert_eq!(b.payment, 0);
        assert!(!b.revealed);
        assert_eq!(b.escrowed, 1_000_000);
        assert_eq!(t.bal(usdc_of(u)), 9_000_000);
        let raw = t.e.w.data(&t.e.bid(id, &u));
        assert!(!raw.windows(8).any(|w| w == 123_457u64.to_le_bytes()));
    }
    assert_eq!(t.bal(t.e.vault(id)), 2_000_000);
}

#[test]
fn copied_commitment_cannot_be_revealed_by_another_bidder() {
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    let copied = t.bid(id, A).commitment;
    t.commit_c(id, B, copied);
    t.e.w.now = CD;
    reject!(t, t.reveal_call(id, B, 400_000, 77), Error::CommitmentMismatch);
    // The copier also cannot use the victim's bid account.
    let (mut m, d) = t.reveal_call(id, B, 400_000, 77);
    m[3] = wr(t.e.bid(id, &A));
    t.fail(m, d, Error::Unauthorized);
    t.reveal(id, A, 400_000);
    reject!(t, t.reveal_call(id, B, 400_000, 77), Error::CommitmentMismatch);
    assert!(!t.bid(id, B).revealed);
    t.clear(id);
    assert_eq!(t.bid(id, B).allocation, 0);
    t.settle_all(id);
    assert_eq!(t.bal(usdc_of(B)), 10_000_000);
    assert_eq!(t.bal(launch_of(B)), 0);
}

#[test]
fn reveal_rejects_wrong_amount_salt_and_noncanonical_salt() {
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    t.e.w.now = CD;
    for (amount, salt) in [(399_999, 77), (400_001, 77), (400_000, 76), (400_000, 78)] {
        reject!(t, t.reveal_call(id, A, amount, salt), Error::CommitmentMismatch);
    }
    for amount in [0, 1_000_001, u64::MAX] {
        reject!(t, t.reveal_call(id, A, amount, 77), Error::InvalidReveal);
    }
    for bad in [BN254_MODULUS_BE, [0xff; 32]] {
        let (m, mut d) = t.reveal_call(id, A, 400_000, 77);
        let n = d.len();
        d[n - 32..].copy_from_slice(&bad);
        t.fail(m, d, Error::NonCanonicalField);
    }
    t.reveal(id, A, 400_000);
    assert_eq!(t.bid(id, A).amount, 400_000);
}

#[test]
fn reveal_rejects_commitments_bound_to_other_auctions_chains_or_programs() {
    // RevealBid has no chain or separate domain argument: the processor derives
    // both from on-chain state. Commitments created under any other domain fail.
    for case in 0..3 {
        let mut t = T::new();
        let id = t.id;
        let other = t.create(300_000, 1_000_000).unwrap();
        let pid = t.e.w.program_id;
        let c = match case {
            0 => bid_commitment(900, &pid, other, &A, 400_000, &salt(77)),
            1 => bid_commitment(901, &pid, id, &A, 400_000, &salt(77)),
            _ => bid_commitment(900, &key(201), id, &A, 400_000, &salt(77)),
        }.unwrap();
        t.commit_c(id, A, c);
        t.e.w.now = CD;
        reject!(t, t.reveal_call(id, A, 400_000, 77), Error::CommitmentMismatch);
        reject!(t, t.reveal_call(other, A, 400_000, 77), Error::WrongOwner);
        // Rewriting the stored chain id does not make the foreign commitment valid.
        let mut cfg = Config::decode(&t.e.w.data(&t.e.config)).unwrap();
        let original = cfg.clone();
        cfg.chain_id = 901;
        let k = t.e.config;
        t.e.w.accounts.get_mut(&k).unwrap().data = cfg.encode();
        reject!(t, t.reveal_call(id, A, 400_000, 77), Error::InvalidAccountData);
        t.e.w.accounts.get_mut(&k).unwrap().data = original.encode();
    }
}

#[test]
fn reveal_window_boundaries_are_enforced() {
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    t.commit(id, B, 300_000);
    t.commit(id, C, 200_000);
    for now in [1_000_000, CD - 1] {
        t.e.w.now = now;
        reject!(t, t.reveal_call(id, A, 400_000, 77), Error::RevealNotOpen);
    }
    t.e.w.now = CD;
    t.reveal(id, A, 400_000);
    t.e.w.now = RD - 1;
    t.reveal(id, B, 300_000);
    for now in [RD, RD + 1] {
        t.e.w.now = now;
        reject!(t, t.reveal_call(id, C, 200_000, 77), Error::RevealClosed);
    }
    assert!(!t.bid(id, C).revealed);
    t.e.w.now = RD - 1;
    reject!(t, t.clear_call(id), Error::ClearTooEarly);
    t.e.w.now = RD;
    accept!(t, t.clear_call(id));
}

// ---------- 2. Replay and account substitution ----------

#[test]
fn cross_auction_commitment_and_reveal_replay_rejected() {
    let mut t = T::new();
    let a = t.id;
    let b = t.create(300_000, 1_000_000).unwrap();
    t.commit(a, A, 400_000);
    let c = t.bid(a, A).commitment;
    reject!(t, t.commit_call(a, A, c), Error::AlreadyBid);
    t.commit_c(b, A, c);
    t.e.w.now = CD;
    t.reveal(a, A, 400_000);
    reject!(t, t.reveal_call(b, A, 400_000, 77), Error::CommitmentMismatch);
    reject!(t, t.reveal_call(a, A, 400_000, 77), Error::AlreadyRevealed);
    assert_eq!(t.bal(t.e.vault(a)), 1_000_000);
    assert_eq!(t.bal(t.e.vault(b)), 1_000_000);
    t.clear(a);
    t.clear(b);
    t.settle_all(a);
    t.settle_all(b);
    assert_eq!(t.bal(launch_of(A)), 300_000);
}

#[test]
fn duplicate_clear_settle_and_claim_rejected() {
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    reject!(t, t.settle_call(id, A), Error::WrongStatus);
    reject!(t, t.creator_call(id), Error::WrongStatus);
    t.e.w.now = CD;
    t.reveal(id, A, 400_000);
    t.clear(id);
    reject!(t, t.clear_call(id), Error::WrongStatus);
    accept!(t, t.settle_call(id, A));
    reject!(t, t.settle_call(id, A), Error::NotSettled);
    accept!(t, t.creator_call(id));
    reject!(t, t.creator_call(id), Error::NotSettled);
    for (u, launch) in [(A, false), (A, true), (CREATOR, false)] {
        accept!(t, t.claim_call(id, u, launch));
        reject!(t, t.claim_call(id, u, launch), Error::NothingToClaim);
    }
    reject!(t, t.claim_call(id, CREATOR, true), Error::WrongOwner);
    assert_eq!(t.bal(usdc_of(A)), 9_600_000);
    assert_eq!(t.bal(launch_of(A)), 300_000);
    assert_eq!(t.bal(usdc_of(CREATOR)), 10_400_000);
    assert_eq!(t.bal(launch_of(CREATOR)), 700_000);
    assert_eq!(t.bal(t.e.vault(id)), 0);
    assert_eq!(t.bal(t.e.launch_vault(id)), 0);
}

#[test]
fn cross_auction_bid_and_credit_substitution_rejected() {
    let mut t = T::new();
    let a = t.id;
    let b = t.create(300_000, 1_000_000).unwrap();
    t.commit(a, A, 400_000);
    t.commit(a, B, 300_000);
    let c = t.e.commitment(b, &A, 400_000, 77);
    let (mut m, d) = t.commit_call(b, A, c);
    m[3] = wr(t.e.bid(a, &A));
    t.fail(m, d, Error::AlreadyBid);
    let (mut m, d) = t.commit_call(b, A, c);
    m[4] = wr(t.e.vault(a));
    t.fail(m, d, Error::InvalidPda);
    t.commit(b, A, 400_000);
    t.commit(b, B, 300_000);

    t.e.w.now = CD;
    let (mut m, d) = t.reveal_call(b, A, 400_000, 77);
    m[3] = wr(t.e.bid(a, &A));
    t.fail(m, d, Error::BidNotFound);
    t.reveal(a, A, 400_000);
    t.reveal(a, B, 300_000);
    t.reveal(b, A, 400_000);
    t.reveal(b, B, 300_000);
    t.e.w.now = RD;
    let (mut m, d) = t.clear_call(b);
    m[5] = wr(t.e.bid(a, &A));
    t.fail(m, d, Error::BidNotFound);
    t.clear(a);
    t.clear(b);
    accept!(t, t.settle_call(a, A));
    accept!(t, t.creator_call(a));

    let (mut m, d) = t.settle_call(b, A);
    m[3] = wr(t.e.bid(a, &A));
    t.fail(m, d, Error::BidNotFound);
    for launch in [false, true] {
        let mint = if launch { t.e.launch } else { t.e.usdc };
        let (mut m, d) = t.settle_call(b, A);
        m[if launch { 5 } else { 4 }] = wr(t.e.credit(a, &A, &mint));
        t.fail(m, d, Error::InvalidPda);
        let (mut m, d) = t.creator_call(b);
        m[if launch { 4 } else { 3 }] = wr(t.e.credit(a, &CREATOR, &mint));
        t.fail(m, d, Error::InvalidPda);
        let (mut m, d) = t.claim_call(b, A, launch);
        m[3] = wr(t.e.credit(a, &A, &mint));
        t.fail(m, d, Error::Unauthorized);
    }
    // A credit from auction A cannot drain auction B's vault.
    let (mut m, d) = t.claim_call(a, A, false);
    m[4] = wr(t.e.vault(b));
    t.fail(m, d, Error::InvalidPda);
    let (mut m, d) = t.claim_call(a, A, true);
    m[5] = wr(t.e.launch_vault(b));
    t.fail(m, d, Error::InvalidPda);
    t.settle_all(b);
    accept!(t, t.settle_call(a, B));
    for launch in [false, true] {
        accept!(t, t.claim_call(a, A, launch));
        accept!(t, t.claim_call(a, B, launch));
        accept!(t, t.claim_call(a, CREATOR, launch));
    }
    assert_eq!(t.bal(t.e.vault(a)) + t.bal(t.e.vault(b)), 0);
}

// ---------- 3. Creator self-bid ----------

#[test]
fn creator_self_bid_rejected_without_touching_escrow() {
    assert_eq!(u32::from(Error::CreatorSelfBidForbidden), 45);
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    let c = t.e.commitment(id, &CREATOR, 1_000_000, 77);
    reject!(t, t.commit_call(id, CREATOR, c), Error::CreatorSelfBidForbidden);
    // Using another bidder's token account does not bypass the creator check.
    let (mut m, d) = t.commit_call(id, CREATOR, c);
    m[5] = wr(usdc_of(B));
    t.fail(m, d, Error::CreatorSelfBidForbidden);
    assert_eq!(t.bal(t.e.vault(id)), 1_000_000);
    assert_eq!(t.bal(usdc_of(CREATOR)), 10_000_000);
    assert_eq!(t.e.auction_state(id).bidder_count, 1);
    assert!(t.e.w.data(&t.e.bid(id, &CREATOR)).is_empty());
}

// ---------- 4. Fair-launch mint and supply ----------

#[test]
fn active_or_malformed_mint_authority_rejected() {
    let mut t = T::new();
    let id = t.id;
    let mint = t.e.launch;
    let p = Params { locked: 500_000, ..t.params() };
    for (flag, authority) in [(1u32, CREATOR), (1, ATTACKER), (1, ZERO_KEY), (2, CREATOR), (u32::MAX, CREATOR)] {
        let d = &mut t.e.w.accounts.get_mut(&mint).unwrap().data;
        d[0..4].copy_from_slice(&flag.to_le_bytes());
        d[4..36].copy_from_slice(&authority);
        reject!(t, t.treasury_call(id, p), Error::MintAuthorityNotRevoked);
    }
    assert_eq!(t.bal(launch_of(CREATOR)), 700_000);
    t.e.w.accounts.get_mut(&mint).unwrap().data[0..36].fill(0);
    t.lock(p);
    assert_eq!(t.bal(t.tvault(id)), 500_000);
}

#[test]
fn hidden_supply_below_twenty_percent_rejected_at_exact_boundary() {
    // 19.99% and 19.9999% are rejected directly in CreateAuction; exactly 20% is accepted.
    for (sale, total, accepted) in [
        (199_999u64, 1_000_000u64, false),
        (199_990, 1_000_000, false),
        (1_999_999, 10_000_000, false),
        (200_000, 1_000_001, false),
        (200_000, 1_000_000, true),
        (2_000_000, 10_000_000, true),
        (200_001, 1_000_000, true),
    ] {
        let mut t = T::base(total, 10_000);
        if accepted {
            let id = t.create(sale, 1_000).unwrap();
            t.id = id;
            let p = Params { locked: 1, ..t.params() };
            t.lock(p);
            assert_eq!(t.bal(t.tvault(id)), 1);
        } else {
            reject!(t, t.create_call(sale, 1_000, CD, RD), Error::FairLaunchShareTooLow);
            assert_eq!(t.bal(launch_of(CREATOR)), total);
        }
    }
}

#[test]
fn zero_and_inflated_mint_supply_rejected() {
    let mut t = T::with(200_000, 1_000, 1_000_000, 10_000);
    let id = t.id;
    let p = Params { locked: 500_000, ..t.params() };
    t.set_mint_supply(0);
    reject!(t, t.treasury_call(id, p), Error::InvalidMint);
    // Hidden balances elsewhere still count because the live mint supply is used.
    t.set_mint_supply(u64::MAX);
    reject!(t, t.treasury_call(id, p), Error::FairLaunchShareTooLow);
    t.set_mint_supply(1_000_001);
    reject!(t, t.treasury_call(id, p), Error::FairLaunchShareTooLow);
    t.set_mint_supply(699_999);
    reject!(t, t.treasury_call(id, p), Error::InvalidAmount);
    t.set_mint_supply(1_000_000);
    t.lock(p);
    reject!(t, t.treasury_call(id, p), Error::InsufficientFunds);
    reject!(t, t.treasury_call(id, Params { locked: 1, ..p }), Error::AccountAlreadyInUse);
    assert_eq!(t.bal(t.tvault(id)), 500_000);
}

// ---------- 5. Treasury cliff and authorization ----------

#[test]
fn treasury_cliff_shorter_than_365_days_rejected() {
    let mut t = T::new();
    let id = t.id;
    let min = t.e.w.now + MIN_TREASURY_CLIFF_SECS;
    for cliff in [i64::MIN, -1, 0, t.e.w.now, min - 1] {
        let p = Params { cliff, ..t.params() };
        reject!(t, t.treasury_call(id, p), Error::CliffTooShort);
    }
    assert_eq!(t.bal(launch_of(CREATOR)), 700_000);
    let p = Params { cliff: min, ..t.params() };
    t.lock(p);
    assert_eq!(t.tv().cliff_ts, min);
    assert_eq!(t.bal(t.tvault(id)), 500_000);
}

#[test]
fn pre_cliff_owner_and_agent_drains_rejected_until_exact_cliff() {
    let mut t = T::locked();
    let id = t.id;
    let cliff = t.tv().cliff_ts;
    for now in [1_000_000, cliff - 1] {
        t.e.w.now = now;
        reject!(t, t.withdraw_call(CREATOR, 1), Error::CliffNotReached);
        reject!(t, t.withdraw_call(CREATOR, 500_000), Error::CliffNotReached);
        t.spend_fails(1, Error::CliffNotReached);
    }
    // Rotating the agent before the cliff cannot shorten or remove it.
    accept!(t, t.update_call(CREATOR, AGENT2, 2_000));
    accept!(t, t.update_call(CREATOR, AGENT, 1_000));
    assert_eq!(t.tv().cliff_ts, cliff);
    t.spend_fails(1, Error::CliffNotReached);
    assert_eq!(t.bal(t.tvault(id)), 500_000);

    t.e.w.now = cliff;
    t.spend(1_000);
    accept!(t, t.withdraw_call(CREATOR, 10));
    assert_eq!(t.bal(launch_of(AGENT)), 1_000);
    assert_eq!(t.bal(t.tvault(id)), 498_990);
    assert_eq!(t.tv().total_spent, 1_010);
}

#[test]
fn unauthorized_treasury_actions_rejected() {
    let mut t = T::locked();
    let id = t.id;
    let cliff = t.tv().cliff_ts;
    for now in [cliff - 1, cliff] {
        t.e.w.now = now;
        for u in [ATTACKER, AGENT, A] {
            reject!(t, t.withdraw_call(u, 10), Error::Unauthorized);
            reject!(t, t.update_call(u, ATTACKER, u64::MAX), Error::Unauthorized);
        }
        for u in [ATTACKER, CREATOR] {
            reject!(t, t.spend_call(u, 10), Error::Unauthorized);
        }
        // Correct public keys without a signature are also rejected.
        let calls = [
            t.withdraw_call(CREATOR, 10),
            t.spend_call(AGENT, 10),
            t.update_call(CREATOR, AGENT2, 10),
        ];
        for (mut m, d) in calls {
            m[0].signer = false;
            t.fail(m, d, Error::NotSigner);
        }
    }
    // Owner cannot redirect an owner withdrawal to another user's token account.
    let (mut m, d) = t.withdraw_call(CREATOR, 10);
    m[3] = wr(launch_of(ATTACKER));
    t.fail(m, d, Error::InvalidTokenAccount);

    // Rotated-out agent loses spending rights; rotation preserves epoch usage.
    t.spend(600);
    accept!(t, t.update_call(CREATOR, AGENT2, 1_000));
    t.spend_fails(1, Error::Unauthorized);
    reject!(t, t.spend_call(AGENT2, 401), Error::EpochCapExceeded);
    accept!(t, t.spend_call(AGENT2, 400));
    assert_eq!(t.bal(t.tvault(id)), 499_000);
    assert_eq!(t.bal(launch_of(ATTACKER)), 0);

    // Only the auction creator can create its treasury.
    let mut t2 = T::new();
    let p = t2.params();
    let (mut m, d) = t2.treasury_call(t2.id, p);
    m[0] = sw(ATTACKER);
    t2.fail(m, d, Error::Unauthorized);
}

// ---------- 6. Agent caps and fixed epochs ----------

#[test]
fn single_and_cumulative_agent_spends_over_cap_rejected() {
    let mut t = T::locked();
    let id = t.id;
    t.e.w.now = t.tv().cliff_ts;
    t.spend_fails(1_001, Error::EpochCapExceeded);
    t.spend_fails(u64::MAX, Error::InsufficientFunds);
    t.spend_fails(500_000, Error::EpochCapExceeded);
    t.spend_fails(0, Error::InvalidAmount);
    t.spend(999);
    assert_eq!(t.tv().current_epoch_spent, 999);
    t.spend_fails(2, Error::EpochCapExceeded);
    t.spend(1);
    t.spend_fails(1, Error::EpochCapExceeded);
    assert_eq!(t.tv().current_epoch_spent, 1_000);
    assert_eq!(t.bal(launch_of(AGENT)), 1_000);
    assert_eq!(t.bal(t.tvault(id)), 499_000);
}

#[test]
fn fixed_epoch_rollover_occurs_only_at_exact_boundary() {
    let mut t = T::locked();
    let start = t.tv().cliff_ts;
    let duration = t.tv().epoch_duration_secs;
    t.e.w.now = start;
    t.spend(900);
    t.e.w.now = start + duration - 1;
    t.spend_fails(101, Error::EpochCapExceeded);
    t.spend(100);
    assert_eq!(t.tv().current_epoch_index, 0);
    assert_eq!(t.tv().current_epoch_spent, 1_000);

    t.e.w.now = start + duration;
    t.spend(1_000);
    assert_eq!(t.tv().current_epoch_index, 1);
    assert_eq!(t.tv().current_epoch_spent, 1_000);
    t.spend_fails(1, Error::EpochCapExceeded);

    // A backwards clock must not reset the current epoch.
    t.e.w.now = start + duration - 1;
    t.spend_fails(1, Error::EpochCapExceeded);
    assert_eq!(t.tv().current_epoch_index, 1);
    assert_eq!(t.bal(launch_of(AGENT)), 2_000);
}

#[test]
fn skipped_epochs_do_not_carry_over_unused_caps() {
    let mut t = T::locked();
    let id = t.id;
    let start = t.tv().cliff_ts;
    t.e.w.now = start + 5 * 100;
    t.spend_fails(1_001, Error::EpochCapExceeded);
    t.spend_fails(6_000, Error::EpochCapExceeded);
    t.spend(400);
    assert_eq!(t.tv().current_epoch_index, 5);
    t.spend(600);
    t.spend_fails(1, Error::EpochCapExceeded);
    assert_eq!(t.bal(t.tvault(id)), 499_000);
}

#[test]
fn treasury_cannot_pay_more_than_remaining_locked_funds() {
    let mut t = T::new();
    let id = t.id;
    let p = Params { locked: 1_500, ..t.params() };
    t.lock(p);
    let start = t.tv().cliff_ts;
    t.e.w.now = start;
    t.spend(1_000);
    t.e.w.now = start + 100;
    t.spend_fails(501, Error::InsufficientFunds);
    reject!(t, t.withdraw_call(CREATOR, 501), Error::InsufficientFunds);
    t.spend(300);
    accept!(t, t.withdraw_call(CREATOR, 200));
    assert_eq!(t.bal(t.tvault(id)), 0);
    t.spend_fails(1, Error::InsufficientFunds);
    reject!(t, t.withdraw_call(CREATOR, 1), Error::InsufficientFunds);
    assert_eq!(t.tv().total_spent, 1_500);
}

// ---------- 7. Token-2022 ----------

fn t22() -> Key { base58_pubkey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").unwrap() }

impl T {
    /// Apply a mutation to one account, assert the call fails, then restore it.
    #[track_caller]
    fn reject_mutated(&mut self, account: Key, mode: u8, call: (Vec<Meta>, Vec<u8>), err: Error) {
        let original = self.e.w.accounts[&account].clone();
        {
            let a = self.e.w.accounts.get_mut(&account).unwrap();
            match mode {
                0 => a.owner = t22(),
                1 => {
                    // Token-2022 extended account (e.g. transfer fee / hook TLV data).
                    a.owner = t22();
                    a.data.resize(200, 1);
                }
                _ => a.data.resize(200, 1),
            }
        }
        self.fail(call.0, call.1, err);
        self.e.w.accounts.insert(account, original);
    }
    fn reject_token_2022(&mut self, program_index: usize, accounts: &[(usize, bool)], call: (Vec<Meta>, Vec<u8>)) {
        let p = t22();
        self.e.w.accounts.insert(p, Stored { owner: key(1), lamports: 1, data: vec![] });
        let (mut m, d) = call.clone();
        m[program_index] = r(p);
        self.fail(m, d, Error::InvalidTokenProgram);
        for &(idx, is_mint) in accounts {
            let account = call.0[idx].key;
            self.reject_mutated(account, 0, call.clone(), Error::InvalidTokenProgram);
            self.reject_mutated(account, 1, call.clone(), Error::InvalidTokenProgram);
            self.reject_mutated(account, 2, call.clone(), if is_mint { Error::InvalidMint } else { Error::InvalidTokenAccount });
        }
    }
}

#[test]
fn token_2022_rejected_by_create_auction() {
    let t0 = T::base(1_000_000, 10_000_000);
    let mut t = t0;
    let call = t.create_call(300_000, 1_000_000, CD, RD);
    t.reject_token_2022(8, &[(5, false), (6, true), (7, true)], call.clone());
    t.ok(call.0, call.1);
    assert_eq!(t.e.next_id(), 2);
}

#[test]
fn token_2022_rejected_by_create_treasury_vault() {
    let mut t = T::new();
    let call = t.treasury_call(t.id, t.params());
    t.reject_token_2022(7, &[(5, false), (6, true)], call.clone());
    t.ok(call.0, call.1);
    assert_eq!(t.bal(t.tvault(t.id)), 500_000);
}

#[test]
fn token_2022_rejected_by_commit_bid() {
    let mut t = T::new();
    let id = t.id;
    let c = t.e.commitment(id, &A, 400_000, 77);
    let call = t.commit_call(id, A, c);
    t.reject_token_2022(7, &[(4, false), (5, false), (6, true)], call.clone());
    assert_eq!(t.bal(t.e.vault(id)), 0);
    t.ok(call.0, call.1);
    assert_eq!(t.bal(t.e.vault(id)), 1_000_000);
}

#[test]
fn token_2022_rejected_by_claim_and_treasury_payouts() {
    let mut t = T::locked();
    let id = t.id;
    t.commit(id, A, 400_000);
    t.e.w.now = CD;
    t.reveal(id, A, 400_000);
    t.clear(id);
    accept!(t, t.settle_call(id, A));
    for launch in [false, true] {
        let call = t.claim_call(id, A, launch);
        t.reject_token_2022(8, &[(if launch { 5 } else { 4 }, false), (6, false), (7, true)], call.clone());
        t.ok(call.0, call.1);
    }
    t.e.w.now = t.tv().cliff_ts;
    let spend = t.spend_call(AGENT, 10);
    t.reject_token_2022(5, &[(2, false), (3, false), (4, true)], spend.clone());
    t.ok(spend.0, spend.1);
    let withdraw = t.withdraw_call(CREATOR, 10);
    t.reject_token_2022(5, &[(2, false), (3, false), (4, true)], withdraw.clone());
    t.ok(withdraw.0, withdraw.1);
    assert_eq!(t.bal(t.tvault(id)), 499_980);
}

#[test]
fn fee_on_transfer_rolls_back_commit_and_claim() {
    let mut t = T::new();
    let id = t.id;
    let c = t.e.commitment(id, &A, 400_000, 77);
    t.e.w.fee_bps = 100;
    reject!(t, t.commit_call(id, A, c), Error::BalanceDeltaMismatch);
    t.e.w.fee_bps = 0;
    t.commit(id, A, 400_000);
    t.e.w.now = CD;
    t.reveal(id, A, 400_000);
    t.clear(id);
    accept!(t, t.settle_call(id, A));
    t.e.w.fee_bps = 100;
    reject!(t, t.claim_call(id, A, false), Error::BalanceDeltaMismatch);
    t.e.w.fee_bps = 0;
    accept!(t, t.claim_call(id, A, false));
}

// ---------- 8. Pause and cancellation ----------

#[test]
fn paused_config_blocks_creation_but_allows_cleared_withdrawals() {
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    reject!(t, (vec![s(ATTACKER), wr(t.e.config)], vec![1, 1]), Error::Unauthorized);
    t.pause();
    reject!(t, t.create_call(1_000, 1_000, CD, RD), Error::Paused);
    reject!(t, t.treasury_call(id, t.params()), Error::Paused);
    t.e.w.now = CD;
    t.reveal(id, A, 400_000);
    t.clear(id);
    t.settle_all(id);
    assert_eq!(t.bal(launch_of(A)), 300_000);
    assert_eq!(t.bal(usdc_of(A)), 9_600_000);
    assert!(Config::decode(&t.e.w.data(&t.e.config)).unwrap().paused_new);
}

#[test]
fn paused_config_allows_emergency_cancel_and_refunds() {
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    t.commit(id, B, 300_000);
    t.pause();
    let cancel_after = t.e.auction_state(id).cancel_after;
    t.e.w.now = cancel_after - 1;
    reject!(t, t.cancel_call(id), Error::CancelTooEarly);
    t.e.w.now = cancel_after;
    accept!(t, t.cancel_call(id));
    assert_eq!(t.e.auction_state(id).status, Status::Cancelled);
    t.settle_all(id);
    for u in [CREATOR, A, B] {
        assert_eq!(t.bal(usdc_of(u)), 10_000_000);
    }
    assert_eq!(t.bal(launch_of(CREATOR)), 1_000_000);
}

#[test]
fn cancelled_auction_rejects_activity_and_refunds_once() {
    let mut t = T::new();
    let id = t.id;
    t.commit(id, A, 400_000);
    t.commit(id, B, 300_000);
    t.e.w.now = CD;
    t.reveal(id, A, 400_000);
    t.e.w.now = t.e.auction_state(id).cancel_after;
    accept!(t, t.cancel_call(id));
    reject!(t, t.cancel_call(id), Error::WrongStatus);

    let c = t.e.commitment(id, &C, 100_000, 77);
    reject!(t, t.commit_call(id, C, c), Error::WrongStatus);
    reject!(t, t.reveal_call(id, B, 300_000, 77), Error::WrongStatus);
    reject!(t, t.clear_call(id), Error::WrongStatus);
    let p = Params { cliff: t.e.w.now + MIN_TREASURY_CLIFF_SECS, ..t.params() };
    reject!(t, t.treasury_call(id, p), Error::WrongStatus);

    t.settle_all(id);
    for u in [A, B] {
        assert_eq!(t.bal(usdc_of(u)), 10_000_000);
        assert_eq!(t.bal(launch_of(u)), 0);
        reject!(t, t.settle_call(id, u), Error::NotSettled);
        reject!(t, t.claim_call(id, u, false), Error::NothingToClaim);
    }
    assert_eq!(t.bal(launch_of(CREATOR)), 1_000_000);
    reject!(t, t.creator_call(id), Error::NotSettled);
}

// ---------- 9. Arithmetic boundaries ----------

#[test]
fn extreme_auction_parameters_fail_without_partial_state() {
    let mut t = T::base(1_000_000, 10_000_000);
    reject!(t, t.create_call(0, 1, CD, RD), Error::InvalidAmount);
    reject!(t, t.create_call(1, 0, CD, RD), Error::InvalidAmount);
    reject!(t, t.create_call(u64::MAX, 1, CD, RD), Error::InsufficientFunds);
    reject!(t, t.create_call(1, 1, CD, i64::MAX), Error::Overflow);
    reject!(t, t.create_call(1, 1, i64::MAX - 1, i64::MAX), Error::Overflow);
    reject!(t, t.create_call(1, 1, i64::MIN, RD), Error::InvalidDeadlines);
    reject!(t, t.create_call(1, 1, RD, CD), Error::InvalidDeadlines);

    let id = t.create(200_000, u64::MAX).unwrap();
    let c = t.e.commitment(id, &A, 1, 77);
    reject!(t, t.commit_call(id, A, c), Error::InsufficientFunds);

    let k = t.e.config;
    let mut cfg = Config::decode(&t.e.w.data(&k)).unwrap();
    cfg.next_id = u64::MAX;
    t.e.w.accounts.get_mut(&k).unwrap().data = cfg.encode();
    reject!(t, t.create_call(200_000, 1, CD, RD), Error::Overflow);
}

#[test]
fn maximum_bid_and_supply_clear_and_conserve_funds() {
    let mut t = T::with(u64::MAX, u64::MAX, u64::MAX, u64::MAX);
    let id = t.id;
    t.e.w.set_balance(&usdc_of(CREATOR), 0);
    t.commit(id, A, u64::MAX);
    t.e.w.now = CD;
    t.reveal(id, A, u64::MAX);
    t.clear(id);
    let a = t.e.auction_state(id);
    assert_eq!(a.sold, u64::MAX);
    assert_eq!(a.clearing_price, PRICE_SCALE as u64);
    assert_eq!(a.raised, u64::MAX);
    t.settle_all(id);
    assert_eq!(t.bal(usdc_of(A)), 0);
    assert_eq!(t.bal(usdc_of(CREATOR)), u64::MAX);
    assert_eq!(t.bal(launch_of(A)), u64::MAX);
    assert_eq!(t.bal(launch_of(CREATOR)), 0);
}

#[test]
fn demand_overflow_blocks_clearing_and_preserves_refunds() {
    let half = u64::MAX / 2;
    let mut t = T::with(u64::MAX, half, u64::MAX, half);
    let id = t.id;
    t.commit(id, A, 1);
    t.commit(id, B, 1);
    t.e.w.now = CD;
    t.reveal(id, A, 1);
    t.reveal(id, B, 1);

    // Inject an inconsistent bid where revealed amount exceeds escrowed balance
    // to exercise the defensive check, then restore the original state.
    let k = t.e.bid(id, &B);
    let original = t.e.w.data(&k);
    let mut b = t.bid(id, B);
    b.amount = half + 1;
    t.e.w.accounts.get_mut(&k).unwrap().data = b.encode();
    t.e.w.now = RD;
    reject!(t, t.clear_call(id), Error::InvalidReveal);
    assert_eq!(t.e.auction_state(id).status, Status::Open);
    t.e.w.accounts.get_mut(&k).unwrap().data = original;

    t.e.w.now = t.e.auction_state(id).cancel_after;
    accept!(t, t.cancel_call(id));
    t.settle_all(id);
    assert_eq!(t.bal(usdc_of(A)), half);
    assert_eq!(t.bal(usdc_of(B)), half);
    assert_eq!(t.bal(launch_of(CREATOR)), u64::MAX);
}

#[test]
fn aggregate_payment_overflow_is_rejected_atomically() {
    let half = u64::MAX / 2;
    let mut t = T::with(2, half, 2, half);
    let id = t.id;
    t.commit(id, A, half);
    t.commit(id, B, half);
    t.e.w.now = CD;
    t.reveal(id, A, half);
    t.reveal(id, B, half);

    // Defensive case: tampered bid state whose payments would exceed u64.
    let ka = t.e.bid(id, &A);
    let kb = t.e.bid(id, &B);
    let originals = (t.e.w.data(&ka), t.e.w.data(&kb));
    for k in [ka, kb] {
        let mut b = Bid::decode(&t.e.w.data(&k)).unwrap();
        b.amount = half + 1;
        b.escrowed = half + 1;
        t.e.w.accounts.get_mut(&k).unwrap().data = b.encode();
    }
    t.e.w.now = RD;
    reject!(t, t.clear_call(id), Error::Overflow);
    t.e.w.accounts.get_mut(&ka).unwrap().data = originals.0;
    t.e.w.accounts.get_mut(&kb).unwrap().data = originals.1;

    t.e.w.now = t.e.auction_state(id).cancel_after;
    accept!(t, t.cancel_call(id));
    t.settle_all(id);
    assert_eq!(t.bal(usdc_of(A)), half);
    assert_eq!(t.bal(usdc_of(B)), half);
}

#[test]
fn extreme_treasury_parameters_are_checked() {
    let mut t = T::new();
    let id = t.id;
    for duration in [0, -1, i64::MIN] {
        let p = Params { duration, ..t.params() };
        reject!(t, t.treasury_call(id, p), Error::InvalidEpochDuration);
    }
    reject!(t, t.treasury_call(id, Params { cap: 0, ..t.params() }), Error::InvalidCaps);
    reject!(t, t.treasury_call(id, Params { locked: 0, ..t.params() }), Error::InvalidAmount);
    reject!(t, t.treasury_call(id, Params { locked: u64::MAX, ..t.params() }), Error::Overflow);
    reject!(t, t.treasury_call(id, Params { locked: 700_001, ..t.params() }), Error::InvalidAmount);

    let saved = t.e.w.now;
    t.e.w.now = i64::MAX;
    reject!(t, t.treasury_call(id, Params { cliff: i64::MAX, ..t.params() }), Error::Overflow);
    t.e.w.now = -1;
    reject!(t, t.treasury_call(id, t.params()), Error::InvalidCliff);
    t.e.w.now = saved;

    let p = Params { cliff: i64::MAX, duration: i64::MAX, cap: u64::MAX, ..t.params() };
    t.lock(p);
    t.e.w.now = i64::MAX - 1;
    t.spend_fails(1, Error::CliffNotReached);
    t.e.w.now = i64::MAX;
    t.spend(500_000);
    assert_eq!(t.tv().current_epoch_index, 0);
    assert_eq!(t.tv().current_epoch_spent, 500_000);
    assert_eq!(t.bal(t.tvault(id)), 0);
    t.spend_fails(1, Error::InsufficientFunds);
    reject!(t, t.update_call(CREATOR, AGENT, 0), Error::InvalidCaps);
}

#[test]
fn treasury_counter_overflow_rejected_atomically() {
    let mut t = T::locked();
    t.e.w.now = t.tv().cliff_ts;
    let k = t.treasury(t.id);
    let mut tv = t.tv();
    tv.total_spent = u64::MAX;
    t.e.w.accounts.get_mut(&k).unwrap().data = tv.encode();
    t.spend_fails(1, Error::Overflow);
    reject!(t, t.withdraw_call(CREATOR, 1), Error::Overflow);

    tv.total_spent = 0;
    tv.current_epoch_spent = u64::MAX;
    tv.epoch_spend_cap = u64::MAX;
    t.e.w.accounts.get_mut(&k).unwrap().data = tv.encode();
    t.spend_fails(1, Error::Overflow);

    tv.current_epoch_spent = 0;
    tv.epoch_duration_secs = 0;
    t.e.w.accounts.get_mut(&k).unwrap().data = tv.encode();
    t.spend_fails(1, Error::InvalidEpochDuration);
}

#[test]
fn pro_rata_dust_returns_to_creator_and_cannot_be_claimed_twice() {
    // Three equal bids, each demanding 10 tokens; only 10 tokens are sold.
    let mut t = T::with(10, 100, 50, 1_000);
    let id = t.id;
    for u in [A, B, C] { t.commit(id, u, 10); }
    t.e.w.now = CD;
    for u in [A, B, C] { t.reveal(id, u, 10); }
    t.clear(id);
    let a = t.e.auction_state(id);
    let mut allocated = 0u64;
    let mut paid = 0u64;
    for u in [A, B, C] {
        let b = t.bid(id, u);
        assert_eq!(b.allocation, 3);
        assert_eq!(b.payment, 9);
        allocated += b.allocation;
        paid += b.payment;
    }
    assert_eq!((allocated, paid), (a.sold, a.raised));
    assert_eq!(a.clearing_price, (30 * PRICE_SCALE / 10) as u64);
    assert!(allocated <= a.sale_supply);
    assert!(paid <= 30);
    t.settle_all(id);
    assert_eq!(t.bal(launch_of(CREATOR)), 40 + 1);
    assert_eq!(t.bal(usdc_of(CREATOR)), 1_000 + 27);
    for u in [A, B, C] {
        assert_eq!(t.bal(usdc_of(u)), 991);
        reject!(t, t.claim_call(id, u, true), Error::NothingToClaim);
    }
}

#[test]
fn zero_allocation_dust_bids_receive_full_refunds() {
    let mut t = T::with(2, 100, 10, 1_000);
    let id = t.id;
    for u in [A, B, C] { t.commit(id, u, 100); }
    t.e.w.now = CD;
    for u in [A, B, C] { t.reveal(id, u, 100); }
    t.clear(id);
    assert_eq!(t.e.auction_state(id).sold, 0);
    t.settle_all(id);
    for u in [A, B, C] {
        assert_eq!(t.bal(usdc_of(u)), 1_000);
        assert_eq!(t.bal(launch_of(u)), 0);
    }
    assert_eq!(t.bal(launch_of(CREATOR)), 10);
}

#[test]
fn varied_clearing_scenarios_conserve_every_base_unit() {
    let scenarios: [(u64, u64, [u64; 3]); 6] = [
        (7, 101, [3, 5, 7]),
        (11, 1_000, [999, 500, 500]),
        (100, 37, [1, 2, 3]),
        (1, 1_000_000, [1_000_000, 999_999, 1]),
        (u64::MAX / 4, 9, [1, 1, 2]),
        (300_000_000_000, 5_000_000, [3_000_000, 1_000_000, 1_000_000]),
    ];
    for (sale, budget, bids) in scenarios {
        let total = sale.checked_mul(2).unwrap_or(u64::MAX);
        let mut t = T::with(sale, budget, total, budget);
        let id = t.id;
        t.e.w.set_balance(&usdc_of(CREATOR), 0);
        for (u, p) in [A, B, C].into_iter().zip(bids) { t.commit(id, u, p); }
        t.e.w.now = CD;
        for (u, p) in [A, B, C].into_iter().zip(bids) { t.reveal(id, u, p); }
        t.clear(id);
        let a = t.e.auction_state(id);
        let escrow = budget as u128 * 3;
        let total_demand: u128 = bids.iter().map(|&x| x as u128).sum();
        assert!(a.sold <= sale);
        assert!(a.raised as u128 <= total_demand);
        assert!(a.raised as u128 <= escrow);
        if a.sold == 0 {
            assert_eq!(a.clearing_price, 0);
        } else {
            assert_eq!(a.clearing_price as u128, (total_demand * PRICE_SCALE) / sale as u128);
        }
        let mut alloc = 0u128;
        let mut pay = 0u128;
        for u in [A, B, C] {
            let b = t.bid(id, u);
            assert!(b.payment <= b.amount);
            assert!(b.payment <= b.escrowed);
            if b.allocation == 0 {
                assert_eq!(b.payment, 0);
            } else {
                assert!(b.payment >= 1, "zero free tokens");
            }
            alloc += b.allocation as u128;
            pay += b.payment as u128;
        }
        assert_eq!(alloc, a.sold as u128);
        assert_eq!(pay, a.raised as u128);
        t.settle_all(id);
        let usdc: u128 = [CREATOR, A, B, C].iter().map(|u| t.bal(usdc_of(*u)) as u128).sum();
        let tokens: u128 = [CREATOR, A, B, C].iter().map(|u| t.bal(launch_of(*u)) as u128).sum();
        assert_eq!(usdc, escrow);
        assert_eq!(tokens, total as u128);
    }
}

// ---------- 10. On-chain hardening regression tests ----------

#[test]
fn create_auction_enforces_revoked_mint_and_freeze_authority_and_min_supply() {
    let mut t = T::base(1_000_000, 10_000_000);
    let mint = t.e.launch;

    // Active mint authority rejected directly at CreateAuction (Custom(51))
    t.e.w.mint_with_authorities(mint, 6, 1_000_000, Some(CREATOR), None);
    reject!(t, t.create_call(300_000, 1_000_000, CD, RD), Error::MintAuthorityNotRevoked);

    // Active freeze authority rejected directly at CreateAuction (Custom(53))
    t.e.w.mint_with_authorities(mint, 6, 1_000_000, None, Some(CREATOR));
    reject!(t, t.create_call(300_000, 1_000_000, CD, RD), Error::FreezeAuthorityNotRevoked);

    // Malformed non-zero freeze_authority_option also rejected
    t.e.w.mint_with_authorities(mint, 6, 1_000_000, None, None);
    t.e.w.accounts.get_mut(&mint).unwrap().data[46..50].copy_from_slice(&2u32.to_le_bytes());
    reject!(t, t.create_call(300_000, 1_000_000, CD, RD), Error::FreezeAuthorityNotRevoked);

    // Both authorities revoked, but < 20% supply rejected directly at CreateAuction (Custom(49))
    t.e.w.mint_with_authorities(mint, 6, 1_000_000, None, None);
    reject!(t, t.create_call(199_999, 1_000_000, CD, RD), Error::FairLaunchShareTooLow);

    // Exact 20.00% with both authorities revoked succeeds
    let id = t.create(200_000, 1_000_000).unwrap();
    assert_eq!(t.e.auction_state(id).sale_supply, 200_000);
}

#[test]
fn create_treasury_vault_rejects_active_freeze_authority() {
    let mut t = T::new();
    let id = t.id;
    let mint = t.e.launch;
    let p = Params { locked: 500_000, ..t.params() };
    for (flag, authority) in [(1u32, CREATOR), (1, ATTACKER), (1, ZERO_KEY), (2, CREATOR), (u32::MAX, CREATOR)] {
        let d = &mut t.e.w.accounts.get_mut(&mint).unwrap().data;
        d[46..50].copy_from_slice(&flag.to_le_bytes());
        d[50..82].copy_from_slice(&authority);
        reject!(t, t.treasury_call(id, p), Error::FreezeAuthorityNotRevoked);
    }
    t.e.w.accounts.get_mut(&mint).unwrap().data[46..82].fill(0);
    t.lock(p);
    assert_eq!(t.bal(t.tvault(id)), 500_000);
}

#[test]
fn uniform_clearing_single_bidder_receives_full_day1_supply() {
    // 1.50 USDC bid (2.00 USDC escrowed) on 300,000 tokens (6 decimals = 300_000_000_000 base units)
    let sale = 300_000_000_000u64;
    let total = 1_000_000_000_000u64;
    let mut t = T::with(sale, 2_000_000, total, 5_000_000);
    let id = t.id;
    t.e.w.set_balance(&usdc_of(CREATOR), 0);
    t.commit(id, A, 1_500_000);
    t.e.w.now = CD;
    t.reveal(id, A, 1_500_000);
    t.clear(id);
    let a = t.e.auction_state(id);
    assert_eq!(a.sold, sale);
    assert_eq!(a.raised, 1_500_000);
    assert_eq!(a.clearing_price, 5_000); // 1_500_000 * 1e9 / 300_000_000_000 = 5_000
    t.settle_all(id);
    assert_eq!(t.bal(launch_of(A)), sale);
    assert_eq!(t.bal(usdc_of(A)), 3_500_000); // 5_000_000 - 2_000_000 + 500_000 refund
    assert_eq!(t.bal(usdc_of(CREATOR)), 1_500_000);
    assert_eq!(t.bal(launch_of(CREATOR)), total - sale);
    assert_eq!(t.bal(t.e.vault(id)), 0);
    assert_eq!(t.bal(t.e.launch_vault(id)), 0);
}

#[test]
fn uniform_clearing_multi_bidder_pro_rata_and_dust_drain_prevented() {
    // 1. Alice bids 3 USDC, Bob bids 1 USDC on 300,000 tokens -> 75% / 25% exact uniform price
    let sale = 300_000_000_000u64;
    let total = 1_000_000_000_000u64;
    let mut t = T::with(sale, 5_000_000, total, 10_000_000);
    let id = t.id;
    t.e.w.set_balance(&usdc_of(CREATOR), 0);
    t.commit(id, A, 3_000_000);
    t.commit(id, B, 1_000_000);
    t.e.w.now = CD;
    t.reveal(id, A, 3_000_000);
    t.reveal(id, B, 1_000_000);
    t.clear(id);
    let a = t.e.auction_state(id);
    assert_eq!(a.sold, sale);
    assert_eq!(a.raised, 4_000_000);
    assert_eq!(a.clearing_price, 13_333);
    assert_eq!(t.bid(id, A).allocation, 225_000_000_000);
    assert_eq!(t.bid(id, A).payment, 3_000_000);
    assert_eq!(t.bid(id, B).allocation, 75_000_000_000);
    assert_eq!(t.bid(id, B).payment, 1_000_000);
    t.settle_all(id);
    assert_eq!(t.bal(launch_of(A)), 225_000_000_000);
    assert_eq!(t.bal(launch_of(B)), 75_000_000_000);
    assert_eq!(t.bal(usdc_of(CREATOR)), 4_000_000);

    // 2. Adversarial free-token dust-drain test: S = 1000, Alice bids 100, Bob bids 1.
    //    floor(9 * 101 / 1000) would be 0 (free tokens!), but ceiling division charges Bob 1.
    let mut t2 = T::with(1_000, 100, 2_000, 1_000);
    let id2 = t2.id;
    t2.e.w.set_balance(&usdc_of(CREATOR), 0);
    t2.commit(id2, A, 100);
    t2.commit(id2, B, 1);
    t2.e.w.now = CD;
    t2.reveal(id2, A, 100);
    t2.reveal(id2, B, 1);
    t2.clear(id2);
    assert_eq!(t2.bid(id2, B).allocation, 9);
    assert_eq!(t2.bid(id2, B).payment, 1, "ceiling division prevents 0-USDC free tokens");
    assert_eq!(t2.bid(id2, A).allocation, 990);
    assert_eq!(t2.bid(id2, A).payment, 100);
    assert_eq!(t2.e.auction_state(id2).sold, 999);
    assert_eq!(t2.e.auction_state(id2).raised, 101);
    t2.settle_all(id2);
    assert_eq!(t2.bal(launch_of(CREATOR)), 1_001); // 1000 unoffered + 1 unsold dust
    assert_eq!(t2.bal(usdc_of(CREATOR)), 101);

    // 3. 3 equal bidders splitting 100 base units -> 33 + 33 + 33 = 99, 1 unsold returned
    let mut t3 = T::with(100, 1_000_000, 200, 2_000_000);
    let id3 = t3.id;
    t3.e.w.set_balance(&usdc_of(CREATOR), 0);
    for u in [A, B, C] { t3.commit(id3, u, 1_000_000); }
    t3.e.w.now = CD;
    for u in [A, B, C] { t3.reveal(id3, u, 1_000_000); }
    t3.clear(id3);
    assert_eq!(t3.e.auction_state(id3).sold, 99);
    assert_eq!(t3.e.auction_state(id3).raised, 2_970_000);
    for u in [A, B, C] {
        assert_eq!(t3.bid(id3, u).allocation, 33);
        assert_eq!(t3.bid(id3, u).payment, 990_000);
    }
    t3.settle_all(id3);
    assert_eq!(t3.bal(launch_of(CREATOR)), 101);
    assert_eq!(t3.bal(usdc_of(CREATOR)), 2_970_000);
}

#[test]
fn clearing_price_u64_overflow_rejected_atomically_and_refunds_preserved() {
    // Extreme ratio (5 base units sold for ~3.4e18 USDC base units) overflows u64 clearing_price
    let mut t = T::with(5, u64::MAX / 8, 10, u64::MAX / 8);
    let id = t.id;
    t.commit(id, A, u64::MAX / 8);
    t.commit(id, B, u64::MAX / 16);
    t.e.w.now = CD;
    t.reveal(id, A, u64::MAX / 8);
    t.reveal(id, B, u64::MAX / 16);
    t.e.w.now = RD;
    reject!(t, t.clear_call(id), Error::Overflow);
    assert_eq!(t.e.auction_state(id).status, Status::Open);

    // Emergency cancel after grace period still returns 100% of escrowed funds
    t.e.w.now = t.e.auction_state(id).cancel_after;
    accept!(t, t.cancel_call(id));
    t.settle_all(id);
    assert_eq!(t.bal(usdc_of(A)), u64::MAX / 8);
    assert_eq!(t.bal(usdc_of(B)), u64::MAX / 8);
    assert_eq!(t.bal(launch_of(CREATOR)), 10);
}
