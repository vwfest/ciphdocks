mod common;
use common::*;
use ciphdocks_solana::codec::*;
use ciphdocks_solana::error::Error;
use ciphdocks_solana::pda::*;
use ciphdocks_solana::processor::*;

struct Ag {
    e: Env,
    owner: Key,
    authority: Key,
    agent: Key,
    vault: Key,
    dest: Key,
}

fn setup_agent(per_call: u64, daily: u64, funded: u64) -> Ag {
    let mut e = Env::setup();
    let owner = key(80);
    let authority = key(81);
    e.w.wallet(owner);
    e.w.wallet(authority);
    let (agent, _) = agent_pda(&e.w.program_id, &owner);
    let (vault, _) = agent_vault_pda(&e.w.program_id, &agent);
    let mut d = vec![10u8];
    d.extend_from_slice(&authority);
    d.extend_from_slice(&per_call.to_le_bytes());
    d.extend_from_slice(&daily.to_le_bytes());
    e.w.exec(&[sw(owner), wr(agent), wr(vault), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)], &d).unwrap();
    e.w.set_balance(&vault, funded);
    let dest_owner = key(82);
    let dest = key(83);
    e.w.wallet(dest_owner);
    e.w.token_account(dest, e.usdc, dest_owner, 0);
    Ag { e, owner, authority, agent, vault, dest }
}

impl Ag {
    fn state(&self) -> Agent { Agent::decode(&self.e.w.data(&self.agent)).unwrap() }
    fn spend_as(&mut self, signer: Key, signed: bool, amount: u64, nonce: u64, policy: [u8; 32], dest: Key, vault: Key, mint: Key, tp: Key) -> Result<Outcome, Error> {
        let mut d = vec![11u8];
        d.extend_from_slice(&amount.to_le_bytes());
        d.extend_from_slice(&nonce.to_le_bytes());
        d.extend_from_slice(&policy);
        let sg = if signed { s(signer) } else { r(signer) };
        self.e.w.exec(&[sg, wr(self.agent), wr(vault), wr(dest), r(mint), r(tp)], &d)
    }
    fn spend(&mut self, amount: u64, nonce: u64) -> Result<Outcome, Error> {
        let (a, d, v, m) = (self.authority, self.dest, self.vault, self.e.usdc);
        self.spend_as(a, true, amount, nonce, [0u8; 32], d, v, m, TOKEN_PROGRAM_ID)
    }
    fn rotate(&mut self, signer: Key, new: Key) -> Result<Outcome, Error> {
        let mut d = vec![12u8];
        d.extend_from_slice(&new);
        self.e.w.exec(&[s(signer), wr(self.agent)], &d)
    }
    fn set_caps(&mut self, signer: Key, per_call: u64, daily: u64) -> Result<Outcome, Error> {
        let mut d = vec![13u8];
        d.extend_from_slice(&per_call.to_le_bytes());
        d.extend_from_slice(&daily.to_le_bytes());
        self.e.w.exec(&[s(signer), wr(self.agent)], &d)
    }
    fn set_pq(&mut self, signer: Key, policy: [u8; 32], required: bool) -> Result<Outcome, Error> {
        let mut d = vec![14u8];
        d.extend_from_slice(&policy);
        d.push(if required { 1 } else { 0 });
        self.e.w.exec(&[s(signer), wr(self.agent)], &d)
    }
    fn owner_withdraw(&mut self, signer: Key, amount: u64) -> Result<Outcome, Error> {
        let mut d = vec![15u8];
        d.extend_from_slice(&amount.to_le_bytes());
        let (a, v, dst, m) = (self.agent, self.vault, self.dest, self.e.usdc);
        self.e.w.exec(&[s(signer), r(a), wr(v), wr(dst), r(m), r(TOKEN_PROGRAM_ID)], &d)
    }
}

#[test]
fn spend_within_caps_transfers_usdc_and_advances_nonce() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    g.spend(400_000, 0).unwrap();
    assert_eq!(g.e.w.balance(&g.dest), 400_000);
    assert_eq!(g.state().nonce, 1);
    assert_eq!(g.state().total_spent, 400_000);
}

#[test]
fn exploit_per_call_cap_overflow_rejected() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    assert_eq!(g.spend(1_000_001, 0), Err(Error::PerCallCapExceeded));
    assert_eq!(g.spend(u64::MAX, 0), Err(Error::PerCallCapExceeded));
    assert_eq!(g.spend(0, 0), Err(Error::InvalidAmount));
    assert_eq!(g.e.w.balance(&g.dest), 0);
    assert_eq!(g.state().nonce, 0, "failed spend must not consume nonce");
}

