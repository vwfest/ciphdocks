mod common;

use ciphdocks_solana::codec::*;
use ciphdocks_solana::error::Error;
use ciphdocks_solana::pda::*;
use ciphdocks_solana::poseidon::bid_commitment;
use ciphdocks_solana::processor::*;
use common::*;

const CD: i64 = 1_001_000;
const RD: i64 = 1_002_000;
const CLIFF: i64 = 1_000_000 + MIN_TREASURY_CLIFF_SECS + 120;

fn enc_u64(v: u64) -> [u8; 8] { v.to_le_bytes() }
fn enc_i64(v: i64) -> [u8; 8] { v.to_le_bytes() }
fn enc_u16(v: u16) -> [u8; 2] { v.to_le_bytes() }

fn ix_init(pause_auth: Key) -> Vec<u8> {
    let mut d = vec![0u8];
    d.extend_from_slice(&pause_auth);
    d
}

#[allow(clippy::too_many_arguments)]
fn ix_create_atomic_with_lp(
    sale_supply: u64,
    max_budget: u64,
    commit_deadline: i64,
    reveal_deadline: i64,
    locked_amount: u64,
    cliff_ts: i64,
    agent_spender: Key,
    epoch_duration_secs: i64,
    epoch_spend_cap: u64,
    min_raise_quote_amount: u64,
    lp_reserve_amount: u64,
    lp_quote_bps: u16,
) -> Vec<u8> {
    let mut d = vec![22u8];
    d.extend_from_slice(&enc_u64(sale_supply));
    d.extend_from_slice(&enc_u64(max_budget));
    d.extend_from_slice(&enc_i64(commit_deadline));
    d.extend_from_slice(&enc_i64(reveal_deadline));
    d.extend_from_slice(&enc_u64(locked_amount));
    d.extend_from_slice(&enc_i64(cliff_ts));
    d.extend_from_slice(&agent_spender);
    d.extend_from_slice(&enc_i64(epoch_duration_secs));
    d.extend_from_slice(&enc_u64(epoch_spend_cap));
    d.extend_from_slice(&enc_u64(min_raise_quote_amount));
    d.extend_from_slice(&enc_u64(lp_reserve_amount));
    d.extend_from_slice(&enc_u16(lp_quote_bps));
    d
}

fn ix_commit(id: u64, commitment: [u8; 32]) -> Vec<u8> {
    let mut d = vec![4u8];
    d.extend_from_slice(&enc_u64(id));
    d.extend_from_slice(&commitment);
    d
}

fn ix_reveal(id: u64, amount: u64, salt: [u8; 32]) -> Vec<u8> {
    let mut d = vec![5u8];
    d.extend_from_slice(&enc_u64(id));
    d.extend_from_slice(&enc_u64(amount));
    d.extend_from_slice(&salt);
    d
}

fn ix_clear(id: u64) -> Vec<u8> {
    let mut d = vec![6u8];
    d.extend_from_slice(&enc_u64(id));
    d
}

fn ix_settle_bid(id: u64) -> Vec<u8> {
    let mut d = vec![8u8];
    d.extend_from_slice(&enc_u64(id));
    d
}

fn ix_settle_creator(id: u64) -> Vec<u8> {
    let mut d = vec![16u8];
    d.extend_from_slice(&enc_u64(id));
    d
}

fn ix_claim(id: u64) -> Vec<u8> {
    let mut d = vec![9u8];
    d.extend_from_slice(&enc_u64(id));
    d
}

fn ix_seed_lp(id: u64, fund_lamports: u64) -> Vec<u8> {
    let mut d = vec![23u8];
    d.extend_from_slice(&enc_u64(id));
    d.extend_from_slice(&enc_u64(fund_lamports));
    d
}

fn ix_reclaim_lp(id: u64) -> Vec<u8> {
    let mut d = vec![24u8];
    d.extend_from_slice(&enc_u64(id));
    d
}

struct Env {
    w: World,
    config: Key,
    usdc: Key,
    launch: Key,
    seller: Key,
    seller_launch_ata: Key,
    seller_usdc_ata: Key,
    agent: Key,
    crank: Key,
}

