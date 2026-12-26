#![allow(dead_code)]
use std::collections::BTreeMap;

use ciphdocks_solana::codec::*;
use ciphdocks_solana::error::Error;
use ciphdocks_solana::pda::*;
use ciphdocks_solana::poseidon::{bid_commitment, fr_from_u64};
use ciphdocks_solana::processor::*;

pub type Key = [u8; 32];

#[derive(Clone)]
pub struct Stored {
    pub owner: Key,
    pub lamports: u64,
    pub data: Vec<u8>,
}

pub struct World {
    pub program_id: Key,
    pub now: i64,
    pub accounts: BTreeMap<Key, Stored>,
    /// Simulated fee skimmed by a malicious token program on each transfer (basis points).
    pub fee_bps: u64,
}

#[derive(Clone, Copy)]
pub struct Meta {
    pub key: Key,
    pub signer: bool,
    pub writable: bool,
}

pub fn s(key: Key) -> Meta { Meta { key, signer: true, writable: false } }
pub fn sw(key: Key) -> Meta { Meta { key, signer: true, writable: true } }
pub fn wr(key: Key) -> Meta { Meta { key, signer: false, writable: true } }
pub fn r(key: Key) -> Meta { Meta { key, signer: false, writable: false } }

pub fn key(n: u8) -> Key { [n; 32] }

impl World {
    pub fn new() -> Self {
        World { program_id: key(200), now: 1_000_000, accounts: BTreeMap::new(), fee_bps: 0 }
    }
    pub fn wallet(&mut self, k: Key) {
        self.accounts.insert(k, Stored { owner: SYSTEM_PROGRAM_ID, lamports: 1_000_000_000, data: vec![] });
    }
    pub fn mint(&mut self, k: Key, decimals: u8) {
        let mut d = vec![0u8; 82];
        d[44] = decimals;
        d[45] = 1;
        self.accounts.insert(k, Stored { owner: TOKEN_PROGRAM_ID, lamports: 1, data: d });
    }
    pub fn mint_with_authorities(
        &mut self,
        k: Key,
        decimals: u8,
        supply: u64,
        mint_authority: Option<Key>,
        freeze_authority: Option<Key>,
    ) {
        let mut d = vec![0u8; 82];
        if let Some(auth) = mint_authority {
            d[0..4].copy_from_slice(&1u32.to_le_bytes());
            d[4..36].copy_from_slice(&auth);
        }
        d[36..44].copy_from_slice(&supply.to_le_bytes());
        d[44] = decimals;
        d[45] = 1;
        if let Some(freeze) = freeze_authority {
            d[46..50].copy_from_slice(&1u32.to_le_bytes());
            d[50..82].copy_from_slice(&freeze);
        }
        self.accounts.insert(k, Stored { owner: TOKEN_PROGRAM_ID, lamports: 1, data: d });
    }
    pub fn mint_with_supply(&mut self, k: Key, decimals: u8, supply: u64, mint_authority: Option<Key>) {
        self.mint_with_authorities(k, decimals, supply, mint_authority, None);
    }
    pub fn token_account(&mut self, k: Key, mint: Key, owner: Key, amount: u64) {
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(&mint);
        d[32..64].copy_from_slice(&owner);
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1;
        self.accounts.insert(k, Stored { owner: TOKEN_PROGRAM_ID, lamports: 1, data: d });
    }
    pub fn programs(&mut self) {
        self.accounts.insert(TOKEN_PROGRAM_ID, Stored { owner: key(1), lamports: 1, data: vec![] });
        self.accounts.insert(SYSTEM_PROGRAM_ID, Stored { owner: key(1), lamports: 1, data: vec![] });
    }
    pub fn balance(&self, k: &Key) -> u64 {
        let a = &self.accounts[k];
        let mut b = [0u8; 8];
        b.copy_from_slice(&a.data[64..72]);
        u64::from_le_bytes(b)
    }
    pub fn set_balance(&mut self, k: &Key, v: u64) {
        self.accounts.get_mut(k).unwrap().data[64..72].copy_from_slice(&v.to_le_bytes());
    }
    pub fn data(&self, k: &Key) -> Vec<u8> {
        self.accounts.get(k).map(|a| a.data.clone()).unwrap_or_default()
    }