#[test]
fn daily_cap_is_rolling_24h_with_conservative_25h_window() {
    let mut g = setup_agent(1_000_000, 2_000_000, 100_000_000);
    g.spend(1_000_000, 0).unwrap();
    g.spend(1_000_000, 1).unwrap();
    assert_eq!(g.spend(1, 2), Err(Error::DailyCapExceeded));
    let t0 = g.e.w.now;
    // 24h later the first hour bucket is still inside the conservative 25-hour window
    g.e.w.now = t0 + 24 * 3600;
    assert_eq!(g.spend(1, 2), Err(Error::DailyCapExceeded));
    // after 25 hours the window has fully rolled off
    g.e.w.now = t0 + 25 * 3600;
    g.spend(1_000_000, 2).unwrap();
    g.spend(1_000_000, 3).unwrap();
    assert_eq!(g.spend(1, 4), Err(Error::DailyCapExceeded));
}

#[test]
fn exploit_tiny_spend_spam_stays_bounded() {
    let mut g = setup_agent(1_000_000, 5_000_000, 100_000_000);
    for i in 0..500u64 {
        g.e.w.now += 60;
        let _ = g.spend(10_000, i);
    }
    assert_eq!(g.e.w.data(&g.agent).len(), AGENT_LEN, "storage is fixed size");
    assert!(g.state().total_spent <= 5_000_000 * 10, "spend stays bounded by rolling caps");
}

#[test]
fn exploit_replay_nonce_reuse_rejected() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    g.spend(100, 0).unwrap();
    assert_eq!(g.spend(100, 0), Err(Error::InvalidNonce));
    assert_eq!(g.spend(100, 2), Err(Error::InvalidNonce));
    assert_eq!(g.spend(100, u64::MAX), Err(Error::InvalidNonce));
    g.spend(100, 1).unwrap();
    // rotation does not reset the nonce, so pre-rotation spends cannot be replayed
    g.rotate(g.authority, key(84)).unwrap();
    g.e.w.wallet(key(84));
    let (d, v, m) = (g.dest, g.vault, g.e.usdc);
    assert_eq!(g.spend_as(key(84), true, 100, 1, [0u8; 32], d, v, m, TOKEN_PROGRAM_ID), Err(Error::InvalidNonce));
    g.spend_as(key(84), true, 100, 2, [0u8; 32], d, v, m, TOKEN_PROGRAM_ID).unwrap();
}

#[test]
fn exploit_unauthorized_key_rotation_rejected() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    let attacker = key(90);
    g.e.w.wallet(attacker);
    assert_eq!(g.rotate(attacker, attacker), Err(Error::Unauthorized));
    // owner is not the agent authority unless configured so
    assert_eq!(g.rotate(g.owner, attacker), Err(Error::Unauthorized));
    assert_eq!(g.rotate(g.authority, [0u8; 32]), Err(Error::InvalidKey));
    assert_eq!(g.rotate(g.authority, g.authority), Err(Error::InvalidKey));
    g.rotate(g.authority, key(84)).unwrap();
    assert_eq!(g.state().rotation_count, 1);
    // old authority can no longer spend or rotate
    assert_eq!(g.spend(100, 0), Err(Error::Unauthorized));
    assert_eq!(g.rotate(g.authority, attacker), Err(Error::Unauthorized));
}

#[test]
fn exploit_missing_authority_signature_rejected() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    let (a, d, v, m) = (g.authority, g.dest, g.vault, g.e.usdc);
    assert_eq!(g.spend_as(a, false, 100, 0, [0u8; 32], d, v, m, TOKEN_PROGRAM_ID), Err(Error::NotSigner));
}

#[test]
fn exploit_agent_cannot_raise_its_own_caps() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    assert_eq!(g.set_caps(g.authority, u64::MAX, u64::MAX), Err(Error::Unauthorized));
    assert_eq!(g.set_caps(g.owner, 0, 5), Err(Error::InvalidCaps));
    assert_eq!(g.set_caps(g.owner, 10, 5), Err(Error::InvalidCaps));
    g.set_caps(g.owner, 2_000_000, 5_000_000).unwrap();
    assert_eq!(g.state().per_call_cap, 2_000_000);
}

#[test]
fn exploit_agent_pda_spoof_and_wrong_owner_rejected() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    // fake agent account with copied bytes but wrong address
    let fake = key(95);
    g.e.w.accounts.insert(fake, Stored { owner: g.e.w.program_id, lamports: 1, data: g.e.w.data(&g.agent) });
    let mut d = vec![11u8];
    d.extend_from_slice(&100u64.to_le_bytes());
    d.extend_from_slice(&0u64.to_le_bytes());
    d.extend_from_slice(&[0u8; 32]);
    let (a, dst, v, m) = (g.authority, g.dest, g.vault, g.e.usdc);
    assert_eq!(g.e.w.exec(&[s(a), wr(fake), wr(v), wr(dst), r(m), r(TOKEN_PROGRAM_ID)], &d), Err(Error::InvalidPda));
    // agent account owned by another program
    let agent = g.agent;
    g.e.w.accounts.get_mut(&agent).unwrap().owner = key(123);
    assert_eq!(g.spend(100, 0), Err(Error::WrongOwner));
}