impl Env {
    fn new(launch_mint: Key, usdc_mint: Key, total_supply: u64) -> Self {
        let mut w = World::new();
        w.programs();
        let pid = w.program_id;
        let (config, _) = config_pda(&pid);
        let payer = key(10);
        let pause_auth = key(11);
        let seller = key(12);
        let seller_launch_ata = key(13);
        let seller_usdc_ata = key(14);
        let agent = key(15);
        let crank = key(16);

        w.wallet(payer);
        w.wallet(seller);
        w.wallet(crank);
        w.accounts.get_mut(&crank).unwrap().lamports = 5_000_000_000;
        w.mint(usdc_mint, USDC_DECIMALS);
        w.mint_with_authorities(launch_mint, 6, total_supply, None, None);
        w.token_account(seller_launch_ata, launch_mint, seller, total_supply);
        w.token_account(seller_usdc_ata, usdc_mint, seller, 0);

        w.accounts.insert(raydium_cpmm_devnet_program_id(), Stored { owner: key(1), lamports: 1, data: vec![] });
        w.accounts.insert(associated_token_program_id(), Stored { owner: key(1), lamports: 1, data: vec![] });
        w.accounts.insert(sysvar_rent_id(), Stored { owner: key(1), lamports: 1, data: vec![] });

        w.exec(
            &[sw(payer), wr(config), r(usdc_mint), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
            &ix_init(pause_auth),
        )
        .unwrap();

        Env { w, config, usdc: usdc_mint, launch: launch_mint, seller, seller_launch_ata, seller_usdc_ata, agent, crank }
    }

    fn create_atomic_with_lp(
        &mut self,
        sale_supply: u64,
        max_budget: u64,
        locked_amount: u64,
        min_raise: u64,
        lp_reserve_amount: u64,
        lp_quote_bps: u16,
    ) -> Result<u64, Error> {
        let id = Config::decode(&self.w.data(&self.config)).unwrap().next_id;
        let pid = self.w.program_id;
        let (auction, _) = auction_pda(&pid, id);
        let (vault, _) = vault_pda(&pid, id);
        let (lv, _) = launch_vault_pda(&pid, id);
        let (tv, _) = treasury_pda(&pid, id, &self.launch);
        let (tv_vault, _) = treasury_vault_pda(&pid, id, &self.launch);
        let (lp_res, _) = lp_reserve_pda(&pid, id, &self.launch);
        let (lp_auth, _) = lp_authority_pda(&pid, id, &self.launch);
        let (lp_tv, _) = lp_token_vault_pda(&pid, id, &self.launch);

        let metas = [
            sw(self.seller),
            wr(self.config),
            wr(auction),
            wr(vault),
            wr(lv),
            wr(tv),
            wr(tv_vault),
            wr(lp_res),
            r(lp_auth),
            wr(lp_tv),
            wr(self.seller_launch_ata),
            r(self.launch),
            r(self.usdc),
            r(TOKEN_PROGRAM_ID),
            r(SYSTEM_PROGRAM_ID),
        ];
        self.w.exec(
            &metas,
            &ix_create_atomic_with_lp(
                sale_supply,
                max_budget,
                CD,
                RD,
                locked_amount,
                CLIFF,
                self.agent,
                86_400,
                100_000,
                min_raise,
                lp_reserve_amount,
                lp_quote_bps,
            ),
        )?;
        Ok(id)
    }

    fn bid_and_reveal(&mut self, id: u64, bidder: Key, usdc_ata: Key, amount: u64, salt_byte: u8) {
        let pid = self.w.program_id;
        self.w.wallet(bidder);
        self.w.token_account(usdc_ata, self.usdc, bidder, 200_000_000);
        let (auction, _) = auction_pda(&pid, id);
        let (bid, _) = bid_pda(&pid, id, &bidder);
        let (vault, _) = vault_pda(&pid, id);
        let salt = [salt_byte; 32];
        let comm = bid_commitment(CHAIN_ID_SOLANA, &pid, id, &bidder, amount, &salt).unwrap();
        self.w.now = CD - 10;
        self.w
            .exec(
                &[sw(bidder), r(self.config), wr(auction), wr(bid), wr(vault), wr(usdc_ata), r(self.usdc), r(TOKEN_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)],
                &ix_commit(id, comm),
            )
            .unwrap();
        self.w.now = CD + 10;
        self.w
            .exec(&[s(bidder), r(self.config), r(auction), wr(bid)], &ix_reveal(id, amount, salt))
            .unwrap();
    }

    fn clear(&mut self, id: u64, bidders: &[Key]) {
        let pid = self.w.program_id;
        let (auction, _) = auction_pda(&pid, id);
        let (vault, _) = vault_pda(&pid, id);
        let (lv, _) = launch_vault_pda(&pid, id);
        let mut metas = vec![s(self.crank), r(self.config), wr(auction), wr(vault), wr(lv)];
        for b in bidders {
            let (bp, _) = bid_pda(&pid, id, b);
            metas.push(wr(bp));
        }
        self.w.now = RD + 10;
        self.w.exec(&metas, &ix_clear(id)).unwrap();
    }

    fn canonical_pool_state(&self) -> Key {
        let (t0, t1) = if self.launch < self.usdc { (self.launch, self.usdc) } else { (self.usdc, self.launch) };
        let amm_cfg = raydium_cpmm_devnet_amm_config();
        let pid = raydium_cpmm_devnet_program_id();
        find_program_address(&[b"pool", &amm_cfg, &t0, &t1], &pid).unwrap().0
    }

    fn seed_lp_metas(
        &self,
        id: u64,
        raydium_pid: Key,
        pool_state: Key,
        lp_mint: Key,
        creator_lp_token: Key,
    ) -> [Meta; 24] {
        let pid = self.w.program_id;
        let (auction, _) = auction_pda(&pid, id);
        let (vault, _) = vault_pda(&pid, id);
        let (lp_res, _) = lp_reserve_pda(&pid, id, &self.launch);
        let (lp_auth, _) = lp_authority_pda(&pid, id, &self.launch);
        let (lp_tv, _) = lp_token_vault_pda(&pid, id, &self.launch);
        let (lp_qv, _) = lp_quote_vault_pda(&pid, id, &self.launch);
        [
            sw(self.crank),                           // 0 caller
            r(self.config),                           // 1 config
            r(auction),                               // 2 auction
            wr(vault),                                // 3 auction USDC vault
            wr(lp_res),                               // 4 lp_reserve
            wr(lp_auth),                              // 5 lp_authority
            wr(lp_tv),                                // 6 lp_token_vault
            wr(lp_qv),                                // 7 lp_quote_vault
            r(self.launch),                           // 8 launch_mint
            r(self.usdc),                             // 9 usdc_mint
            r(raydium_pid),                           // 10 raydium_cpmm_program
            r(raydium_cpmm_devnet_amm_config()),      // 11 amm_config (pinned)
            r(key(72)),                               // 12 raydium_authority
            wr(pool_state),                           // 13 pool_state (canonical PDA)
            wr(lp_mint),                              // 14 lp_mint
            wr(creator_lp_token),                     // 15 creator_lp_token
            wr(key(75)),                              // 16 token_0_vault
            wr(key(76)),                              // 17 token_1_vault
            wr(raydium_cpmm_devnet_create_pool_fee()),// 18 create_pool_fee (pinned)
            wr(key(78)),                              // 19 observation_state
            r(TOKEN_PROGRAM_ID),                      // 20 token_program
            r(associated_token_program_id()),         // 21 associated_token_program
            r(SYSTEM_PROGRAM_ID),                     // 22 system_program
            r(sysvar_rent_id()),                      // 23 rent_sysvar
        ]
    }
}

#[test]
fn atomic_launch_with_lp_and_permissionless_seed_happy_path_launch_lt_usdc() {
    // launch_mint (0x11..) < usdc_mint (0x44..)
    let launch_mint = [0x01u8; 32];
    let usdc_mint = circle_devnet_usdc_mint();
    assert!(launch_mint < usdc_mint);

    let total = 1_000_000_000_000u64;
    let sale = 300_000_000_000u64;   // 30% auction
    let locked = 500_000_000_000u64; // 50% 365d cliff treasury
    let lp_tok = 200_000_000_000u64; // 20% LP reserve
    let lp_bps = 5_000u16;           // 50% of raised USDC to Raydium LP

    let mut env = Env::new(launch_mint, usdc_mint, total);
    let id = env.create_atomic_with_lp(sale, 100_000_000, locked, 50_000_000, lp_tok, lp_bps).unwrap();
    // 0% unlocked tokens remain in creator wallet on Day 1!
    assert_eq!(env.w.balance(&env.seller_launch_ata), 0);

    let bidder = key(30);
    let bidder_usdc = key(31);
    env.bid_and_reveal(id, bidder, bidder_usdc, 80_000_000, 7);
    env.clear(id, &[bidder]);

    let pid = env.w.program_id;
    let (auction_key, _) = auction_pda(&pid, id);
    let auc = Auction::decode(&env.w.data(&auction_key)).unwrap();
    assert_eq!(auc.status, Status::Cleared);
    assert_eq!(auc.raised, 80_000_000);
    assert_eq!(auc.lp_quote_bps, lp_bps);

    // Permissionless crank seeds Raydium CPMM LP
    let (lp_auth, lp_auth_bump) = lp_authority_pda(&pid, id, &launch_mint);
    let (lp_tv, _) = lp_token_vault_pda(&pid, id, &launch_mint);
    let (lp_qv, _) = lp_quote_vault_pda(&pid, id, &launch_mint);
    let pool_state = env.canonical_pool_state();
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();

    let metas = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), pool_state, lp_mint, expected_lp_ata);
    let fund_lamports = 1_050_000_000u64;
    let out = env.w.exec(&metas, &ix_seed_lp(id, fund_lamports)).unwrap();

    // Verify SystemProgram lamport funding transfer emitted BEFORE Raydium CPI!
    assert_eq!(
        out.lamport_transfers,
        vec![LamportTransfer { from: env.crank, to: lp_auth, amount: fund_lamports }]
    );
    assert_eq!(env.w.accounts.get(&lp_auth).unwrap().lamports, fund_lamports);

    // Verify exact pinned Raydium CPMM CPI emitted with hard-set open_time = 0!
    assert_eq!(out.external_cpis.len(), 1);
    let cpi = &out.external_cpis[0];
    assert_eq!(cpi.program_id, raydium_cpmm_devnet_program_id());
    assert_eq!(cpi.accounts.len(), 20);
    assert_eq!(cpi.data.len(), 32);
    assert_eq!(&cpi.data[0..8], &RAYDIUM_CPMM_INIT_DISCRIMINATOR);
    // launch_mint < usdc_mint -> token_0 = launch_mint (lp_tok), token_1 = usdc_mint (40_000_000)
    assert_eq!(&cpi.data[8..16], &lp_tok.to_le_bytes());
    assert_eq!(&cpi.data[16..24], &40_000_000u64.to_le_bytes());
    assert_eq!(&cpi.data[24..32], &[0u8; 8]);
    assert_eq!(cpi.accounts[0].key, lp_auth);
    assert!(cpi.accounts[0].is_signer && cpi.accounts[0].is_writable);
    assert_eq!(cpi.accounts[4].key, launch_mint);
    assert_eq!(cpi.accounts[5].key, usdc_mint);
    assert_eq!(cpi.accounts[7].key, lp_tv);
    assert_eq!(cpi.accounts[8].key, lp_qv);
    assert_eq!(cpi.accounts[9].key, expected_lp_ata);
    assert_eq!(cpi.signer_bump, lp_auth_bump);

    // Verify LP quote vault received exact 40_000_000 USDC
    assert_eq!(env.w.balance(&lp_qv), 40_000_000);
    // Verify LpReserve state marked seeded
    let (lp_res_key, _) = lp_reserve_pda(&pid, id, &launch_mint);
    let lp = LpReserve::decode(&env.w.data(&lp_res_key)).unwrap();
    assert!(lp.seeded);
    assert_eq!(lp.pool_state, pool_state);
    assert_eq!(lp.usdc_seeded, 40_000_000);
    assert_eq!(lp.open_time, 0);

    // Creator settles & claims — MUST only receive raised - lp_usdc = 40_000_000 (zero double-withdraw!)
    let (cred_usdc, _) = credit_pda(&pid, id, &env.seller, &usdc_mint);
    let (cred_launch, _) = credit_pda(&pid, id, &env.seller, &launch_mint);
    env.w
        .exec(
            &[sw(env.seller), r(env.config), wr(auction_key), wr(cred_usdc), wr(cred_launch), r(SYSTEM_PROGRAM_ID)],
            &ix_settle_creator(id),
        )
        .unwrap();
    assert_eq!(Credit::decode(&env.w.data(&cred_usdc)).unwrap().amount, 40_000_000);
    let (vault, _) = vault_pda(&pid, id);
    let (lv, _) = launch_vault_pda(&pid, id);
    env.w
        .exec(
            &[s(env.seller), r(env.config), r(auction_key), wr(cred_usdc), wr(vault), wr(lv), wr(env.seller_usdc_ata), r(usdc_mint), r(TOKEN_PROGRAM_ID)],
            &ix_claim(id),
        )
        .unwrap();
    assert_eq!(env.w.balance(&env.seller_usdc_ata), 40_000_000);
}