    /// Execute like the Solana runtime: load accounts, run logic, apply creates + transfers,
    /// verify deltas, commit only on success.
    pub fn exec(&mut self, metas: &[Meta], data: &[u8]) -> Result<Outcome, Error> {
        let mut loaded: Vec<AccountData> = Vec::new();
        for m in metas {
            let st = self.accounts.get(&m.key).cloned().unwrap_or(Stored { owner: SYSTEM_PROGRAM_ID, lamports: 0, data: vec![] });
            loaded.push(AccountData { key: m.key, owner: st.owner, is_signer: m.signer, is_writable: m.writable, lamports: st.lamports, data: st.data });
        }
        let snapshot = loaded.clone();
        let pid = self.program_id;
        let out = process(&pid, &mut loaded, data, self.now)?;
        for c in &out.creates {
            let idx = loaded.iter().position(|a| a.key == c.address).unwrap();
            if !loaded[0].is_signer || !loaded[0].is_writable {
                return Err(Error::NotSigner);
            }
            let acct = &mut loaded[idx];
            if let Some((mint, owner)) = c.token_account_for {
                let mut d = vec![0u8; 165];
                d[0..32].copy_from_slice(&mint);
                d[32..64].copy_from_slice(&owner);
                d[108] = 1;
                acct.data = d;
                acct.owner = TOKEN_PROGRAM_ID;
            } else {
                // process() already wrote the program state; only fix size/owner.
                acct.data.resize(c.space, 0);
                acct.owner = pid;
            }
        }
        let mut before = Vec::new();
        for t in &out.transfers {
            for k in [t.source, t.destination] {
                if !before.iter().any(|(x, _)| *x == k) {
                    let a = loaded.iter().find(|a| a.key == k).ok_or(Error::MissingAccount)?;
                    let ta = parse_token_account(a)?;
                    before.push((k, ta.amount));
                }
            }
            match &t.authority {
                TransferAuth::OwnerSigner(o) => {
                    let src = loaded.iter().find(|a| a.key == t.source).unwrap();
                    let ta = parse_token_account(src)?;
                    if ta.owner != *o { return Err(Error::Unauthorized); }
                    let signer_ok = loaded.iter().any(|a| a.key == *o && a.is_signer);
                    if !signer_ok { return Err(Error::NotSigner); }
                }
                TransferAuth::Pda { seeds, bump } => {
                    let refs: Vec<&[u8]> = seeds.iter().map(|s| s.as_slice()).collect();
                    let b = [*bump];
                    let mut all = refs.clone();
                    all.push(&b);
                    let expected = create_program_address(&all, &pid).ok_or(Error::InvalidPda)?;
                    let src = loaded.iter().find(|a| a.key == t.source).unwrap();
                    if parse_token_account(src)?.owner != expected { return Err(Error::Unauthorized); }
                }
            }
            let si = loaded.iter().position(|a| a.key == t.source).unwrap();
            let di = loaded.iter().position(|a| a.key == t.destination).unwrap();
            let sa = parse_token_account(&loaded[si])?.amount;
            let da = parse_token_account(&loaded[di])?.amount;
            if sa < t.amount { return Err(Error::InsufficientFunds); }
            set_token_amount(&mut loaded[si], sa - t.amount);
            let credited = t.amount - t.amount * self.fee_bps / 10_000;
            set_token_amount(&mut loaded[di], da + credited);
        }
        for lt in &out.lamport_transfers {
            let fi = loaded.iter().position(|a| a.key == lt.from).ok_or(Error::MissingAccount)?;
            let ti = loaded.iter().position(|a| a.key == lt.to).ok_or(Error::MissingAccount)?;
            if !loaded[fi].is_signer { return Err(Error::NotSigner); }
            if !loaded[fi].is_writable || !loaded[ti].is_writable { return Err(Error::NotWritable); }
            if loaded[fi].lamports < lt.amount { return Err(Error::InsufficientFunds); }
            loaded[fi].lamports -= lt.amount;
            loaded[ti].lamports = loaded[ti].lamports.checked_add(lt.amount).ok_or(Error::Overflow)?;
        }
        let mut after = Vec::new();
        for (k, _) in &before {
            let a = loaded.iter().find(|a| a.key == *k).unwrap();
            after.push((*k, parse_token_account(a)?.amount));
        }
        verify_deltas(&before, &after, &out.transfers)?;
        for (i, a) in loaded.iter().enumerate() {
            if a.data != snapshot[i].data && !a.is_writable && !out.creates.iter().any(|c| c.address == a.key) {
                return Err(Error::NotWritable);
            }
        }
        for a in loaded {
            self.accounts.insert(a.key, Stored { owner: a.owner, lamports: a.lamports, data: a.data });
        }
        Ok(out)
    }
}