#[test]
fn exploit_substituted_agent_vault_or_mint_or_token_program_rejected() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    let (a, d, v, m) = (g.authority, g.dest, g.vault, g.e.usdc);
    // destination passed as vault (would be a self-transfer no-op)
    assert_eq!(g.spend_as(a, true, 100, 0, [0u8; 32], d, d, m, TOKEN_PROGRAM_ID), Err(Error::InvalidPda));
    // fake mint
    let fake_mint = key(151);
    g.e.w.mint(fake_mint, 6);
    assert_eq!(g.spend_as(a, true, 100, 0, [0u8; 32], d, v, fake_mint, TOKEN_PROGRAM_ID), Err(Error::InvalidMint));
    // token-2022 program
    let t22 = base58_pubkey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").unwrap();
    assert_eq!(g.spend_as(a, true, 100, 0, [0u8; 32], d, v, m, t22), Err(Error::InvalidTokenProgram));
    // destination of wrong mint
    let wrong_dest = key(96);
    g.e.w.token_account(wrong_dest, fake_mint, key(82), 0);
    assert_eq!(g.spend_as(a, true, 100, 0, [0u8; 32], wrong_dest, v, m, TOKEN_PROGRAM_ID), Err(Error::InvalidMint));
}

#[test]
fn exploit_self_spend_to_agent_owned_account_rejected() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    let self_ata = key(97);
    g.e.w.token_account(self_ata, g.e.usdc, g.agent, 0);
    let (a, v, m) = (g.authority, g.vault, g.e.usdc);
    assert_eq!(g.spend_as(a, true, 100, 0, [0u8; 32], self_ata, v, m, TOKEN_PROGRAM_ID), Err(Error::InvalidAmount));
}

#[test]
fn post_quantum_policy_hook_enforced_when_required() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    let policy = [7u8; 32];
    assert_eq!(g.set_pq(g.authority, policy, true), Err(Error::Unauthorized));
    assert_eq!(g.set_pq(g.owner, [0u8; 32], true), Err(Error::InvalidKey));
    g.set_pq(g.owner, policy, true).unwrap();
    let (a, d, v, m) = (g.authority, g.dest, g.vault, g.e.usdc);
    assert_eq!(g.spend_as(a, true, 100, 0, [0u8; 32], d, v, m, TOKEN_PROGRAM_ID), Err(Error::PqPolicyMismatch));
    assert_eq!(g.spend_as(a, true, 100, 0, [8u8; 32], d, v, m, TOKEN_PROGRAM_ID), Err(Error::PqPolicyMismatch));
    g.spend_as(a, true, 100, 0, policy, d, v, m, TOKEN_PROGRAM_ID).unwrap();
}

#[test]
fn owner_withdraw_is_uncapped_but_owner_only() {
    let mut g = setup_agent(1_000_000, 5_000_000, 10_000_000);
    assert_eq!(g.owner_withdraw(g.authority, 9_000_000), Err(Error::Unauthorized));
    assert_eq!(g.owner_withdraw(g.owner, 0), Err(Error::InvalidAmount));
    assert_eq!(g.owner_withdraw(g.owner, 10_000_001), Err(Error::InsufficientFunds));
    g.owner_withdraw(g.owner, 9_000_000).unwrap();
    assert_eq!(g.e.w.balance(&g.dest), 9_000_000);
    assert_eq!(g.state().total_spent, 0, "owner withdrawal is not an agent spend");
}

#[test]
fn init_agent_rejects_bad_caps_and_reinit() {
    let mut e = Env::setup();
    let owner = key(80);
    e.w.wallet(owner);
    let (agent, _) = agent_pda(&e.w.program_id, &owner);
    let (vault, _) = agent_vault_pda(&e.w.program_id, &agent);
    let mk = |auth: Key, pc: u64, dc: u64| {
        let mut d = vec![10u8];
        d.extend_from_slice(&auth);
        d.extend_from_slice(&pc.to_le_bytes());
        d.extend_from_slice(&dc.to_le_bytes());
        d
    };
    let m = [sw(owner), wr(agent), wr(vault), r(e.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
    assert_eq!(e.w.exec(&m, &mk(key(81), 0, 5)), Err(Error::InvalidCaps));
    assert_eq!(e.w.exec(&m, &mk(key(81), 6, 5)), Err(Error::InvalidCaps));
    assert_eq!(e.w.exec(&m, &mk([0u8; 32], 1, 5)), Err(Error::InvalidKey));
    e.w.exec(&m, &mk(key(81), 1, 5)).unwrap();
    assert_eq!(e.w.exec(&m, &mk(key(90), 1, 5)), Err(Error::AccountAlreadyInUse));
}