#[test]
fn canonical_token_ordering_works_when_usdc_lt_launch() {
    // usdc_mint (0x10..) < launch_mint (0x99..)
    let usdc_mint = circle_devnet_usdc_mint();
    let launch_mint = [0xffu8; 32];
    assert!(usdc_mint < launch_mint);

    let total = 1_000_000u64;
    let mut env = Env::new(launch_mint, usdc_mint, total);
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 7_500).unwrap();

    let bidder = key(32);
    env.bid_and_reveal(id, bidder, key(33), 40_000, 9);
    env.clear(id, &[bidder]);

    let pid = env.w.program_id;
    let (lp_auth, _) = lp_authority_pda(&pid, id, &launch_mint);
    let (lp_tv, _) = lp_token_vault_pda(&pid, id, &launch_mint);
    let (lp_qv, _) = lp_quote_vault_pda(&pid, id, &launch_mint);
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();

    let metas = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, expected_lp_ata);
    let out = env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)).unwrap();
    let cpi = &out.external_cpis[0];
    // usdc_mint < launch_mint -> token_0 = usdc_mint (30_000), token_1 = launch_mint (200_000)
    assert_eq!(cpi.accounts[4].key, usdc_mint);
    assert_eq!(cpi.accounts[5].key, launch_mint);
    assert_eq!(cpi.accounts[7].key, lp_qv);
    assert_eq!(cpi.accounts[8].key, lp_tv);
    assert_eq!(&cpi.data[8..16], &30_000u64.to_le_bytes());
    assert_eq!(&cpi.data[16..24], &200_000u64.to_le_bytes());
}