fn ix(tag: u8) -> Vec<u8> { vec![tag] }

pub struct Env {
    pub w: World,
    pub config: Key,
    pub pause_auth: Key,
    pub usdc: Key,
    pub launch: Key,
}

impl Env {
    pub fn setup() -> Self {
        let mut w = World::new();
        w.programs();
        let usdc = circle_devnet_usdc_mint();
        w.mint(usdc, 6);
        let launch = key(150);
        w.mint_with_supply(launch, 6, 1_000, None);
        let pause_auth = key(10);
        w.wallet(pause_auth);
        let (config, _) = config_pda(&w.program_id);
        let mut e = Env { w, config, pause_auth, usdc, launch };
        let mut d = ix(0);
        d.extend_from_slice(&pause_auth);
        e.w.exec(&[sw(pause_auth), wr(config), r(usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)], &d).unwrap();
        e
    }

    pub fn user_usdc(&mut self, user: Key, ata: Key, amount: u64) {
        self.w.wallet(user);
        self.w.token_account(ata, self.usdc, user, amount);
    }

    pub fn pause(&mut self, who: Key, paused: bool) -> Result<Outcome, Error> {
        self.w.exec(&[s(who), wr(self.config)], &[1, if paused { 1 } else { 0 }])
    }

    pub fn auction(&self, id: u64) -> Key { auction_pda(&self.w.program_id, id).0 }
    pub fn vault(&self, id: u64) -> Key { vault_pda(&self.w.program_id, id).0 }
    pub fn launch_vault(&self, id: u64) -> Key { launch_vault_pda(&self.w.program_id, id).0 }
    pub fn bid(&self, id: u64, bidder: &Key) -> Key { bid_pda(&self.w.program_id, id, bidder).0 }
    pub fn credit(&self, id: u64, owner: &Key, mint: &Key) -> Key { credit_pda(&self.w.program_id, id, owner, mint).0 }