#[test]
fn exploit_spoofed_raydium_program_id_rejected() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 5_000).unwrap();
    let bidder = key(34);
    env.bid_and_reveal(id, bidder, key(35), 40_000, 3);
    env.clear(id, &[bidder]);

    let pid = env.w.program_id;
    let (lp_auth, _) = lp_authority_pda(&pid, id, &env.launch);
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();
    let attacker_prog = key(250);
    let metas = env.seed_lp_metas(id, attacker_prog, env.canonical_pool_state(), lp_mint, expected_lp_ata);
    assert_eq!(env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)), Err(Error::InvalidRaydiumProgram));
}

#[test]
fn exploit_seed_before_graduation_and_double_seed_rejected() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 5_000).unwrap();
    let pid = env.w.program_id;
    let (lp_auth, _) = lp_authority_pda(&pid, id, &env.launch);
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();
    let metas = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, expected_lp_ata);
    // Before graduation (Status::Open) -> rejected!
    assert_eq!(env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)), Err(Error::WrongStatus));

    // Now bid, clear, seed once -> succeeds, second seed -> LpAlreadySeeded!
    let bidder = key(36);
    env.bid_and_reveal(id, bidder, key(37), 40_000, 5);
    env.clear(id, &[bidder]);
    env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)).unwrap();
    assert_eq!(env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)), Err(Error::LpAlreadySeeded));
}

#[test]
fn exploit_creator_cannot_siphon_lp_usdc_by_front_running_seed() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 6_000).unwrap();
    let bidder = key(38);
    env.bid_and_reveal(id, bidder, key(39), 50_000, 11);
    env.clear(id, &[bidder]);

    let pid = env.w.program_id;
    let (auction_key, _) = auction_pda(&pid, id);
    let (vault, _) = vault_pda(&pid, id);
    let (lv, _) = launch_vault_pda(&pid, id);
    let (cred_usdc, _) = credit_pda(&pid, id, &env.seller, &env.usdc);
    let (cred_launch, _) = credit_pda(&pid, id, &env.seller, &env.launch);

    // Creator front-runs SeedRaydiumCpmmLp by calling settle_creator + claim FIRST!
    env.w
        .exec(
            &[sw(env.seller), r(env.config), wr(auction_key), wr(cred_usdc), wr(cred_launch), r(SYSTEM_PROGRAM_ID)],
            &ix_settle_creator(id),
        )
        .unwrap();
    // 60% of 50_000 = 30_000 earmarked for LP -> creator can ONLY claim 20_000!
    assert_eq!(Credit::decode(&env.w.data(&cred_usdc)).unwrap().amount, 20_000);
    env.w
        .exec(
            &[s(env.seller), r(env.config), r(auction_key), wr(cred_usdc), wr(vault), wr(lv), wr(env.seller_usdc_ata), r(env.usdc), r(TOKEN_PROGRAM_ID)],
            &ix_claim(id),
        )
        .unwrap();
    assert_eq!(env.w.balance(&env.seller_usdc_ata), 20_000);
    // Vault holds 30_000 LP-earmarked USDC + 50_000 bidder excess refund (100_000 max_budget - 50_000 bid)
    assert_eq!(env.w.balance(&vault), 80_000);

    // Permissionless crank still succeeds in seeding the exact 30_000 USDC into Raydium!
    let (lp_auth, _) = lp_authority_pda(&pid, id, &env.launch);
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();
    let metas = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, expected_lp_ata);
    env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)).unwrap();
    let (lp_qv, _) = lp_quote_vault_pda(&pid, id, &env.launch);
    assert_eq!(env.w.balance(&lp_qv), 30_000);
    // Remaining 50_000 in vault is the bidder's unspent excess escrow refund
    assert_eq!(env.w.balance(&vault), 50_000);
}