    pub fn create_forward(&mut self, seller: Key, seller_launch_ata: Key, supply: u64, max_budget: u64, cd: i64, rd: i64) -> Result<u64, Error> {
        let id = self.next_id();
        let mut d = ix(2);
        d.extend_from_slice(&supply.to_le_bytes());
        d.extend_from_slice(&max_budget.to_le_bytes());
        d.extend_from_slice(&cd.to_le_bytes());
        d.extend_from_slice(&rd.to_le_bytes());
        let m = [sw(seller), wr(self.config), wr(self.auction(id)), wr(self.vault(id)), wr(self.launch_vault(id)), wr(seller_launch_ata), r(self.launch), r(self.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
        self.w.exec(&m, &d)?;
        Ok(id)
    }

    pub fn create_reverse(&mut self, poster: Key, poster_ata: Key, max_budget: u64, cd: i64, rd: i64) -> Result<u64, Error> {
        let id = self.next_id();
        let mut d = ix(3);
        d.extend_from_slice(&max_budget.to_le_bytes());
        d.extend_from_slice(&cd.to_le_bytes());
        d.extend_from_slice(&rd.to_le_bytes());
        let m = [sw(poster), wr(self.config), wr(self.auction(id)), wr(self.vault(id)), wr(poster_ata), r(self.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
        self.w.exec(&m, &d)?;
        Ok(id)
    }

    pub fn next_id(&self) -> u64 {
        Config::decode(&self.w.data(&self.config)).unwrap().next_id
    }

    pub fn commitment(&self, id: u64, bidder: &Key, amount: u64, salt: u64) -> [u8; 32] {
        bid_commitment(900, &self.w.program_id, id, bidder, amount, &fr_from_u64(salt)).unwrap()
    }

    pub fn commit_with(&mut self, id: u64, bidder: Key, bidder_ata: Key, commitment: [u8; 32], metas_override: Option<Vec<Meta>>) -> Result<Outcome, Error> {
        let mut d = ix(4);
        d.extend_from_slice(&id.to_le_bytes());
        d.extend_from_slice(&commitment);
        let m = metas_override.unwrap_or_else(|| vec![sw(bidder), r(self.config), wr(self.auction(id)), wr(self.bid(id, &bidder)), wr(self.vault(id)), wr(bidder_ata), r(self.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)]);
        self.w.exec(&m, &d)
    }

    pub fn commit(&mut self, id: u64, bidder: Key, bidder_ata: Key, amount: u64, salt: u64) -> Result<Outcome, Error> {
        let c = self.commitment(id, &bidder, amount, salt);
        self.commit_with(id, bidder, bidder_ata, c, None)
    }

    pub fn reveal(&mut self, id: u64, bidder: Key, amount: u64, salt_bytes: [u8; 32]) -> Result<Outcome, Error> {
        let mut d = ix(5);
        d.extend_from_slice(&id.to_le_bytes());
        d.extend_from_slice(&amount.to_le_bytes());
        d.extend_from_slice(&salt_bytes);
        self.w.exec(&[s(bidder), r(self.config), r(self.auction(id)), wr(self.bid(id, &bidder))], &d)
    }

    pub fn auction_state(&self, id: u64) -> Auction {
        Auction::decode(&self.w.data(&self.auction(id))).unwrap()
    }

    pub fn clear(&mut self, id: u64) -> Result<Outcome, Error> {
        let a = self.auction_state(id);
        let mut m = vec![s(self.pause_auth), r(self.config), wr(self.auction(id)), r(self.vault(id)), r(self.launch_vault(id))];
        for j in 0..a.bidder_count as usize {
            m.push(wr(self.bid(id, &a.bidders[j])));
        }
        let mut d = ix(6);
        d.extend_from_slice(&id.to_le_bytes());
        self.w.exec(&m, &d)
    }

    pub fn cancel(&mut self, id: u64) -> Result<Outcome, Error> {
        let mut d = ix(7);
        d.extend_from_slice(&id.to_le_bytes());
        self.w.exec(&[s(self.pause_auth), r(self.config), wr(self.auction(id))], &d)
    }

    pub fn settle_bid(&mut self, id: u64, bidder: Key) -> Result<Outcome, Error> {
        let mut d = ix(8);
        d.extend_from_slice(&id.to_le_bytes());
        let m = [sw(bidder), r(self.config), r(self.auction(id)), wr(self.bid(id, &bidder)), wr(self.credit(id, &bidder, &self.usdc)), wr(self.credit(id, &bidder, &self.launch)), r(SYSTEM_PROGRAM_ID)];
        self.w.exec(&m, &d)
    }

    pub fn settle_creator(&mut self, id: u64, creator: Key) -> Result<Outcome, Error> {
        let mut d = ix(16);
        d.extend_from_slice(&id.to_le_bytes());
        let m = [sw(creator), r(self.config), wr(self.auction(id)), wr(self.credit(id, &creator, &self.usdc)), wr(self.credit(id, &creator, &self.launch)), r(SYSTEM_PROGRAM_ID)];
        self.w.exec(&m, &d)
    }

    pub fn claim(&mut self, id: u64, owner: Key, mint: Key, dest: Key) -> Result<Outcome, Error> {
        let credit = self.credit(id, &owner, &mint);
        self.claim_with(id, owner, mint, dest, credit, true)
    }

    pub fn claim_with(&mut self, id: u64, owner: Key, mint: Key, dest: Key, credit: Key, signer: bool) -> Result<Outcome, Error> {
        let mut d = ix(9);
        d.extend_from_slice(&id.to_le_bytes());
        let o = if signer { s(owner) } else { r(owner) };
        let m = [o, r(self.config), r(self.auction(id)), wr(credit), wr(self.vault(id)), wr(self.launch_vault(id)), wr(dest), r(mint), r(TOKEN_PROGRAM_ID)];
        self.w.exec(&m, &d)
    }

    pub fn credit_amount(&self, id: u64, owner: &Key, mint: &Key) -> u64 {
        let d = self.w.data(&self.credit(id, owner, mint));
        if d.is_empty() { 0 } else { Credit::decode(&d).map(|c| c.amount).unwrap_or(0) }
    }
}

pub fn salt(v: u64) -> [u8; 32] { fr_from_u64(v) }