#[test]
fn exploit_spoofed_creator_lp_token_recipient_rejected() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 5_000).unwrap();
    let bidder = key(40);
    env.bid_and_reveal(id, bidder, key(41), 40_000, 13);
    env.clear(id, &[bidder]);

    // Attacker passes their own LP ATA instead of ATA(lp_authority, lp_mint) -> rejected!
    let lp_mint = key(74);
    let (attacker_lp_ata, _) =
        find_program_address(&[&env.seller, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();
    let metas = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, attacker_lp_ata);
    assert_eq!(env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)), Err(Error::InvalidLpRecipient));
}

#[test]
fn exploit_partial_supply_and_invalid_lp_config_rejected() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    // Partial lock: 300k + 400k + 200k = 900k != 1_000_000 -> FullSupplyNotLocked (54)
    assert_eq!(
        env.create_atomic_with_lp(300_000, 100_000, 400_000, 10_000, 200_000, 5_000),
        Err(Error::FullSupplyNotLocked)
    );
    // <20% Day-1 auction supply -> FairLaunchShareTooLow (49)
    assert_eq!(
        env.create_atomic_with_lp(199_999, 100_000, 600_001, 10_000, 200_000, 5_000),
        Err(Error::FairLaunchShareTooLow)
    );
    // lp_quote_bps == 0 or > 10_000 or lp_reserve_amount == 0 -> InvalidLpConfig (58)
    assert_eq!(
        env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 0),
        Err(Error::InvalidLpConfig)
    );
    assert_eq!(
        env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 10_001),
        Err(Error::InvalidLpConfig)
    );
    assert_eq!(
        env.create_atomic_with_lp(300_000, 100_000, 700_000, 10_000, 0, 5_000),
        Err(Error::InvalidLpConfig)
    );
}

#[test]
fn failed_graduation_reclaims_lp_reserve_cleanly_while_refunding_bidders_100pct() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    // min_raise = 100_000, bid = 40_000 -> misses floor -> Cancelled!
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 100_000, 200_000, 5_000).unwrap();
    let bidder = key(42);
    let bidder_usdc = key(43);
    env.bid_and_reveal(id, bidder, bidder_usdc, 40_000, 17);
    env.clear(id, &[bidder]);

    let pid = env.w.program_id;
    let (auction_key, _) = auction_pda(&pid, id);
    assert_eq!(Auction::decode(&env.w.data(&auction_key)).unwrap().status, Status::Cancelled);

    // SeedRaydiumCpmmLp MUST be rejected on Cancelled auction!
    let (lp_auth, _) = lp_authority_pda(&pid, id, &env.launch);
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();
    let metas = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, expected_lp_ata);
    assert_eq!(env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)), Err(Error::WrongStatus));

    // Bidder gets 100% USDC refund permissionlessly!
    let (bid_key, _) = bid_pda(&pid, id, &bidder);
    let (cred_usdc, _) = credit_pda(&pid, id, &bidder, &env.usdc);
    let (cred_launch, _) = credit_pda(&pid, id, &bidder, &env.launch);
    let (vault, _) = vault_pda(&pid, id);
    let (lv, _) = launch_vault_pda(&pid, id);
    env.w
        .exec(
            &[sw(env.crank), r(env.config), r(auction_key), wr(bid_key), wr(cred_usdc), wr(cred_launch), r(SYSTEM_PROGRAM_ID)],
            &ix_settle_bid(id),
        )
        .unwrap();
    let before_bidder = env.w.balance(&bidder_usdc);
    env.w
        .exec(
            &[s(env.crank), r(env.config), r(auction_key), wr(cred_usdc), wr(vault), wr(lv), wr(bidder_usdc), r(env.usdc), r(TOKEN_PROGRAM_ID)],
            &ix_claim(id),
        )
        .unwrap();
    // Bidder receives 100% of their escrowed max_budget (100_000) back on Cancelled auction
    assert_eq!(env.w.balance(&bidder_usdc) - before_bidder, 100_000);

    // ReclaimCancelledLpReserve rejects attacker destination ATA!
    let (lp_res, _) = lp_reserve_pda(&pid, id, &env.launch);
    let (lp_tv, _) = lp_token_vault_pda(&pid, id, &env.launch);
    let attacker_ata = key(90);
    env.w.token_account(attacker_ata, env.launch, key(91), 0);
    assert_eq!(
        env.w.exec(
            &[s(env.crank), r(env.config), r(auction_key), wr(lp_res), r(lp_auth), wr(lp_tv), wr(attacker_ata), r(TOKEN_PROGRAM_ID)],
            &ix_reclaim_lp(id),
        ),
        Err(Error::InvalidTokenAccount)
    );

    // Permissionless reclaim to creator's ATA succeeds once, second attempt rejected!
    env.w
        .exec(
            &[s(env.crank), r(env.config), r(auction_key), wr(lp_res), r(lp_auth), wr(lp_tv), wr(env.seller_launch_ata), r(TOKEN_PROGRAM_ID)],
            &ix_reclaim_lp(id),
        )
        .unwrap();
    assert_eq!(env.w.balance(&env.seller_launch_ata), 200_000);
    assert_eq!(
        env.w.exec(
            &[s(env.crank), r(env.config), r(auction_key), wr(lp_res), r(lp_auth), wr(lp_tv), wr(env.seller_launch_ata), r(TOKEN_PROGRAM_ID)],
            &ix_reclaim_lp(id),
        ),
        Err(Error::LpAlreadySeeded)
    );
}

#[test]
fn backward_compatibility_v1_v2_v3_auctions_decode_and_preserve_lengths() {
    let base = Auction {
        id: 3,
        kind: Kind::ForwardLaunch,
        status: Status::Cleared,
        creator: key(1),
        launch_mint: key(2),
        max_budget: 1_000,
        sale_supply: 300_000,
        commit_deadline: CD,
        reveal_deadline: RD,
        cancel_after: RD + 86_400,
        clearing_price: 100,
        raised: 50_000,
        sold: 300_000,
        winner: ZERO_KEY,
        winning_bid: 0,
        bump: 254,
        vault_bump: 253,
        bidder_count: 1,
        creator_settled: false,
        clearing_done: true,
        bidders: vec![ZERO_KEY; 64],
        min_raise_quote_amount: 0,
        lp_quote_bps: 0,
        layout_v2: false,
        layout_v3: false,
    };
    let v1_bytes = base.encode();
    assert_eq!(v1_bytes.len(), AUCTION_LEN); // 2235 (live Devnet Auctions #3 & #4)
    let d1 = Auction::decode(&v1_bytes).unwrap();
    assert!(!d1.layout_v2 && !d1.layout_v3 && d1.min_raise_quote_amount == 0 && d1.lp_quote_bps == 0);

    let mut v2 = base.clone();
    v2.min_raise_quote_amount = 25_000;
    v2.layout_v2 = true;
    let v2_bytes = v2.encode();
    assert_eq!(v2_bytes.len(), AUCTION_LEN_V2); // 2243 (PR #15)
    let d2 = Auction::decode(&v2_bytes).unwrap();
    assert!(d2.layout_v2 && !d2.layout_v3 && d2.min_raise_quote_amount == 25_000 && d2.lp_quote_bps == 0);

    let mut v3 = v2.clone();
    v3.lp_quote_bps = 5_000;
    v3.layout_v3 = true;
    let v3_bytes = v3.encode();
    assert_eq!(v3_bytes.len(), AUCTION_LEN_V3); // 2245 (PR #16)
    let d3 = Auction::decode(&v3_bytes).unwrap();
    assert!(d3.layout_v2 && d3.layout_v3 && d3.min_raise_quote_amount == 25_000 && d3.lp_quote_bps == 5_000);
}

#[test]
fn exploit_min_raise_zero_or_dust_lp_usdc_rejected() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    // min_raise == 0 -> InvalidLpConfig (58) to prevent stranded zero-USDC LP
    assert_eq!(
        env.create_atomic_with_lp(300_000, 100_000, 500_000, 0, 200_000, 5_000),
        Err(Error::InvalidLpConfig)
    );
    // min_raise = 1, lp_quote_bps = 5_000 -> floor(1 * 5000 / 10000) = 0 -> InvalidLpConfig (58)
    assert_eq!(
        env.create_atomic_with_lp(300_000, 100_000, 500_000, 1, 200_000, 5_000),
        Err(Error::InvalidLpConfig)
    );
    // min_raise = 2, lp_quote_bps = 5_000 -> floor(2 * 5000 / 10000) = 1 > 0 -> succeeds!
    assert!(env.create_atomic_with_lp(300_000, 100_000, 500_000, 2, 200_000, 5_000).is_ok());
}

#[test]
fn exploit_spoofed_amm_config_create_pool_fee_and_pool_state_rejected() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 5_000).unwrap();
    let bidder = key(44);
    env.bid_and_reveal(id, bidder, key(45), 40_000, 19);
    env.clear(id, &[bidder]);

    let pid = env.w.program_id;
    let (lp_auth, _) = lp_authority_pda(&pid, id, &env.launch);
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();

    // 1. Spoofed amm_config (index 11) -> InvalidLpConfig
    let mut bad_cfg = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, expected_lp_ata);
    bad_cfg[11] = r(key(201));
    assert_eq!(env.w.exec(&bad_cfg, &ix_seed_lp(id, 1_050_000_000)), Err(Error::InvalidLpConfig));

    // 2. Spoofed create_pool_fee (index 18) -> InvalidLpConfig
    let mut bad_fee = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, expected_lp_ata);
    bad_fee[18] = wr(key(202));
    assert_eq!(env.w.exec(&bad_fee, &ix_seed_lp(id, 1_050_000_000)), Err(Error::InvalidLpConfig));

    // 3. Spoofed pool_state PDA (index 13) -> InvalidLpConfig
    let bad_pool = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), key(203), lp_mint, expected_lp_ata);
    assert_eq!(env.w.exec(&bad_pool, &ix_seed_lp(id, 1_050_000_000)), Err(Error::InvalidLpConfig));
}

#[test]
fn exploit_insufficient_caller_lamports_and_hard_zero_open_time() {
    let mut env = Env::new([0x01u8; 32], circle_devnet_usdc_mint(), 1_000_000);
    let id = env.create_atomic_with_lp(300_000, 100_000, 500_000, 10_000, 200_000, 5_000).unwrap();
    let bidder = key(46);
    env.bid_and_reveal(id, bidder, key(47), 40_000, 21);
    env.clear(id, &[bidder]);

    let pid = env.w.program_id;
    let (lp_auth, _) = lp_authority_pda(&pid, id, &env.launch);
    let lp_mint = key(74);
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_auth, &TOKEN_PROGRAM_ID, &lp_mint], &associated_token_program_id()).unwrap();
    let metas = env.seed_lp_metas(id, raydium_cpmm_devnet_program_id(), env.canonical_pool_state(), lp_mint, expected_lp_ata);

    // Caller has 5 SOL; requesting 10 SOL funding fails cleanly with InsufficientFunds and leaves lp_reserve unseeded
    assert_eq!(env.w.exec(&metas, &ix_seed_lp(id, 10_000_000_000)), Err(Error::InsufficientFunds));
    let (lp_res, _) = lp_reserve_pda(&pid, id, &env.launch);
    assert!(!LpReserve::decode(&env.w.data(&lp_res)).unwrap().seeded);

    // Valid funding succeeds and Raydium CPI open_time bytes are strictly [0u8; 8]
    let out = env.w.exec(&metas, &ix_seed_lp(id, 1_050_000_000)).unwrap();
    assert_eq!(&out.external_cpis[0].data[24..32], &[0u8; 8]);
    assert_eq!(LpReserve::decode(&env.w.data(&lp_res)).unwrap().open_time, 0);
}
