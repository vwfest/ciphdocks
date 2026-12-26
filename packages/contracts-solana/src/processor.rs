//! CiphDocks Solana program logic: account validation + state transitions.
//!
//! The same code runs in the SBF entrypoint and in native `cargo test`. Token movements are
//! expressed as [`TokenTransfer`] requests that the entrypoint executes through a CPI to the
//! classic SPL Token program, after which [`verify_deltas`] checks the exact balance changes
//! (rejecting fee-on-transfer / hooked mints).
//!
//! Settlement is pull-based: `clear_auction` / `emergency_cancel` only change status; each
//! bidder (and the creator) then calls `settle_bid` / `settle_creator`, which writes pull
//! credits, and `claim` (alias: withdraw / refund) pays a credit out to the owner's token
//! account. None of settle/claim/refund ever consults the pause flag.

use crate::codec::*;
use crate::error::Error;
use crate::pda::*;
use crate::poseidon::{bid_commitment, is_canonical_fr};

pub const CHAIN_ID_SOLANA: u64 = 900;
pub const CANCEL_GRACE: i64 = 24 * 60 * 60;
pub const MAX_BIDDERS: u32 = 64;
pub const USDC_DECIMALS: u8 = 6;
pub const HOUR_SECS: i64 = 3_600;
pub const WINDOW_HOURS: u64 = 25;
pub const FAIR_LAUNCH_MIN_AUCTION_BPS: u128 = 2_000; // >= 20% Day-1 circulating auction supply
pub const BPS_DENOM: u128 = 10_000;
pub const MIN_TREASURY_CLIFF_SECS: i64 = 365 * 24 * 60 * 60; // 365-day hard on-chain floor (31,536,000s)
/// Fixed-point scale for `Auction.clearing_price` (USDC base units per launch-token base unit * PRICE_SCALE).
pub const PRICE_SCALE: u128 = 1_000_000_000;

/// SPL Token program (classic). Token-2022 is deliberately NOT accepted.
pub const TOKEN_PROGRAM_ID: Pubkey = [
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237,
    95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
];
pub const SYSTEM_PROGRAM_ID: Pubkey = [0u8; 32];

/// Base58 decode (Bitcoin alphabet). Returns None on invalid characters.
pub fn base58_decode(s: &str) -> Option<Vec<u8>> {
    const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    if s.is_empty() {
        return None;
    }
    let mut bytes: Vec<u8> = Vec::new();
    for c in s.bytes() {
        let mut carry = ALPHABET.iter().position(|&a| a == c)? as u32;
        for b in bytes.iter_mut() {
            let v = (*b as u32) * 58 + carry;
            *b = (v & 0xff) as u8;
            carry = v >> 8;
        }
        while carry > 0 {
            bytes.push((carry & 0xff) as u8);
            carry >>= 8;
        }
    }
    let zeros = s.bytes().take_while(|&c| c == b'1').count();
    let mut out = vec![0u8; zeros];
    out.extend(bytes.iter().rev());
    Some(out)
}

pub fn base58_pubkey(s: &str) -> Option<Pubkey> {
    let v = base58_decode(s)?;
    if v.len() != 32 {
        return None;
    }
    let mut k = [0u8; 32];
    k.copy_from_slice(&v);
    Some(k)
}

/// Circle USDC on Solana Devnet.
pub fn circle_devnet_usdc_mint() -> Pubkey {
    base58_pubkey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU").expect("mint")
}


/// Verified official Raydium CPMM Devnet program ID (executable BPF program on Solana Devnet).
pub const RAYDIUM_CPMM_DEVNET_PROGRAM_ID_STR: &str = "CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW";
/// Verified official Raydium CPMM Devnet AMM config account (0.25% trade fee, 1 SOL pool creation fee).
pub const RAYDIUM_CPMM_DEVNET_AMM_CONFIG_STR: &str = "9zSzfkYy6awexsHvmggeH36pfVUdDGyCcwmjT3AQPBj6";
/// Verified official Raydium CPMM Devnet pool creation fee receiver.
pub const RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE_STR: &str = "G11FKBRaAkHAKuLCgLM6K6NUc9rTjPAznRCjZifrTQe2";
/// SPL Associated Token Account program ID.
pub const ASSOCIATED_TOKEN_PROGRAM_ID_STR: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
/// Solana Rent sysvar ID.
pub const SYSVAR_RENT_ID_STR: &str = "SysvarRent111111111111111111111111111111111";
/// Anchor discriminator for Raydium cp-swap `initialize`: sha256("global:initialize")[0..8].
pub const RAYDIUM_CPMM_INIT_DISCRIMINATOR: [u8; 8] = [175, 175, 109, 31, 13, 152, 155, 237];

pub fn raydium_cpmm_devnet_program_id() -> Pubkey {
    base58_pubkey(RAYDIUM_CPMM_DEVNET_PROGRAM_ID_STR).expect("valid raydium cpmm devnet program id")
}

pub fn raydium_cpmm_devnet_amm_config() -> Pubkey {
    base58_pubkey(RAYDIUM_CPMM_DEVNET_AMM_CONFIG_STR).expect("valid raydium cpmm devnet amm config")
}

pub fn raydium_cpmm_devnet_create_pool_fee() -> Pubkey {
    base58_pubkey(RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE_STR).expect("valid raydium cpmm devnet create pool fee")
}

pub fn associated_token_program_id() -> Pubkey {
    base58_pubkey(ASSOCIATED_TOKEN_PROGRAM_ID_STR).expect("valid associated token program id")
}

pub fn sysvar_rent_id() -> Pubkey {
    base58_pubkey(SYSVAR_RENT_ID_STR).expect("valid sysvar rent id")
}

/// Canonical Raydium CPMM LP USDC carve-out (floor division, identical in settle_creator and seed_raydium_cpmm_lp).
pub fn compute_lp_usdc_amount(raised: u64, lp_quote_bps: u16) -> Result<u64, Error> {
    if lp_quote_bps == 0 {
        return Ok(0);
    }
    if (lp_quote_bps as u128) > BPS_DENOM {
        return Err(Error::InvalidLpConfig);
    }
    let num = (raised as u128).checked_mul(lp_quote_bps as u128).ok_or(Error::Overflow)?;
    let out = num / BPS_DENOM;
    u64::try_from(out).map_err(|_| Error::Overflow)
}

#[derive(Clone, Debug)]
pub struct AccountData {
    pub key: Pubkey,
    pub owner: Pubkey,
    pub is_signer: bool,
    pub is_writable: bool,
    pub lamports: u64,
    pub data: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TransferAuth {
    OwnerSigner(Pubkey),
    Pda { seeds: Vec<Vec<u8>>, bump: u8 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenTransfer {
    pub source: Pubkey,
    pub destination: Pubkey,
    pub authority: TransferAuth,
    pub amount: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatePda {
    pub address: Pubkey,
    pub payer_index: usize,
    pub seeds: Vec<Vec<u8>>,
    pub bump: u8,
    pub space: usize,
    /// Some((mint, token_owner)) => allocate as an SPL token account owned by the token program.
    pub token_account_for: Option<(Pubkey, Pubkey)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalCpiMeta {
    pub key: Pubkey,
    pub is_signer: bool,
    pub is_writable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalCpi {
    pub program_id: Pubkey,
    pub accounts: Vec<ExternalCpiMeta>,
    pub data: Vec<u8>,
    pub signer_seeds: Vec<Vec<u8>>,
    pub signer_bump: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LamportTransfer {
    pub from: Pubkey,
    pub to: Pubkey,
    pub amount: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Outcome {
    pub creates: Vec<CreatePda>,
    pub transfers: Vec<TokenTransfer>,
    pub lamport_transfers: Vec<LamportTransfer>,
    pub external_cpis: Vec<ExternalCpi>,
}

struct Ctx<'a> {
    program_id: &'a Pubkey,
    now: i64,
    accs: &'a mut [AccountData],
    out: Outcome,
}

impl<'a> Ctx<'a> {
    fn get(&self, i: usize) -> Result<&AccountData, Error> {
        self.accs.get(i).ok_or(Error::MissingAccount)
    }
    fn signer(&self, i: usize) -> Result<Pubkey, Error> {
        let a = self.get(i)?;
        if !a.is_signer {
            return Err(Error::NotSigner);
        }
        Ok(a.key)
    }
    fn writable(&self, i: usize) -> Result<(), Error> {
        if !self.get(i)?.is_writable {
            return Err(Error::NotWritable);
        }
        Ok(())
    }
    fn program_owned(&self, i: usize) -> Result<(), Error> {
        if self.get(i)?.owner != *self.program_id {
            return Err(Error::WrongOwner);
        }
        Ok(())
    }
    fn token_program(&self, i: usize) -> Result<(), Error> {
        if self.get(i)?.key != TOKEN_PROGRAM_ID {
            return Err(Error::InvalidTokenProgram);
        }
        Ok(())
    }
    fn system_program(&self, i: usize) -> Result<(), Error> {
        if self.get(i)?.key != SYSTEM_PROGRAM_ID {
            return Err(Error::InvalidSystemProgram);
        }
        Ok(())
    }
    fn config(&self, i: usize) -> Result<Config, Error> {
        self.program_owned(i)?;
        let a = self.get(i)?;
        let c = Config::decode(&a.data).map_err(|_| Error::NotInitialized)?;
        verify_pda(&a.key, &[SEED_CONFIG], c.bump, self.program_id)?;
        if c.chain_id != CHAIN_ID_SOLANA || c.usdc_mint != circle_devnet_usdc_mint() {
            return Err(Error::InvalidAccountData);
        }
        Ok(c)
    }
    fn auction(&self, i: usize, auction_id: u64) -> Result<Auction, Error> {
        self.program_owned(i)?;
        let a = self.get(i)?;
        let au = Auction::decode(&a.data).map_err(|_| Error::AuctionNotFound)?;
        if au.id != auction_id {
            return Err(Error::AuctionNotFound);
        }
        verify_pda(&a.key, &[SEED_AUCTION, &auction_id.to_le_bytes()], au.bump, self.program_id)?;
        Ok(au)
    }
    fn usdc_mint(&self, i: usize) -> Result<(), Error> {
        let a = self.get(i)?;
        if a.key != circle_devnet_usdc_mint() {
            return Err(Error::InvalidMint);
        }
        check_mint(a, Some(USDC_DECIMALS))
    }
    fn token_account(&self, i: usize, mint: &Pubkey, owner: Option<&Pubkey>) -> Result<TokenAccount, Error> {
        let a = self.get(i)?;
        let t = parse_token_account(a)?;
        if t.mint != *mint {
            return Err(Error::InvalidMint);
        }
        if let Some(o) = owner {
            if t.owner != *o {
                return Err(Error::InvalidTokenAccount);
            }
        }
        Ok(t)
    }
    fn fresh_pda(&self, i: usize, seeds: &[&[u8]]) -> Result<u8, Error> {
        self.writable(i)?;
        let a = self.get(i)?;
        if a.owner != SYSTEM_PROGRAM_ID || !a.data.is_empty() {
            return Err(Error::AccountAlreadyInUse);
        }
        let (expected, bump) = find_program_address(seeds, self.program_id).ok_or(Error::InvalidPda)?;
        if expected != a.key {
            return Err(Error::InvalidPda);
        }
        Ok(bump)
    }
    fn create(&mut self, i: usize, seeds: Vec<Vec<u8>>, bump: u8, space: usize, token: Option<(Pubkey, Pubkey)>) {
        let address = self.accs[i].key;
        self.out.creates.push(CreatePda { address, payer_index: 0, seeds, bump, space, token_account_for: token });
    }
    fn store(&mut self, i: usize, data: Vec<u8>) {
        self.accs[i].data = data;
        self.accs[i].owner = *self.program_id;
    }
    fn vault(&self, i: usize, auction_id: u64, a: &Auction, launch: bool) -> Result<TokenAccount, Error> {
        let acc = self.get(i)?;
        let (auction_key, _) = auction_pda(self.program_id, auction_id);
        if launch {
            let (_, bump) = launch_vault_pda(self.program_id, auction_id);
            verify_pda(&acc.key, &[SEED_LAUNCH_VAULT, &auction_id.to_le_bytes()], bump, self.program_id)?;
            self.token_account(i, &a.launch_mint, Some(&auction_key))
        } else {
            verify_pda(&acc.key, &[SEED_VAULT, &auction_id.to_le_bytes()], a.vault_bump, self.program_id)?;
            self.token_account(i, &circle_devnet_usdc_mint(), Some(&auction_key))
        }
    }
}

#[derive(Clone, Debug)]
pub struct TokenAccount {
    pub mint: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
}

pub fn parse_token_account(a: &AccountData) -> Result<TokenAccount, Error> {
    if a.owner != TOKEN_PROGRAM_ID {
        return Err(Error::InvalidTokenProgram);
    }
    let d = &a.data;
    if d.len() != 165 || d[108] != 1 {
        return Err(Error::InvalidTokenAccount);
    }
    let mut mint = [0u8; 32];
    mint.copy_from_slice(&d[0..32]);
    let mut owner = [0u8; 32];
    owner.copy_from_slice(&d[32..64]);
    let mut amt = [0u8; 8];
    amt.copy_from_slice(&d[64..72]);
    Ok(TokenAccount { mint, owner, amount: u64::from_le_bytes(amt) })
}

pub fn set_token_amount(a: &mut AccountData, amount: u64) {
    a.data[64..72].copy_from_slice(&amount.to_le_bytes());
}

fn check_mint(a: &AccountData, decimals: Option<u8>) -> Result<(), Error> {
    if a.owner != TOKEN_PROGRAM_ID {
        return Err(Error::InvalidTokenProgram);
    }
    if a.data.len() != 82 || a.data[45] != 1 {
        return Err(Error::InvalidMint);
    }
    if let Some(d) = decimals {
        if a.data[44] != d {
            return Err(Error::InvalidMint);
        }
    }
    Ok(())
}

/// Validate a classic SPL Token launch mint for fair-launch invariants:
/// - Classic SPL Token program (rejects Token-2022), 82-byte initialized mint
/// - `mint_authority` revoked (`COption::None` at bytes `0..4`)
/// - `freeze_authority` revoked (`COption::None` at bytes `46..50`)
/// - Non-zero on-chain `supply` and `sale_supply / supply >= 20%` (`FAIR_LAUNCH_MIN_AUCTION_BPS`)
fn check_fair_launch_mint(a: &AccountData, sale_supply: u64) -> Result<u64, Error> {
    check_mint(a, None)?;
    if a.data[0..4] != [0, 0, 0, 0] {
        return Err(Error::MintAuthorityNotRevoked);
    }
    if a.data[46..50] != [0, 0, 0, 0] {
        return Err(Error::FreezeAuthorityNotRevoked);
    }
    let mut supply_bytes = [0u8; 8];
    supply_bytes.copy_from_slice(&a.data[36..44]);
    let mint_supply = u64::from_le_bytes(supply_bytes);
    if mint_supply == 0 {
        return Err(Error::InvalidMint);
    }
    let lhs = (sale_supply as u128).checked_mul(BPS_DENOM).ok_or(Error::Overflow)?;
    let rhs = (mint_supply as u128)
        .checked_mul(FAIR_LAUNCH_MIN_AUCTION_BPS)
        .ok_or(Error::Overflow)?;
    if lhs < rhs {
        return Err(Error::FairLaunchShareTooLow);
    }
    Ok(mint_supply)
}

fn check_deadlines(now: i64, commit: i64, reveal: i64) -> Result<i64, Error> {
    if commit <= now || reveal <= commit {
        return Err(Error::InvalidDeadlines);
    }
    reveal.checked_add(CANCEL_GRACE).ok_or(Error::Overflow)
}

pub fn process(
    program_id: &Pubkey,
    accounts: &mut [AccountData],
    data: &[u8],
    now: i64,
) -> Result<Outcome, Error> {
    let ix = Instruction::decode(data)?;
    let mut ctx = Ctx { program_id, now, accs: accounts, out: Outcome::default() };
    match ix {
        Instruction::Initialize { pause_authority } => initialize(&mut ctx, pause_authority)?,
        Instruction::SetPauseNew { paused } => set_pause(&mut ctx, paused)?,
        Instruction::CreateForwardLaunch {
            sale_supply,
            max_budget,
            commit_deadline,
            reveal_deadline,
            min_raise_quote_amount,
        } => create_forward(
            &mut ctx,
            sale_supply,
            max_budget,
            commit_deadline,
            reveal_deadline,
            min_raise_quote_amount,
        )?,
        Instruction::CreateReverseAuction { max_budget, commit_deadline, reveal_deadline } => {
            create_reverse(&mut ctx, max_budget, commit_deadline, reveal_deadline)?
        }
        Instruction::CommitBid { auction_id, commitment } => commit_bid(&mut ctx, auction_id, commitment)?,
        Instruction::RevealBid { auction_id, amount, salt } => reveal_bid(&mut ctx, auction_id, amount, salt)?,
        Instruction::ClearAuction { auction_id } => clear_auction(&mut ctx, auction_id)?,
        Instruction::EmergencyCancel { auction_id } => emergency_cancel(&mut ctx, auction_id)?,
        Instruction::SettleBid { auction_id } => settle_bid(&mut ctx, auction_id)?,
        Instruction::SettleCreator { auction_id } => settle_creator(&mut ctx, auction_id)?,
        Instruction::Claim { auction_id } => claim(&mut ctx, auction_id)?,
        Instruction::InitAgent { authority, per_call_cap, daily_cap } => {
            init_agent(&mut ctx, authority, per_call_cap, daily_cap)?
        }
        Instruction::AgentSpend { amount, nonce, pq_policy } => agent_spend(&mut ctx, amount, nonce, pq_policy)?,
        Instruction::RotateAuthority { new_authority } => rotate_authority(&mut ctx, new_authority)?,
        Instruction::SetCaps { per_call_cap, daily_cap } => set_caps(&mut ctx, per_call_cap, daily_cap)?,
        Instruction::SetPqPolicy { policy, required } => set_pq_policy(&mut ctx, policy, required)?,
        Instruction::AgentOwnerWithdraw { amount } => agent_owner_withdraw(&mut ctx, amount)?,
        Instruction::CreateTreasuryVault {
            auction_id,
            locked_amount,
            cliff_ts,
            agent_spender,
            epoch_duration_secs,
            epoch_spend_cap,
        } => create_treasury_vault(
            &mut ctx,
            auction_id,
            locked_amount,
            cliff_ts,
            agent_spender,
            epoch_duration_secs,
            epoch_spend_cap,
        )?,
        Instruction::TreasuryAgentSpend { auction_id, amount } => {
            treasury_agent_spend(&mut ctx, auction_id, amount)?
        }
        Instruction::WithdrawTreasury { auction_id, amount } => {
            withdraw_treasury(&mut ctx, auction_id, amount)?
        }
        Instruction::UpdateTreasuryAgent {
            auction_id,
            new_agent_spender,
            new_epoch_spend_cap,
        } => update_treasury_agent(&mut ctx, auction_id, new_agent_spender, new_epoch_spend_cap)?,
        Instruction::CreateFairLaunchAtomic {
            sale_supply,
            max_budget,
            commit_deadline,
            reveal_deadline,
            locked_amount,
            cliff_ts,
            agent_spender,
            epoch_duration_secs,
            epoch_spend_cap,
            min_raise_quote_amount,
        } => create_fair_launch_atomic(
            &mut ctx,
            sale_supply,
            max_budget,
            commit_deadline,
            reveal_deadline,
            locked_amount,
            cliff_ts,
            agent_spender,
            epoch_duration_secs,
            epoch_spend_cap,
            min_raise_quote_amount,
        )?,
        Instruction::CreateFairLaunchAtomicWithLp {
            sale_supply,
            max_budget,
            commit_deadline,
            reveal_deadline,
            locked_amount,
            cliff_ts,
            agent_spender,
            epoch_duration_secs,
            epoch_spend_cap,
            min_raise_quote_amount,
            lp_reserve_amount,
            lp_quote_bps,
        } => create_fair_launch_atomic_with_lp(
            &mut ctx,
            sale_supply,
            max_budget,
            commit_deadline,
            reveal_deadline,
            locked_amount,
            cliff_ts,
            agent_spender,
            epoch_duration_secs,
            epoch_spend_cap,
            min_raise_quote_amount,
            lp_reserve_amount,
            lp_quote_bps,
        )?,
        Instruction::SeedRaydiumCpmmLp { auction_id, fund_lamports } => {
            seed_raydium_cpmm_lp(&mut ctx, auction_id, fund_lamports)?
        }
        Instruction::ReclaimCancelledLpReserve { auction_id } => {
            reclaim_cancelled_lp_reserve(&mut ctx, auction_id)?
        }
    }
    Ok(ctx.out)
}

fn initialize(ctx: &mut Ctx, pause_authority: Pubkey) -> Result<(), Error> {
    // 0 payer(s,w), 1 config(w), 2 usdc_mint, 3 token_program, 4 system_program
    ctx.signer(0)?;
    ctx.writable(0)?;
    ctx.usdc_mint(2)?;
    ctx.token_program(3)?;
    ctx.system_program(4)?;
    if pause_authority == ZERO_KEY {
        return Err(Error::InvalidKey);
    }
    let bump = ctx.fresh_pda(1, &[SEED_CONFIG])?;
    ctx.create(1, vec![SEED_CONFIG.to_vec()], bump, CONFIG_LEN, None);
    let c = Config {
        bump,
        pause_authority,
        usdc_mint: circle_devnet_usdc_mint(),
        chain_id: CHAIN_ID_SOLANA,
        next_id: 1,
        paused_new: false,
    };
    ctx.store(1, c.encode());
    Ok(())
}

fn set_pause(ctx: &mut Ctx, paused: bool) -> Result<(), Error> {
    // 0 pause_authority(s), 1 config(w)
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    let mut c = ctx.config(1)?;
    if signer != c.pause_authority {
        return Err(Error::Unauthorized);
    }
    c.paused_new = paused;
    ctx.store(1, c.encode());
    Ok(())
}

/// Pause gate for auction creation, evaluated before any token checks.
fn require_not_paused(ctx: &Ctx) -> Result<(), Error> {
    if ctx.config(1)?.paused_new {
        return Err(Error::Paused);
    }
    Ok(())
}

fn next_auction_id(ctx: &mut Ctx) -> Result<u64, Error> {
    ctx.writable(1)?;
    let mut c = ctx.config(1)?;
    if c.paused_new {
        return Err(Error::Paused);
    }
    let id = c.next_id;
    c.next_id = id.checked_add(1).ok_or(Error::Overflow)?;
    ctx.store(1, c.encode());
    Ok(id)
}

fn create_vault(ctx: &mut Ctx, i: usize, seed: &[u8], id: u64, mint: Pubkey, authority: Pubkey) -> Result<u8, Error> {
    let bump = ctx.fresh_pda(i, &[seed, &id.to_le_bytes()])?;
    ctx.create(i, vec![seed.to_vec(), id.to_le_bytes().to_vec()], bump, 165, Some((mint, authority)));
    Ok(bump)
}

fn blank_auction(id: u64, kind: Kind, creator: Pubkey, bump: u8, vault_bump: u8) -> Auction {
    Auction {
        id,
        kind,
        status: Status::Open,
        creator,
        launch_mint: ZERO_KEY,
        max_budget: 0,
        sale_supply: 0,
        commit_deadline: 0,
        reveal_deadline: 0,
        cancel_after: 0,
        clearing_price: 0,
        raised: 0,
        sold: 0,
        winner: ZERO_KEY,
        winning_bid: 0,
        bump,
        vault_bump,
        bidder_count: 0,
        creator_settled: false,
        clearing_done: false,
        bidders: vec![ZERO_KEY; 64],
        min_raise_quote_amount: 0,
        lp_quote_bps: 0,
        layout_v2: true,
        layout_v3: false,
    }
}

fn create_forward(
    ctx: &mut Ctx,
    sale_supply: u64,
    max_budget: u64,
    commit_deadline: i64,
    reveal_deadline: i64,
    min_raise_quote_amount: u64,
) -> Result<(), Error> {
    // 0 seller(s,w), 1 config(w), 2 auction(w), 3 vault(w), 4 launch_vault(w),
    // 5 seller_launch_ata, 6 launch_mint, 7 usdc_mint, 8 token_program, 9 system_program
    let seller = ctx.signer(0)?;
    ctx.writable(0)?;
    require_not_paused(ctx)?;
    let cancel_after = check_deadlines(ctx.now, commit_deadline, reveal_deadline)?;
    if sale_supply == 0 || max_budget == 0 {
        return Err(Error::InvalidAmount);
    }
    ctx.usdc_mint(7)?;
    ctx.token_program(8)?;
    ctx.system_program(9)?;
    let launch_mint = ctx.get(6)?.key;
    if launch_mint == circle_devnet_usdc_mint() {
        return Err(Error::InvalidMint);
    }
    check_fair_launch_mint(ctx.get(6)?, sale_supply)?;
    let src = ctx.token_account(5, &launch_mint, Some(&seller))?;
    if src.amount < sale_supply {
        return Err(Error::InsufficientFunds);
    }
    let id = next_auction_id(ctx)?;
    let bump = ctx.fresh_pda(2, &[SEED_AUCTION, &id.to_le_bytes()])?;
    ctx.create(2, vec![SEED_AUCTION.to_vec(), id.to_le_bytes().to_vec()], bump, AUCTION_LEN_V2, None);
    let (auction_key, _) = auction_pda(ctx.program_id, id);
    let vault_bump = create_vault(ctx, 3, SEED_VAULT, id, circle_devnet_usdc_mint(), auction_key)?;
    create_vault(ctx, 4, SEED_LAUNCH_VAULT, id, launch_mint, auction_key)?;

    let src_key = ctx.get(5)?.key;
    let lv_key = ctx.get(4)?.key;
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: lv_key,
        authority: TransferAuth::OwnerSigner(seller),
        amount: sale_supply,
    });
    let mut a = blank_auction(id, Kind::ForwardLaunch, seller, bump, vault_bump);
    a.launch_mint = launch_mint;
    a.max_budget = max_budget;
    a.sale_supply = sale_supply;
    a.commit_deadline = commit_deadline;
    a.reveal_deadline = reveal_deadline;
    a.cancel_after = cancel_after;
    a.min_raise_quote_amount = min_raise_quote_amount;
    ctx.store(2, a.encode());
    Ok(())
}

fn create_reverse(ctx: &mut Ctx, max_budget: u64, commit_deadline: i64, reveal_deadline: i64) -> Result<(), Error> {
    // 0 poster(s,w), 1 config(w), 2 auction(w), 3 vault(w), 4 poster_usdc_ata, 5 usdc_mint, 6 token_program, 7 system_program
    let poster = ctx.signer(0)?;
    ctx.writable(0)?;
    require_not_paused(ctx)?;
    let cancel_after = check_deadlines(ctx.now, commit_deadline, reveal_deadline)?;
    if max_budget == 0 {
        return Err(Error::InvalidAmount);
    }
    ctx.usdc_mint(5)?;
    ctx.token_program(6)?;
    ctx.system_program(7)?;
    let src = ctx.token_account(4, &circle_devnet_usdc_mint(), Some(&poster))?;
    if src.amount < max_budget {
        return Err(Error::InsufficientFunds);
    }
    let id = next_auction_id(ctx)?;
    let bump = ctx.fresh_pda(2, &[SEED_AUCTION, &id.to_le_bytes()])?;
    ctx.create(2, vec![SEED_AUCTION.to_vec(), id.to_le_bytes().to_vec()], bump, AUCTION_LEN_V2, None);
    let (auction_key, _) = auction_pda(ctx.program_id, id);
    let vault_bump = create_vault(ctx, 3, SEED_VAULT, id, circle_devnet_usdc_mint(), auction_key)?;
    let src_key = ctx.get(4)?.key;
    let v_key = ctx.get(3)?.key;
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: v_key,
        authority: TransferAuth::OwnerSigner(poster),
        amount: max_budget,
    });
    let mut a = blank_auction(id, Kind::ReverseAgent, poster, bump, vault_bump);
    a.max_budget = max_budget;
    a.commit_deadline = commit_deadline;
    a.reveal_deadline = reveal_deadline;
    a.cancel_after = cancel_after;
    ctx.store(2, a.encode());
    Ok(())
}

fn commit_bid(ctx: &mut Ctx, auction_id: u64, commitment: [u8; 32]) -> Result<(), Error> {
    // 0 bidder(s,w), 1 config, 2 auction(w), 3 bid(w), 4 vault(w), 5 bidder_usdc_ata, 6 usdc_mint, 7 token_program, 8 system_program
    let bidder = ctx.signer(0)?;
    ctx.writable(0)?;
    ctx.writable(2)?;
    let c = ctx.config(1)?;
    let mut a = ctx.auction(2, auction_id)?;
    if bidder == a.creator {
        return Err(Error::CreatorSelfBidForbidden);
    }
    if a.status != Status::Open {
        return Err(Error::WrongStatus);
    }
    if ctx.now >= a.commit_deadline {
        return Err(Error::CommitClosed);
    }
    if a.bidder_count >= MAX_BIDDERS {
        return Err(Error::TooManyBidders);
    }
    if commitment == [0u8; 32] {
        return Err(Error::EmptyCommitment);
    }
    if !is_canonical_fr(&commitment) {
        return Err(Error::NonCanonicalField);
    }
    ctx.usdc_mint(6)?;
    ctx.token_program(7)?;
    ctx.system_program(8)?;
    let bbump = ctx.fresh_pda(3, &[SEED_BID, &auction_id.to_le_bytes(), &bidder]).map_err(|e| {
        if e == Error::AccountAlreadyInUse { Error::AlreadyBid } else { e }
    })?;
    let vault_acc_mint_ok = ctx.vault(4, auction_id, &a, false)?;
    let _ = vault_acc_mint_ok;

    let escrowed = if a.kind == Kind::ForwardLaunch {
        ctx.writable(4)?;
        let src = ctx.token_account(5, &c.usdc_mint, Some(&bidder))?;
        if src.amount < a.max_budget {
            return Err(Error::InsufficientFunds);
        }
        let src_key = ctx.get(5)?.key;
        let v_key = ctx.get(4)?.key;
        ctx.out.transfers.push(TokenTransfer {
            source: src_key,
            destination: v_key,
            authority: TransferAuth::OwnerSigner(bidder),
            amount: a.max_budget,
        });
        a.max_budget
    } else {
        0
    };
    ctx.create(3, vec![SEED_BID.to_vec(), auction_id.to_le_bytes().to_vec(), bidder.to_vec()], bbump, BID_LEN, None);
    let b = Bid {
        auction_id,
        bidder,
        commitment,
        escrowed,
        revealed: false,
        amount: 0,
        allocation: 0,
        payment: 0,
        settled: false,
        bump: bbump,
    };
    ctx.store(3, b.encode());
    let idx = a.bidder_count as usize;
    a.bidders[idx] = bidder;
    a.bidder_count = a.bidder_count.checked_add(1).ok_or(Error::Overflow)?;
    ctx.store(2, a.encode());
    Ok(())
}

fn load_bid(ctx: &Ctx, i: usize, auction_id: u64, bidder: Option<&Pubkey>) -> Result<Bid, Error> {
    ctx.program_owned(i)?;
    let acc = ctx.get(i)?;
    let b = Bid::decode(&acc.data).map_err(|_| Error::BidNotFound)?;
    if b.auction_id != auction_id {
        return Err(Error::BidNotFound);
    }
    if let Some(x) = bidder {
        if b.bidder != *x {
            return Err(Error::Unauthorized);
        }
    }
    verify_pda(&acc.key, &[SEED_BID, &auction_id.to_le_bytes(), &b.bidder], b.bump, ctx.program_id)?;
    Ok(b)
}

fn reveal_bid(ctx: &mut Ctx, auction_id: u64, amount: u64, salt: [u8; 32]) -> Result<(), Error> {
    // 0 bidder(s), 1 config, 2 auction, 3 bid(w)
    let bidder = ctx.signer(0)?;
    ctx.writable(3)?;
    let c = ctx.config(1)?;
    let a = ctx.auction(2, auction_id)?;
    if a.status != Status::Open {
        return Err(Error::WrongStatus);
    }
    if ctx.now < a.commit_deadline {
        return Err(Error::RevealNotOpen);
    }
    if ctx.now >= a.reveal_deadline {
        return Err(Error::RevealClosed);
    }
    if amount == 0 || amount > a.max_budget {
        return Err(Error::InvalidReveal);
    }
    if !is_canonical_fr(&salt) {
        return Err(Error::NonCanonicalField);
    }
    let mut b = load_bid(ctx, 3, auction_id, Some(&bidder))?;
    if b.revealed {
        return Err(Error::AlreadyRevealed);
    }
    let expected = bid_commitment(c.chain_id, ctx.program_id, auction_id, &bidder, amount, &salt)
        .ok_or(Error::NonCanonicalField)?;
    if expected != b.commitment {
        return Err(Error::CommitmentMismatch);
    }
    b.revealed = true;
    b.amount = amount;
    ctx.store(3, b.encode());
    Ok(())
}

/// Load every bid account passed as remaining accounts, requiring the exact bidder set.
fn load_all_bids(ctx: &Ctx, start: usize, a: &Auction) -> Result<Vec<(usize, Bid)>, Error> {
    let n = a.bidder_count as usize;
    if ctx.accs.len() != start + n {
        return Err(Error::MissingAccount);
    }
    let mut out = Vec::with_capacity(n);
    for j in 0..n {
        let b = load_bid(ctx, start + j, a.id, None)?;
        if b.bidder != a.bidders[j] {
            return Err(Error::BidNotFound);
        }
        out.push((start + j, b));
    }
    Ok(out)
}

fn clear_auction(ctx: &mut Ctx, auction_id: u64) -> Result<(), Error> {
    // 0 caller, 1 config, 2 auction(w), 3 vault, 4 launch_vault, 5.. bid accounts in commit order
    ctx.writable(2)?;
    ctx.config(1)?;
    let mut a = ctx.auction(2, auction_id)?;
    if a.status != Status::Open {
        return Err(Error::WrongStatus);
    }
    if ctx.now < a.reveal_deadline {
        return Err(Error::ClearTooEarly);
    }
    ctx.vault(3, auction_id, &a, false)?;
    let bids = load_all_bids(ctx, 5, &a)?;

    match a.kind {
        Kind::ForwardLaunch => {
            ctx.vault(4, auction_id, &a, true)?;
            let graduated = clear_forward(ctx, &mut a, &bids)?;
            a.status = if graduated { Status::Cleared } else { Status::Cancelled };
        }
        Kind::ReverseAgent => {
            let mut winner: Option<(Pubkey, u64)> = None;
            for (_, b) in bids.iter() {
                if !b.revealed {
                    continue;
                }
                let better = match winner {
                    None => true,
                    Some((w, amt)) => b.amount < amt || (b.amount == amt && b.bidder < w),
                };
                if better {
                    winner = Some((b.bidder, b.amount));
                }
            }
            match winner {
                Some((w, amt)) => {
                    a.status = Status::Cleared;
                    a.winner = w;
                    a.winning_bid = amt;
                    a.clearing_price = amt;
                }
                None => {
                    a.status = Status::Cancelled;
                }
            }
        }
    }
    a.clearing_done = true;
    ctx.store(2, a.encode());
    Ok(())
}

/// Clears a ForwardLaunch auction using uniform pro-rata allocation and ceiling-rounded payment.
/// Returns `Ok(true)` if the auction graduates (`raised >= min_raise_quote_amount` or no floor),
/// or `Ok(false)` if actual collected USDC falls below `min_raise_quote_amount`, in which case
/// all bid allocations/payments are zeroed so the auction winds down to `Status::Cancelled` with
/// 100% permissionless bidder USDC refunds and zero creator USDC payout.
fn clear_forward(ctx: &mut Ctx, a: &mut Auction, bids: &[(usize, Bid)]) -> Result<bool, Error> {
    let supply = a.sale_supply;
    let supply_u128 = supply as u128;
    if supply == 0 {
        return Err(Error::InvalidAmount);
    }

    // Order-independent sum of revealed USDC spend commitments in u128.
    let mut total_demand: u128 = 0;
    for (_, b) in bids.iter() {
        if b.revealed {
            if b.amount == 0 || b.amount > b.escrowed {
                return Err(Error::InvalidReveal);
            }
            total_demand = total_demand.checked_add(b.amount as u128).ok_or(Error::Overflow)?;
        }
    }

    if total_demand == 0 {
        for (idx, b0) in bids.iter() {
            let mut b = b0.clone();
            b.allocation = 0;
            b.payment = 0;
            ctx.writable(*idx)?;
            ctx.store(*idx, b.encode());
        }
        a.clearing_price = 0;
        a.raised = 0;
        a.sold = 0;
        return Ok(a.min_raise_quote_amount == 0);
    }

    // Uniform pro-rata allocation and ceiling-rounded payment at the exact uniform clearing price:
    //   tokens_i = floor(supply * amount_i / total_demand)
    //   pay_i    = ceil(tokens_i * total_demand / supply)   (0 when tokens_i == 0)
    // Guarantees:
    //   - sum(tokens_i) <= supply (zero over-allocation; unsold dust returned to creator)
    //   - pay_i <= amount_i <= escrowed (exact integer bound)
    //   - tokens_i > 0 => pay_i >= 1 (zero free-token dust drain)
    let mut sold: u64 = 0;
    let mut raised: u64 = 0;
    let mut computed: Vec<(usize, Bid)> = Vec::with_capacity(bids.len());
    for (idx, b0) in bids.iter() {
        let mut b = b0.clone();
        let (tokens, pay) = if b.revealed {
            let num_tokens = supply_u128
                .checked_mul(b.amount as u128)
                .ok_or(Error::Overflow)?;
            let t_u128 = num_tokens / total_demand;
            let tokens = u64::try_from(t_u128).map_err(|_| Error::Overflow)?;
            let pay = if tokens == 0 {
                0u64
            } else {
                let num_pay = t_u128
                    .checked_mul(total_demand)
                    .ok_or(Error::Overflow)?;
                let q = num_pay / supply_u128;
                let r = num_pay % supply_u128;
                let p_u128 = if r == 0 {
                    q
                } else {
                    q.checked_add(1).ok_or(Error::Overflow)?
                };
                let p = u64::try_from(p_u128).map_err(|_| Error::Overflow)?;
                if p > b.amount || p > b.escrowed {
                    return Err(Error::Overflow);
                }
                p
            };
            (tokens, pay)
        } else {
            (0u64, 0u64)
        };
        b.allocation = tokens;
        b.payment = pay;
        sold = sold.checked_add(tokens).ok_or(Error::Overflow)?;
        raised = raised.checked_add(pay).ok_or(Error::Overflow)?;
        computed.push((*idx, b));
    }
    if sold > supply {
        return Err(Error::Overflow);
    }

    // On-chain graduation floor: compare TRUE collected USDC (`raised`, post-rounding) against
    // `min_raise_quote_amount`. If below floor, zero out allocations/payments and wind down cleanly
    // to `Status::Cancelled` so every bidder gets 100% permissionless USDC refund and creator gets 0 USDC.
    if a.min_raise_quote_amount > 0 && raised < a.min_raise_quote_amount {
        for (idx, mut b) in computed {
            b.allocation = 0;
            b.payment = 0;
            ctx.writable(idx)?;
            ctx.store(idx, b.encode());
        }
        a.clearing_price = 0;
        a.raised = 0;
        a.sold = 0;
        return Ok(false);
    }

    for (idx, b) in computed {
        ctx.writable(idx)?;
        ctx.store(idx, b.encode());
    }

    let clearing = if sold == 0 {
        0u64
    } else {
        let scaled = total_demand
            .checked_mul(PRICE_SCALE)
            .ok_or(Error::Overflow)?
            / supply_u128;
        u64::try_from(scaled).map_err(|_| Error::Overflow)?
    };

    a.clearing_price = clearing;
    a.raised = raised;
    a.sold = sold;
    Ok(true)
}

fn emergency_cancel(ctx: &mut Ctx, auction_id: u64) -> Result<(), Error> {
    // 0 caller, 1 config, 2 auction(w)
    ctx.writable(2)?;
    ctx.config(1)?;
    let mut a = ctx.auction(2, auction_id)?;
    if a.status != Status::Open {
        return Err(Error::WrongStatus);
    }
    if ctx.now < a.cancel_after {
        return Err(Error::CancelTooEarly);
    }
    a.status = Status::Cancelled;
    ctx.store(2, a.encode());
    Ok(())
}

/// Add `amount` to a credit PDA, creating it if needed. `i` is the credit account.
fn credit_add(ctx: &mut Ctx, i: usize, auction_id: u64, owner: &Pubkey, mint: &Pubkey, amount: u64) -> Result<(), Error> {
    if amount == 0 {
        return Ok(());
    }
    ctx.writable(i)?;
    let acc = ctx.get(i)?;
    let seeds: [&[u8]; 4] = [SEED_CREDIT, &auction_id.to_le_bytes(), owner, mint];
    if acc.owner == *ctx.program_id && !acc.data.is_empty() {
        let mut c = Credit::decode(&acc.data)?;
        if c.auction_id != auction_id || c.owner != *owner || c.mint != *mint {
            return Err(Error::InvalidPda);
        }
        verify_pda(&acc.key, &seeds, c.bump, ctx.program_id)?;
        c.amount = c.amount.checked_add(amount).ok_or(Error::Overflow)?;
        ctx.store(i, c.encode());
        return Ok(());
    }
    let bump = ctx.fresh_pda(i, &seeds)?;
    ctx.create(
        i,
        vec![SEED_CREDIT.to_vec(), auction_id.to_le_bytes().to_vec(), owner.to_vec(), mint.to_vec()],
        bump,
        CREDIT_LEN,
        None,
    );
    let c = Credit { auction_id, owner: *owner, mint: *mint, amount, bump };
    ctx.store(i, c.encode());
    Ok(())
}

/// Permissionless push-capable bid settlement: either the bidder OR any third-party
/// crank/creator may sign as rent payer (index 0) to materialize `bid.bidder`'s pull/push
/// Credit PDAs. Credits are strictly seeded and owned by `bid.bidder` (never the caller).
fn settle_bid(ctx: &mut Ctx, auction_id: u64) -> Result<(), Error> {
    // 0 payer(s,w), 1 config, 2 auction, 3 bid(w), 4 credit_usdc(w), 5 credit_launch(w) [forward only], 6 system_program
    let _payer = ctx.signer(0)?;
    ctx.writable(0)?;
    ctx.writable(3)?;
    let c = ctx.config(1)?;
    ctx.system_program(if ctx.get(6).is_ok() { 6 } else { return Err(Error::MissingAccount) })?;
    let a = ctx.auction(2, auction_id)?;
    if a.status == Status::Open {
        return Err(Error::WrongStatus);
    }
    let mut b = load_bid(ctx, 3, auction_id, None)?;
    if b.settled {
        return Err(Error::NotSettled);
    }
    let bidder = b.bidder;
    let (usdc_credit, launch_credit) = if a.status == Status::Cancelled {
        (b.escrowed, 0)
    } else {
        match a.kind {
            Kind::ForwardLaunch => (b.escrowed.checked_sub(b.payment).ok_or(Error::Overflow)?, b.allocation),
            Kind::ReverseAgent => {
                if b.revealed && b.bidder == a.winner {
                    (a.winning_bid, 0)
                } else {
                    (0, 0)
                }
            }
        }
    };
    credit_add(ctx, 4, auction_id, &bidder, &c.usdc_mint, usdc_credit)?;
    if a.kind == Kind::ForwardLaunch {
        credit_add(ctx, 5, auction_id, &bidder, &a.launch_mint, launch_credit)?;
    }
    b.settled = true;
    ctx.store(3, b.encode());
    Ok(())
}

fn settle_creator(ctx: &mut Ctx, auction_id: u64) -> Result<(), Error> {
    // 0 creator(s,w), 1 config, 2 auction(w), 3 credit_usdc(w), 4 credit_launch(w), 5 system_program
    let creator = ctx.signer(0)?;
    ctx.writable(0)?;
    ctx.writable(2)?;
    let c = ctx.config(1)?;
    ctx.system_program(5)?;
    let mut a = ctx.auction(2, auction_id)?;
    if a.status == Status::Open {
        return Err(Error::WrongStatus);
    }
    if creator != a.creator {
        return Err(Error::Unauthorized);
    }
    if a.creator_settled {
        return Err(Error::NotSettled);
    }
    let (usdc_credit, launch_credit) = match (a.status, a.kind) {
        (Status::Cancelled, Kind::ForwardLaunch) => (0, a.sale_supply),
        (Status::Cancelled, Kind::ReverseAgent) => (a.max_budget, 0),
        (Status::Cleared, Kind::ForwardLaunch) => {
            if a.min_raise_quote_amount > 0 && a.raised < a.min_raise_quote_amount {
                return Err(Error::WrongStatus);
            }
            let lp_usdc = compute_lp_usdc_amount(a.raised, a.lp_quote_bps)?;
            let creator_usdc = a.raised.checked_sub(lp_usdc).ok_or(Error::Overflow)?;
            (creator_usdc, a.sale_supply.checked_sub(a.sold).ok_or(Error::Overflow)?)
        }
        (Status::Cleared, Kind::ReverseAgent) => (a.max_budget.checked_sub(a.winning_bid).ok_or(Error::Overflow)?, 0),
        _ => return Err(Error::WrongStatus),
    };
    credit_add(ctx, 3, auction_id, &creator, &c.usdc_mint, usdc_credit)?;
    if a.kind == Kind::ForwardLaunch {
        credit_add(ctx, 4, auction_id, &creator, &a.launch_mint, launch_credit)?;
    }
    a.creator_settled = true;
    ctx.store(2, a.encode());
    Ok(())
}

/// Permissionless push-capable claim / withdraw / refund. Never checks the pause flag.
/// Either `credit.owner` or any third-party caller/crank (signer at index 0) may push
/// funds out of the escrow vault strictly to an SPL Token account owned by `credit.owner`.
fn claim(ctx: &mut Ctx, auction_id: u64) -> Result<(), Error> {
    // 0 caller(s), 1 config, 2 auction, 3 credit(w), 4 vault, 5 launch_vault, 6 destination(w), 7 mint, 8 token_program
    let _caller = ctx.signer(0)?;
    ctx.writable(3)?;
    ctx.writable(6)?;
    let c = ctx.config(1)?;
    ctx.token_program(8)?;
    let a = ctx.auction(2, auction_id)?;
    if a.status == Status::Open {
        return Err(Error::WrongStatus);
    }
    ctx.program_owned(3)?;
    let cacc = ctx.get(3)?;
    let mut credit = Credit::decode(&cacc.data).map_err(|_| Error::NothingToClaim)?;
    if credit.auction_id != auction_id {
        return Err(Error::Unauthorized);
    }
    let owner = credit.owner;
    verify_pda(
        &cacc.key,
        &[SEED_CREDIT, &auction_id.to_le_bytes(), &owner, &credit.mint],
        credit.bump,
        ctx.program_id,
    )?;
    if credit.amount == 0 {
        return Err(Error::NothingToClaim);
    }
    let mint = ctx.get(7)?.key;
    if mint != credit.mint {
        return Err(Error::InvalidMint);
    }
    let launch = mint != c.usdc_mint;
    if launch && (a.kind != Kind::ForwardLaunch || mint != a.launch_mint) {
        return Err(Error::InvalidMint);
    }
    if !launch {
        ctx.usdc_mint(7)?;
    } else {
        check_mint(ctx.get(7)?, None)?;
    }
    let src_idx = if launch { 5 } else { 4 };
    let src = ctx.vault(src_idx, auction_id, &a, launch)?;
    let amount = credit.amount;
    if src.amount < amount {
        return Err(Error::InsufficientFunds);
    }
    let dest = ctx.get(6)?;
    if dest.key == ctx.get(src_idx)?.key {
        return Err(Error::InvalidTokenAccount);
    }
    ctx.token_account(6, &mint, Some(&owner))?;
    let (auction_key, auction_bump) = auction_pda(ctx.program_id, auction_id);
    let source = ctx.get(src_idx)?.key;
    let destination = dest.key;
    credit.amount = 0;
    ctx.store(3, credit.encode());
    ctx.out.transfers.push(TokenTransfer {
        source,
        destination,
        authority: TransferAuth::Pda {
            seeds: vec![SEED_AUCTION.to_vec(), auction_id.to_le_bytes().to_vec()],
            bump: auction_bump,
        },
        amount,
    });
    let _ = auction_key;
    Ok(())
}

// ---------------- Spend-capped agent account ----------------

fn load_agent(ctx: &Ctx, i: usize) -> Result<Agent, Error> {
    ctx.program_owned(i)?;
    let acc = ctx.get(i)?;
    let ag = Agent::decode(&acc.data).map_err(|_| Error::NotInitialized)?;
    verify_pda(&acc.key, &[SEED_AGENT, &ag.owner], ag.bump, ctx.program_id)?;
    if ag.usdc_mint != circle_devnet_usdc_mint() {
        return Err(Error::InvalidMint);
    }
    Ok(ag)
}

fn check_caps(per_call: u64, daily: u64) -> Result<(), Error> {
    if per_call == 0 || daily == 0 || per_call > daily {
        return Err(Error::InvalidCaps);
    }
    Ok(())
}

fn init_agent(ctx: &mut Ctx, authority: Pubkey, per_call_cap: u64, daily_cap: u64) -> Result<(), Error> {
    // 0 owner(s,w), 1 agent(w), 2 agent_vault(w), 3 usdc_mint, 4 token_program, 5 system_program
    let owner = ctx.signer(0)?;
    ctx.writable(0)?;
    check_caps(per_call_cap, daily_cap)?;
    if authority == ZERO_KEY {
        return Err(Error::InvalidKey);
    }
    ctx.usdc_mint(3)?;
    ctx.token_program(4)?;
    ctx.system_program(5)?;
    let bump = ctx.fresh_pda(1, &[SEED_AGENT, &owner])?;
    let (agent_key, _) = agent_pda(ctx.program_id, &owner);
    let vbump = ctx.fresh_pda(2, &[SEED_AGENT_VAULT, &agent_key])?;
    ctx.create(1, vec![SEED_AGENT.to_vec(), owner.to_vec()], bump, AGENT_LEN, None);
    ctx.create(
        2,
        vec![SEED_AGENT_VAULT.to_vec(), agent_key.to_vec()],
        vbump,
        165,
        Some((circle_devnet_usdc_mint(), agent_key)),
    );
    let ag = Agent {
        owner,
        authority,
        usdc_mint: circle_devnet_usdc_mint(),
        per_call_cap,
        daily_cap,
        nonce: 0,
        rotation_count: 0,
        pq_policy: [0u8; 32],
        pq_required: false,
        total_spent: 0,
        buckets: vec![HourBucket { hour_id: 0, amount: 0 }; 25],
        bump,
    };
    ctx.store(1, ag.encode());
    Ok(())
}

fn window_sum(ag: &Agent, cur_hour: u64) -> Result<u64, Error> {
    let mut sum: u64 = 0;
    for b in ag.buckets.iter() {
        if b.amount > 0 && b.hour_id <= cur_hour && cur_hour - b.hour_id < WINDOW_HOURS {
            sum = sum.checked_add(b.amount).ok_or(Error::Overflow)?;
        }
    }
    Ok(sum)
}

fn agent_vault_checked(ctx: &Ctx, i: usize, agent_key: &Pubkey) -> Result<TokenAccount, Error> {
    let acc = ctx.get(i)?;
    let (_, bump) = agent_vault_pda(ctx.program_id, agent_key);
    verify_pda(&acc.key, &[SEED_AGENT_VAULT, agent_key], bump, ctx.program_id)?;
    ctx.token_account(i, &circle_devnet_usdc_mint(), Some(agent_key))
}

fn agent_spend(ctx: &mut Ctx, amount: u64, nonce: u64, pq_policy: [u8; 32]) -> Result<(), Error> {
    // 0 authority(s), 1 agent(w), 2 agent_vault(w), 3 destination(w), 4 usdc_mint, 5 token_program
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    ctx.writable(2)?;
    ctx.writable(3)?;
    let mut ag = load_agent(ctx, 1)?;
    if signer != ag.authority {
        return Err(Error::Unauthorized);
    }
    if nonce != ag.nonce {
        return Err(Error::InvalidNonce);
    }
    if ag.pq_required && (ag.pq_policy == [0u8; 32] || pq_policy != ag.pq_policy) {
        return Err(Error::PqPolicyMismatch);
    }
    if amount == 0 {
        return Err(Error::InvalidAmount);
    }
    if amount > ag.per_call_cap {
        return Err(Error::PerCallCapExceeded);
    }
    if ctx.now < 0 {
        return Err(Error::InvalidAmount);
    }
    ctx.usdc_mint(4)?;
    ctx.token_program(5)?;
    let agent_key = ctx.get(1)?.key;
    let vault = agent_vault_checked(ctx, 2, &agent_key)?;
    if vault.amount < amount {
        return Err(Error::InsufficientFunds);
    }
    let dest = ctx.get(3)?;
    if dest.key == ctx.get(2)?.key {
        return Err(Error::InvalidTokenAccount);
    }
    let d = ctx.token_account(3, &circle_devnet_usdc_mint(), None)?;
    if d.owner == agent_key {
        return Err(Error::InvalidAmount);
    }

    let cur_hour = (ctx.now / HOUR_SECS) as u64;
    let sum = window_sum(&ag, cur_hour)?;
    let next = sum.checked_add(amount).ok_or(Error::Overflow)?;
    if next > ag.daily_cap {
        return Err(Error::DailyCapExceeded);
    }
    let slot = (cur_hour % WINDOW_HOURS) as usize;
    let b = &ag.buckets[slot];
    ag.buckets[slot] = if b.hour_id == cur_hour && b.amount > 0 {
        HourBucket { hour_id: cur_hour, amount: b.amount.checked_add(amount).ok_or(Error::Overflow)? }
    } else {
        HourBucket { hour_id: cur_hour, amount }
    };
    ag.total_spent = ag.total_spent.checked_add(amount).ok_or(Error::Overflow)?;
    ag.nonce = ag.nonce.checked_add(1).ok_or(Error::Overflow)?;
    ctx.store(1, ag.encode());

    let (_, bump) = agent_pda(ctx.program_id, &ag.owner);
    let source = ctx.get(2)?.key;
    let destination = ctx.get(3)?.key;
    ctx.out.transfers.push(TokenTransfer {
        source,
        destination,
        authority: TransferAuth::Pda { seeds: vec![SEED_AGENT.to_vec(), ag.owner.to_vec()], bump },
        amount,
    });
    Ok(())
}

fn rotate_authority(ctx: &mut Ctx, new_authority: Pubkey) -> Result<(), Error> {
    // 0 authority(s), 1 agent(w)
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    let mut ag = load_agent(ctx, 1)?;
    if signer != ag.authority {
        return Err(Error::Unauthorized);
    }
    if new_authority == ZERO_KEY || new_authority == ag.authority {
        return Err(Error::InvalidKey);
    }
    ag.authority = new_authority;
    ag.rotation_count = ag.rotation_count.checked_add(1).ok_or(Error::Overflow)?;
    ctx.store(1, ag.encode());
    Ok(())
}

fn set_caps(ctx: &mut Ctx, per_call_cap: u64, daily_cap: u64) -> Result<(), Error> {
    // 0 owner(s), 1 agent(w) -- caps are an owner control, not an agent-authority control
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    let mut ag = load_agent(ctx, 1)?;
    if signer != ag.owner {
        return Err(Error::Unauthorized);
    }
    check_caps(per_call_cap, daily_cap)?;
    ag.per_call_cap = per_call_cap;
    ag.daily_cap = daily_cap;
    ctx.store(1, ag.encode());
    Ok(())
}

fn set_pq_policy(ctx: &mut Ctx, policy: [u8; 32], required: bool) -> Result<(), Error> {
    // 0 owner(s), 1 agent(w)
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    let mut ag = load_agent(ctx, 1)?;
    if signer != ag.owner {
        return Err(Error::Unauthorized);
    }
    if required && policy == [0u8; 32] {
        return Err(Error::InvalidKey);
    }
    ag.pq_policy = policy;
    ag.pq_required = required;
    ctx.store(1, ag.encode());
    Ok(())
}

/// Owner withdrawal from the agent vault, signed by the owner (not the agent authority), uncapped.
fn agent_owner_withdraw(ctx: &mut Ctx, amount: u64) -> Result<(), Error> {
    // 0 owner(s), 1 agent, 2 agent_vault(w), 3 destination(w), 4 usdc_mint, 5 token_program
    let signer = ctx.signer(0)?;
    ctx.writable(2)?;
    ctx.writable(3)?;
    let ag = load_agent(ctx, 1)?;
    if signer != ag.owner {
        return Err(Error::Unauthorized);
    }
    if amount == 0 {
        return Err(Error::InvalidAmount);
    }
    ctx.usdc_mint(4)?;
    ctx.token_program(5)?;
    let agent_key = ctx.get(1)?.key;
    let vault = agent_vault_checked(ctx, 2, &agent_key)?;
    if vault.amount < amount {
        return Err(Error::InsufficientFunds);
    }
    if ctx.get(3)?.key == ctx.get(2)?.key {
        return Err(Error::InvalidTokenAccount);
    }
    ctx.token_account(3, &circle_devnet_usdc_mint(), None)?;
    let (_, bump) = agent_pda(ctx.program_id, &ag.owner);
    let source = ctx.get(2)?.key;
    let destination = ctx.get(3)?.key;
    ctx.out.transfers.push(TokenTransfer {
        source,
        destination,
        authority: TransferAuth::Pda { seeds: vec![SEED_AGENT.to_vec(), ag.owner.to_vec()], bump },
        amount,
    });
    Ok(())
}

// ---------------- Locked Fair-Launch Dev & Spend-Capped AI-Agent Treasury ----------------

fn load_treasury(ctx: &Ctx, i: usize, auction_id: u64) -> Result<TreasuryVault, Error> {
    ctx.program_owned(i)?;
    let acc = ctx.get(i)?;
    let tv = TreasuryVault::decode(&acc.data).map_err(|_| Error::NotInitialized)?;
    if tv.auction_id != auction_id {
        return Err(Error::AuctionNotFound);
    }
    verify_pda(
        &acc.key,
        &[SEED_TREASURY, &auction_id.to_le_bytes(), &tv.mint],
        tv.bump,
        ctx.program_id,
    )?;
    Ok(tv)
}

fn treasury_vault_checked(
    ctx: &Ctx,
    i: usize,
    tv: &TreasuryVault,
    treasury_key: &Pubkey,
) -> Result<TokenAccount, Error> {
    let acc = ctx.get(i)?;
    verify_pda(
        &acc.key,
        &[SEED_TREASURY_VAULT, &tv.auction_id.to_le_bytes(), &tv.mint],
        tv.vault_bump,
        ctx.program_id,
    )?;
    ctx.token_account(i, &tv.mint, Some(treasury_key))
}

/// Create a fair-launch locked dev/treasury vault PDA with a hard on-chain cliff and
/// spend-capped AI-agent spender authority.
///
/// Security invariants enforced on-chain:
/// - Protocol must not be paused (`config` at index 1).
/// - Auction must be a non-cancelled `ForwardLaunch` owned by `owner_authority`.
/// - Launch mint must be a classic SPL Token mint (`TOKEN_PROGRAM_ID`, never Token-2022)
///   with **revoked mint authority** (`mint_authority_option == 0`), **revoked freeze authority**
///   (`freeze_authority_option == 0`), and non-zero `supply`.
/// - Fair-launch supply rule: `sale_supply + locked_amount <= mint_supply` AND
///   `sale_supply / mint_supply >= 20%` (`2000 bps` of total real on-chain mint supply).
/// - Hard on-chain cliff floor: `cliff_ts >= now + MIN_TREASURY_CLIFF_SECS` (365 days).
/// - Spend cap uses a **fixed-epoch window** resetting at each `epoch_duration_secs` boundary from `cliff_ts`.
fn create_treasury_vault(
    ctx: &mut Ctx,
    auction_id: u64,
    locked_amount: u64,
    cliff_ts: i64,
    agent_spender: Pubkey,
    epoch_duration_secs: i64,
    epoch_spend_cap: u64,
) -> Result<(), Error> {
    // 0 owner_authority(s,w), 1 config, 2 auction, 3 treasury(w), 4 treasury_vault(w),
    // 5 owner_token_ata(w), 6 mint, 7 token_program, 8 system_program
    let owner = ctx.signer(0)?;
    ctx.writable(0)?;
    require_not_paused(ctx)?;
    ctx.writable(3)?;
    ctx.writable(4)?;
    ctx.writable(5)?;
    let auction = ctx.auction(2, auction_id)?;
    if auction.kind != Kind::ForwardLaunch || auction.status == Status::Cancelled {
        return Err(Error::WrongStatus);
    }
    if owner != auction.creator {
        return Err(Error::Unauthorized);
    }
    if locked_amount == 0 {
        return Err(Error::InvalidAmount);
    }
    if ctx.now < 0 {
        return Err(Error::InvalidCliff);
    }
    let min_cliff = ctx.now.checked_add(MIN_TREASURY_CLIFF_SECS).ok_or(Error::Overflow)?;
    if cliff_ts < min_cliff {
        return Err(Error::CliffTooShort);
    }
    if agent_spender == ZERO_KEY {
        return Err(Error::InvalidKey);
    }
    if epoch_duration_secs <= 0 {
        return Err(Error::InvalidEpochDuration);
    }
    if epoch_spend_cap == 0 {
        return Err(Error::InvalidCaps);
    }

    ctx.token_program(7)?;
    ctx.system_program(8)?;
    let mint_acc = ctx.get(6)?;
    let mint_key = mint_acc.key;
    if mint_key != auction.launch_mint || mint_key == circle_devnet_usdc_mint() {
        return Err(Error::InvalidMint);
    }
    // Standard SPL Token only (rejects Token-2022, uninitialized mints, active mint/freeze
    // authority, zero supply, and < 20% fair-launch auction supply).
    let mint_supply = check_fair_launch_mint(mint_acc, auction.sale_supply)?;
    let allocated = auction.sale_supply.checked_add(locked_amount).ok_or(Error::Overflow)?;
    if allocated > mint_supply {
        return Err(Error::InvalidAmount);
    }

    let src = ctx.token_account(5, &mint_key, Some(&owner))?;
    if src.amount < locked_amount {
        return Err(Error::InsufficientFunds);
    }

    let id_le = auction_id.to_le_bytes();
    let bump = ctx.fresh_pda(3, &[SEED_TREASURY, &id_le, &mint_key])?;
    let (treasury_key, _) = treasury_pda(ctx.program_id, auction_id, &mint_key);
    let vault_bump = ctx.fresh_pda(4, &[SEED_TREASURY_VAULT, &id_le, &mint_key])?;

    ctx.create(
        3,
        vec![SEED_TREASURY.to_vec(), id_le.to_vec(), mint_key.to_vec()],
        bump,
        TREASURY_LEN,
        None,
    );
    ctx.create(
        4,
        vec![SEED_TREASURY_VAULT.to_vec(), id_le.to_vec(), mint_key.to_vec()],
        vault_bump,
        165,
        Some((mint_key, treasury_key)),
    );

    let src_key = ctx.get(5)?.key;
    let vault_key = ctx.get(4)?.key;
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: vault_key,
        authority: TransferAuth::OwnerSigner(owner),
        amount: locked_amount,
    });

    let tv = TreasuryVault {
        auction_id,
        mint: mint_key,
        owner_authority: owner,
        agent_spender,
        locked_amount,
        cliff_ts,
        created_at: ctx.now,
        epoch_duration_secs,
        epoch_spend_cap,
        current_epoch_index: 0,
        current_epoch_spent: 0,
        total_spent: 0,
        bump,
        vault_bump,
    };
    ctx.store(3, tv.encode());
    Ok(())
}

/// Post-cliff, fixed-epoch spend-capped transfer initiated strictly by `agent_spender`.
/// Spend cap resets at each fixed `epoch_duration_secs` boundary from `cliff_ts` (not a sliding window).
fn treasury_agent_spend(ctx: &mut Ctx, auction_id: u64, amount: u64) -> Result<(), Error> {
    // 0 agent_spender(s), 1 treasury(w), 2 treasury_vault(w), 3 destination(w), 4 mint, 5 token_program
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    ctx.writable(2)?;
    ctx.writable(3)?;
    let mut tv = load_treasury(ctx, 1, auction_id)?;
    if signer != tv.agent_spender {
        return Err(Error::Unauthorized);
    }
    if amount == 0 {
        return Err(Error::InvalidAmount);
    }
    if ctx.now < tv.cliff_ts {
        return Err(Error::CliffNotReached);
    }
    if tv.epoch_duration_secs <= 0 {
        return Err(Error::InvalidEpochDuration);
    }
    ctx.token_program(5)?;
    let mint_acc = ctx.get(4)?;
    if mint_acc.key != tv.mint {
        return Err(Error::InvalidMint);
    }
    check_mint(mint_acc, None)?;

    let treasury_key = ctx.get(1)?.key;
    let vault = treasury_vault_checked(ctx, 2, &tv, &treasury_key)?;
    if vault.amount < amount {
        return Err(Error::InsufficientFunds);
    }

    let dest_key = ctx.get(3)?.key;
    let vault_key = ctx.get(2)?.key;
    if dest_key == vault_key {
        return Err(Error::InvalidTokenAccount);
    }
    let dest = ctx.token_account(3, &tv.mint, None)?;
    if dest.owner == treasury_key {
        return Err(Error::InvalidTokenAccount);
    }

    let elapsed = ctx.now.checked_sub(tv.cliff_ts).ok_or(Error::Overflow)?;
    let epoch_index = (elapsed as u64)
        .checked_div(tv.epoch_duration_secs as u64)
        .ok_or(Error::InvalidEpochDuration)?;
    if epoch_index > tv.current_epoch_index {
        tv.current_epoch_index = epoch_index;
        tv.current_epoch_spent = 0;
    }
    let new_spent = tv.current_epoch_spent.checked_add(amount).ok_or(Error::Overflow)?;
    if new_spent > tv.epoch_spend_cap {
        return Err(Error::EpochCapExceeded);
    }
    tv.current_epoch_spent = new_spent;
    tv.total_spent = tv.total_spent.checked_add(amount).ok_or(Error::Overflow)?;
    ctx.store(1, tv.encode());

    ctx.out.transfers.push(TokenTransfer {
        source: vault_key,
        destination: dest_key,
        authority: TransferAuth::Pda {
            seeds: vec![
                SEED_TREASURY.to_vec(),
                auction_id.to_le_bytes().to_vec(),
                tv.mint.to_vec(),
            ],
            bump: tv.bump,
        },
        amount,
    });
    Ok(())
}

/// Post-cliff owner withdrawal from the locked treasury vault.
/// Blocked strictly before `cliff_ts` (0% unlock at TGE) and restricted to `owner_authority`.
fn withdraw_treasury(ctx: &mut Ctx, auction_id: u64, amount: u64) -> Result<(), Error> {
    // 0 owner_authority(s), 1 treasury(w), 2 treasury_vault(w), 3 destination(w), 4 mint, 5 token_program
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    ctx.writable(2)?;
    ctx.writable(3)?;
    let mut tv = load_treasury(ctx, 1, auction_id)?;
    if signer != tv.owner_authority {
        return Err(Error::Unauthorized);
    }
    if amount == 0 {
        return Err(Error::InvalidAmount);
    }
    if ctx.now < tv.cliff_ts {
        return Err(Error::CliffNotReached);
    }
    ctx.token_program(5)?;
    let mint_acc = ctx.get(4)?;
    if mint_acc.key != tv.mint {
        return Err(Error::InvalidMint);
    }
    check_mint(mint_acc, None)?;

    let treasury_key = ctx.get(1)?.key;
    let vault = treasury_vault_checked(ctx, 2, &tv, &treasury_key)?;
    if vault.amount < amount {
        return Err(Error::InsufficientFunds);
    }
    let vault_key = ctx.get(2)?.key;
    let dest_key = ctx.get(3)?.key;
    if dest_key == vault_key {
        return Err(Error::InvalidTokenAccount);
    }
    ctx.token_account(3, &tv.mint, Some(&signer))?;

    tv.total_spent = tv.total_spent.checked_add(amount).ok_or(Error::Overflow)?;
    ctx.store(1, tv.encode());

    ctx.out.transfers.push(TokenTransfer {
        source: vault_key,
        destination: dest_key,
        authority: TransferAuth::Pda {
            seeds: vec![
                SEED_TREASURY.to_vec(),
                auction_id.to_le_bytes().to_vec(),
                tv.mint.to_vec(),
            ],
            bump: tv.bump,
        },
        amount,
    });
    Ok(())
}

/// Owner-only rotation of `agent_spender` and/or `epoch_spend_cap`.
/// `cliff_ts`, `epoch_duration_secs`, `owner_authority`, and `mint` are immutable.
fn update_treasury_agent(
    ctx: &mut Ctx,
    auction_id: u64,
    new_agent_spender: Pubkey,
    new_epoch_spend_cap: u64,
) -> Result<(), Error> {
    // 0 owner_authority(s), 1 treasury(w)
    let signer = ctx.signer(0)?;
    ctx.writable(1)?;
    let mut tv = load_treasury(ctx, 1, auction_id)?;
    if signer != tv.owner_authority {
        return Err(Error::Unauthorized);
    }
    if new_agent_spender == ZERO_KEY {
        return Err(Error::InvalidKey);
    }
    if new_epoch_spend_cap == 0 {
        return Err(Error::InvalidCaps);
    }
    tv.agent_spender = new_agent_spender;
    tv.epoch_spend_cap = new_epoch_spend_cap;
    ctx.store(1, tv.encode());
    Ok(())
}


/// Atomically create a fair-launch ForwardLaunch auction PDA + escrows AND a 365-day 0% TGE
/// keyless TreasuryVault PDA + vault in a single instruction, locking 100% of non-auction supply.
///
/// Security invariants enforced on-chain:
/// - Protocol must not be paused (`config` at index 1).
/// - Launch mint must be a classic SPL Token mint (`TOKEN_PROGRAM_ID`, never Token-2022)
///   with revoked `mint_authority` (Custom(51)), revoked `freeze_authority` (Custom(53)),
///   and non-zero `supply`.
/// - Day-1 auction supply >= 20% of `mint_supply` (Custom(49)).
/// - 100% non-auction supply locked atomically: `locked_amount > 0` AND
///   `sale_supply + locked_amount == mint_supply` (Custom(54) on mismatch), leaving 0 unlocked
///   tokens in the creator wallet on Day 1.
/// - Hard 365-day cliff floor: `cliff_ts >= now + MIN_TREASURY_CLIFF_SECS` (Custom(52)), 0% TGE.
/// - Non-zero `agent_spender`, positive `epoch_duration_secs`, positive `epoch_spend_cap`.
/// - Creator self-bidding remains forbidden on the created ForwardLaunch auction.
#[allow(clippy::too_many_arguments)]
fn create_fair_launch_atomic(
    ctx: &mut Ctx,
    sale_supply: u64,
    max_budget: u64,
    commit_deadline: i64,
    reveal_deadline: i64,
    locked_amount: u64,
    cliff_ts: i64,
    agent_spender: Pubkey,
    epoch_duration_secs: i64,
    epoch_spend_cap: u64,
    min_raise_quote_amount: u64,
) -> Result<(), Error> {
    // 0 seller(s,w), 1 config(w), 2 auction(w), 3 vault(w), 4 launch_vault(w),
    // 5 treasury(w), 6 treasury_vault(w), 7 seller_launch_ata(w),
    // 8 launch_mint, 9 usdc_mint, 10 token_program, 11 system_program
    let seller = ctx.signer(0)?;
    ctx.writable(0)?;
    require_not_paused(ctx)?;
    ctx.writable(2)?;
    ctx.writable(3)?;
    ctx.writable(4)?;
    ctx.writable(5)?;
    ctx.writable(6)?;
    ctx.writable(7)?;

    let cancel_after = check_deadlines(ctx.now, commit_deadline, reveal_deadline)?;
    if sale_supply == 0 || max_budget == 0 || locked_amount == 0 {
        return Err(Error::InvalidAmount);
    }
    if ctx.now < 0 {
        return Err(Error::InvalidCliff);
    }
    let min_cliff = ctx.now.checked_add(MIN_TREASURY_CLIFF_SECS).ok_or(Error::Overflow)?;
    if cliff_ts < min_cliff {
        return Err(Error::CliffTooShort);
    }
    if agent_spender == ZERO_KEY {
        return Err(Error::InvalidKey);
    }
    if epoch_duration_secs <= 0 {
        return Err(Error::InvalidEpochDuration);
    }
    if epoch_spend_cap == 0 {
        return Err(Error::InvalidCaps);
    }

    ctx.usdc_mint(9)?;
    ctx.token_program(10)?;
    ctx.system_program(11)?;

    let launch_mint_acc = ctx.get(8)?;
    let launch_mint = launch_mint_acc.key;
    if launch_mint == circle_devnet_usdc_mint() {
        return Err(Error::InvalidMint);
    }
    // Classic SPL Token only, revoked mint & freeze authority, non-zero supply, >= 20% Day-1 auction supply.
    let mint_supply = check_fair_launch_mint(launch_mint_acc, sale_supply)?;
    // Strict 100% non-auction supply lock: sale_supply + locked_amount MUST equal total on-chain mint_supply.
    let allocated = sale_supply.checked_add(locked_amount).ok_or(Error::Overflow)?;
    if allocated != mint_supply {
        return Err(Error::FullSupplyNotLocked);
    }

    let src = ctx.token_account(7, &launch_mint, Some(&seller))?;
    if src.amount < mint_supply {
        return Err(Error::InsufficientFunds);
    }

    let id = next_auction_id(ctx)?;
    let id_le = id.to_le_bytes();

    // Create ForwardLaunch Auction PDA + USDC vault + Launch token vault
    let auction_bump = ctx.fresh_pda(2, &[SEED_AUCTION, &id_le])?;
    let auction_key = ctx.get(2)?.key;
    ctx.create(2, vec![SEED_AUCTION.to_vec(), id_le.to_vec()], auction_bump, AUCTION_LEN_V2, None);
    let vault_bump = create_vault(ctx, 3, SEED_VAULT, id, circle_devnet_usdc_mint(), auction_key)?;
    create_vault(ctx, 4, SEED_LAUNCH_VAULT, id, launch_mint, auction_key)?;

    // Create keyless 365-day TreasuryVault PDA + Treasury token vault
    let treasury_bump = ctx.fresh_pda(5, &[SEED_TREASURY, &id_le, &launch_mint])?;
    let treasury_key = ctx.get(5)?.key;
    let treasury_vault_bump = ctx.fresh_pda(6, &[SEED_TREASURY_VAULT, &id_le, &launch_mint])?;
    ctx.create(
        5,
        vec![SEED_TREASURY.to_vec(), id_le.to_vec(), launch_mint.to_vec()],
        treasury_bump,
        TREASURY_LEN,
        None,
    );
    ctx.create(
        6,
        vec![SEED_TREASURY_VAULT.to_vec(), id_le.to_vec(), launch_mint.to_vec()],
        treasury_vault_bump,
        165,
        Some((launch_mint, treasury_key)),
    );

    let src_key = ctx.get(7)?.key;
    let lv_key = ctx.get(4)?.key;
    let tv_key = ctx.get(6)?.key;
    // Atomic transfers: sale_supply -> auction launch_vault, locked_amount -> treasury_vault.
    // Creator ends with 0 unlocked launch tokens.
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: lv_key,
        authority: TransferAuth::OwnerSigner(seller),
        amount: sale_supply,
    });
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: tv_key,
        authority: TransferAuth::OwnerSigner(seller),
        amount: locked_amount,
    });

    let mut a = blank_auction(id, Kind::ForwardLaunch, seller, auction_bump, vault_bump);
    a.launch_mint = launch_mint;
    a.max_budget = max_budget;
    a.sale_supply = sale_supply;
    a.commit_deadline = commit_deadline;
    a.reveal_deadline = reveal_deadline;
    a.cancel_after = cancel_after;
    a.min_raise_quote_amount = min_raise_quote_amount;
    ctx.store(2, a.encode());

    let tv = TreasuryVault {
        auction_id: id,
        mint: launch_mint,
        owner_authority: seller,
        agent_spender,
        locked_amount,
        cliff_ts,
        created_at: ctx.now,
        epoch_duration_secs,
        epoch_spend_cap,
        current_epoch_index: 0,
        current_epoch_spent: 0,
        total_spent: 0,
        bump: treasury_bump,
        vault_bump: treasury_vault_bump,
    };
    ctx.store(5, tv.encode());
    Ok(())
}


fn load_lp_reserve(ctx: &Ctx, i: usize, auction_id: u64, launch_mint: &Pubkey) -> Result<LpReserve, Error> {
    ctx.program_owned(i)?;
    let a = ctx.get(i)?;
    let lp = LpReserve::decode(&a.data)?;
    if lp.auction_id != auction_id || lp.launch_mint != *launch_mint {
        return Err(Error::InvalidAccountData);
    }
    let id_le = auction_id.to_le_bytes();
    verify_pda(&a.key, &[SEED_LP_RESERVE, &id_le, launch_mint], lp.bump, ctx.program_id)?;
    Ok(lp)
}

/// Atomic full-supply fair-launch with 365-day keyless TreasuryVault AND Raydium CPMM Auto-LP reserve.
/// Enforces sale_supply + locked_amount + lp_reserve_amount == mint_supply (0% unlocked creator Day-1 supply).
#[allow(clippy::too_many_arguments)]
fn create_fair_launch_atomic_with_lp(
    ctx: &mut Ctx,
    sale_supply: u64,
    max_budget: u64,
    commit_deadline: i64,
    reveal_deadline: i64,
    locked_amount: u64,
    cliff_ts: i64,
    agent_spender: Pubkey,
    epoch_duration_secs: i64,
    epoch_spend_cap: u64,
    min_raise_quote_amount: u64,
    lp_reserve_amount: u64,
    lp_quote_bps: u16,
) -> Result<(), Error> {
    // 0 seller(s,w), 1 config(w), 2 auction(w), 3 vault(w), 4 launch_vault(w),
    // 5 treasury(w), 6 treasury_vault(w), 7 lp_reserve(w), 8 lp_authority,
    // 9 lp_token_vault(w), 10 seller_launch_ata(w), 11 launch_mint, 12 usdc_mint,
    // 13 token_program, 14 system_program
    let seller = ctx.signer(0)?;
    ctx.writable(0)?;
    require_not_paused(ctx)?;
    let cancel_after = check_deadlines(ctx.now, commit_deadline, reveal_deadline)?;
    if sale_supply == 0 || max_budget == 0 || locked_amount == 0 {
        return Err(Error::InvalidAmount);
    }
    if lp_reserve_amount == 0 || lp_quote_bps == 0 || (lp_quote_bps as u128) > BPS_DENOM {
        return Err(Error::InvalidLpConfig);
    }
    // Guarantee any graduated V3 LP auction has strictly positive LP USDC so LP can never be stranded.
    if min_raise_quote_amount == 0 || compute_lp_usdc_amount(min_raise_quote_amount, lp_quote_bps)? == 0 {
        return Err(Error::InvalidLpConfig);
    }
    let min_cliff = ctx.now.checked_add(MIN_TREASURY_CLIFF_SECS).ok_or(Error::Overflow)?;
    if cliff_ts < min_cliff {
        return Err(Error::CliffTooShort);
    }
    if agent_spender == ZERO_KEY {
        return Err(Error::InvalidKey);
    }
    if epoch_duration_secs <= 0 {
        return Err(Error::InvalidEpochDuration);
    }
    if epoch_spend_cap == 0 {
        return Err(Error::InvalidCaps);
    }
    ctx.token_program(13)?;
    ctx.system_program(14)?;
    ctx.usdc_mint(12)?;
    let launch_mint = ctx.get(11)?.key;
    let usdc_mint = ctx.get(12)?.key;
    if launch_mint == usdc_mint {
        return Err(Error::InvalidMint);
    }
    // Classic SPL Token only, revoked mint_authority (51), revoked freeze_authority (53), >= 20% sale_supply (49).
    let mint_supply = check_fair_launch_mint(ctx.get(11)?, sale_supply)?;
    // Enforce 100% full-supply lock across all 3 buckets: 0% remains unlocked in creator wallet on Day 1.
    let total_allocated = sale_supply
        .checked_add(locked_amount)
        .and_then(|s| s.checked_add(lp_reserve_amount))
        .ok_or(Error::Overflow)?;
    if total_allocated != mint_supply {
        return Err(Error::FullSupplyNotLocked);
    }

    let seller_ta = ctx.token_account(10, &launch_mint, Some(&seller))?;
    ctx.writable(10)?;
    if seller_ta.amount < total_allocated {
        return Err(Error::InsufficientFunds);
    }

    let id = next_auction_id(ctx)?;
    let id_le = id.to_le_bytes();
    let auction_bump = ctx.fresh_pda(2, &[SEED_AUCTION, &id_le])?;
    let auction_key = ctx.get(2)?.key;
    let vault_bump = create_vault(ctx, 3, SEED_VAULT, id, usdc_mint, auction_key)?;
    let _launch_vault_bump = create_vault(ctx, 4, SEED_LAUNCH_VAULT, id, launch_mint, auction_key)?;

    let treasury_bump = ctx.fresh_pda(5, &[SEED_TREASURY, &id_le, &launch_mint])?;
    let treasury_key = ctx.get(5)?.key;
    let treasury_vault_bump = ctx.fresh_pda(6, &[SEED_TREASURY_VAULT, &id_le, &launch_mint])?;

    let lp_reserve_bump = ctx.fresh_pda(7, &[SEED_LP_RESERVE, &id_le, &launch_mint])?;
    let (expected_lp_auth, lp_authority_bump) = lp_authority_pda(ctx.program_id, id, &launch_mint);
    let lp_auth_acct = ctx.get(8)?;
    if lp_auth_acct.key != expected_lp_auth {
        return Err(Error::InvalidPda);
    }
    if lp_auth_acct.owner != SYSTEM_PROGRAM_ID || !lp_auth_acct.data.is_empty() {
        return Err(Error::WrongOwner);
    }
    let lp_token_vault_bump = ctx.fresh_pda(9, &[SEED_LP_TOKEN_VAULT, &id_le, &launch_mint])?;

    ctx.create(2, vec![SEED_AUCTION.to_vec(), id_le.to_vec()], auction_bump, AUCTION_LEN_V3, None);
    ctx.create(
        5,
        vec![SEED_TREASURY.to_vec(), id_le.to_vec(), launch_mint.to_vec()],
        treasury_bump,
        TREASURY_LEN,
        None,
    );
    ctx.create(
        6,
        vec![SEED_TREASURY_VAULT.to_vec(), id_le.to_vec(), launch_mint.to_vec()],
        treasury_vault_bump,
        165,
        Some((launch_mint, treasury_key)),
    );
    ctx.create(
        7,
        vec![SEED_LP_RESERVE.to_vec(), id_le.to_vec(), launch_mint.to_vec()],
        lp_reserve_bump,
        LP_RESERVE_LEN,
        None,
    );
    ctx.create(
        9,
        vec![SEED_LP_TOKEN_VAULT.to_vec(), id_le.to_vec(), launch_mint.to_vec()],
        lp_token_vault_bump,
        165,
        Some((launch_mint, expected_lp_auth)),
    );

    let src_key = ctx.get(10)?.key;
    let lv_key = ctx.get(4)?.key;
    let tv_key = ctx.get(6)?.key;
    let lp_tv_key = ctx.get(9)?.key;
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: lv_key,
        authority: TransferAuth::OwnerSigner(seller),
        amount: sale_supply,
    });
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: tv_key,
        authority: TransferAuth::OwnerSigner(seller),
        amount: locked_amount,
    });
    ctx.out.transfers.push(TokenTransfer {
        source: src_key,
        destination: lp_tv_key,
        authority: TransferAuth::OwnerSigner(seller),
        amount: lp_reserve_amount,
    });

    let mut a = blank_auction(id, Kind::ForwardLaunch, seller, auction_bump, vault_bump);
    a.launch_mint = launch_mint;
    a.max_budget = max_budget;
    a.sale_supply = sale_supply;
    a.commit_deadline = commit_deadline;
    a.reveal_deadline = reveal_deadline;
    a.cancel_after = cancel_after;
    a.min_raise_quote_amount = min_raise_quote_amount;
    a.lp_quote_bps = lp_quote_bps;
    a.layout_v2 = true;
    a.layout_v3 = true;
    ctx.store(2, a.encode());

    let tv = TreasuryVault {
        auction_id: id,
        mint: launch_mint,
        owner_authority: seller,
        agent_spender,
        locked_amount,
        cliff_ts,
        created_at: ctx.now,
        epoch_duration_secs,
        epoch_spend_cap,
        current_epoch_index: 0,
        current_epoch_spent: 0,
        total_spent: 0,
        bump: treasury_bump,
        vault_bump: treasury_vault_bump,
    };
    ctx.store(5, tv.encode());

    let lp = LpReserve {
        auction_id: id,
        launch_mint,
        usdc_mint,
        lp_token_amount: lp_reserve_amount,
        lp_quote_bps,
        seeded: false,
        reclaimed: false,
        pool_state: ZERO_KEY,
        usdc_seeded: 0,
        open_time: 0,
        bump: lp_reserve_bump,
        authority_bump: lp_authority_bump,
        token_vault_bump: lp_token_vault_bump,
        quote_vault_bump: 0,
    };
    ctx.store(7, lp.encode());
    Ok(())
}

/// Permissionless single-transaction Raydium CPMM CPI Auto-LP Seeder.
/// Callable by any signer/crank once the ForwardLaunch auction has graduated (Status::Cleared,
/// clearing_done == true, raised >= min_raise_quote_amount).
/// Pins CPI to official Raydium CPMM Devnet program ID, enforces canonical token_0 < token_1
/// ordering, and locks Raydium LP tokens immutably in the ATA of the keyless `lp_authority` PDA.
fn seed_raydium_cpmm_lp(ctx: &mut Ctx, auction_id: u64, fund_lamports: u64) -> Result<(), Error> {
    // 0 caller(s,w), 1 config, 2 auction, 3 vault(w), 4 lp_reserve(w), 5 lp_authority(w),
    // 6 lp_token_vault(w), 7 lp_quote_vault(w), 8 launch_mint, 9 usdc_mint,
    // 10 raydium_cpmm_program, 11 amm_config, 12 raydium_authority, 13 pool_state(w,s*),
    // 14 lp_mint(w), 15 creator_lp_token(w), 16 token_0_vault(w), 17 token_1_vault(w),
    // 18 create_pool_fee(w), 19 observation_state(w), 20 token_program,
    // 21 associated_token_program, 22 system_program, 23 rent_sysvar
    let caller = ctx.signer(0)?;
    ctx.writable(0)?;
    let c = ctx.config(1)?;
    let a = ctx.auction(2, auction_id)?;
    if a.kind != Kind::ForwardLaunch || a.status != Status::Cleared || !a.clearing_done {
        return Err(Error::WrongStatus);
    }
    if a.min_raise_quote_amount > 0 && a.raised < a.min_raise_quote_amount {
        return Err(Error::WrongStatus);
    }
    if a.lp_quote_bps == 0 {
        return Err(Error::InvalidLpConfig);
    }

    ctx.writable(3)?;
    ctx.writable(4)?;
    ctx.writable(5)?;
    ctx.writable(6)?;
    ctx.writable(7)?;
    ctx.writable(13)?;
    ctx.writable(14)?;
    ctx.writable(15)?;
    ctx.writable(16)?;
    ctx.writable(17)?;
    ctx.writable(18)?;
    ctx.writable(19)?;

    ctx.token_program(20)?;
    if ctx.get(21)?.key != associated_token_program_id() {
        return Err(Error::InvalidTokenProgram);
    }
    ctx.system_program(22)?;
    if ctx.get(23)?.key != sysvar_rent_id() {
        return Err(Error::InvalidAccountData);
    }

    // Strict pinned Raydium CPMM Devnet program ID, AMM config, and pool creation fee receiver.
    let raydium_pid = raydium_cpmm_devnet_program_id();
    if ctx.get(10)?.key != raydium_pid {
        return Err(Error::InvalidRaydiumProgram);
    }
    let amm_config_key = ctx.get(11)?.key;
    if amm_config_key != raydium_cpmm_devnet_amm_config() {
        return Err(Error::InvalidLpConfig);
    }
    let create_pool_fee_key = ctx.get(18)?.key;
    if create_pool_fee_key != raydium_cpmm_devnet_create_pool_fee() {
        return Err(Error::InvalidLpConfig);
    }

    if ctx.get(8)?.key != a.launch_mint || ctx.get(9)?.key != c.usdc_mint {
        return Err(Error::InvalidMint);
    }
    if a.launch_mint == c.usdc_mint {
        return Err(Error::InvalidMint);
    }

    let mut lp = load_lp_reserve(ctx, 4, auction_id, &a.launch_mint)?;
    if lp.usdc_mint != c.usdc_mint || lp.lp_quote_bps != a.lp_quote_bps {
        return Err(Error::InvalidLpConfig);
    }
    if lp.seeded || lp.reclaimed {
        return Err(Error::LpAlreadySeeded);
    }

    let id_le = auction_id.to_le_bytes();
    let lp_auth_acct = ctx.get(5)?;
    verify_pda(
        &lp_auth_acct.key,
        &[SEED_LP_AUTHORITY, &id_le, &a.launch_mint],
        lp.authority_bump,
        ctx.program_id,
    )?;
    // Must be SystemProgram-owned with 0 bytes of data so Raydium's system_program::transfer/create_account
    // from lp_authority succeeds on-chain.
    if lp_auth_acct.owner != SYSTEM_PROGRAM_ID || !lp_auth_acct.data.is_empty() {
        return Err(Error::WrongOwner);
    }
    let lp_authority_key = lp_auth_acct.key;

    // Verify LP launch token vault PDA & balance.
    let lp_token_vault_key = ctx.get(6)?.key;
    verify_pda(
        &lp_token_vault_key,
        &[SEED_LP_TOKEN_VAULT, &id_le, &a.launch_mint],
        lp.token_vault_bump,
        ctx.program_id,
    )?;
    let lp_tv = ctx.token_account(6, &a.launch_mint, Some(&lp_authority_key))?;
    if lp.lp_token_amount == 0 || lp_tv.amount < lp.lp_token_amount {
        return Err(Error::InsufficientFunds);
    }

    // Compute exact LP USDC share (identical math to settle_creator -> zero double-withdraw).
    let lp_usdc_amount = compute_lp_usdc_amount(a.raised, lp.lp_quote_bps)?;
    if lp_usdc_amount == 0 {
        return Err(Error::InvalidAmount);
    }
    let auction_vault = ctx.vault(3, auction_id, &a, false)?;
    if auction_vault.amount < lp_usdc_amount {
        return Err(Error::InsufficientFunds);
    }

    // Verify immutable LP lock: creator_lp_token MUST be the canonical ATA of (lp_authority, lp_mint).
    let lp_mint_key = ctx.get(14)?.key;
    let atp_id = associated_token_program_id();
    let (expected_lp_ata, _) =
        find_program_address(&[&lp_authority_key, &TOKEN_PROGRAM_ID, &lp_mint_key], &atp_id)
            .ok_or(Error::InvalidLpRecipient)?;
    if ctx.get(15)?.key != expected_lp_ata {
        return Err(Error::InvalidLpRecipient);
    }

    // Create fresh lp_quote_vault PDA owned by lp_authority for USDC.
    let lp_quote_vault_bump = ctx.fresh_pda(7, &[SEED_LP_QUOTE_VAULT, &id_le, &a.launch_mint])?;
    let lp_quote_vault_key = ctx.get(7)?.key;
    ctx.create(
        7,
        vec![SEED_LP_QUOTE_VAULT.to_vec(), id_le.to_vec(), a.launch_mint.to_vec()],
        lp_quote_vault_bump,
        165,
        Some((c.usdc_mint, lp_authority_key)),
    );

    // Canonical Raydium CPMM token ordering: token_0_mint < token_1_mint lexicographically by pubkey bytes.
    let (token_0_mint, token_1_mint, creator_token_0, creator_token_1, init_amount_0, init_amount_1) =
        if a.launch_mint < c.usdc_mint {
            (
                a.launch_mint,
                c.usdc_mint,
                lp_token_vault_key,
                lp_quote_vault_key,
                lp.lp_token_amount,
                lp_usdc_amount,
            )
        } else {
            (
                c.usdc_mint,
                a.launch_mint,
                lp_quote_vault_key,
                lp_token_vault_key,
                lp_usdc_amount,
                lp.lp_token_amount,
            )
        };

    // Pin canonical Raydium CPMM pool_state PDA so no caller can spoof pool/config.
    let pool_state_acct = ctx.get(13)?;
    let pool_state_key = pool_state_acct.key;
    let pool_state_is_signer = pool_state_acct.is_signer;
    let (expected_pool_state, _) = find_program_address(
        &[b"pool", &amm_config_key, &token_0_mint, &token_1_mint],
        &raydium_pid,
    )
    .ok_or(Error::InvalidLpConfig)?;
    if pool_state_key != expected_pool_state {
        return Err(Error::InvalidLpConfig);
    }

    // Fund keyless lp_authority PDA from caller for Raydium rent + pool creation fee (executed before Raydium CPI).
    if fund_lamports > 0 {
        if ctx.get(0)?.lamports < fund_lamports {
            return Err(Error::InsufficientFunds);
        }
        ctx.out.lamport_transfers.push(LamportTransfer {
            from: caller,
            to: lp_authority_key,
            amount: fund_lamports,
        });
    }

    // Hard-set open_time = 0 strictly on-chain (immediate trading upon graduation — zero griefing vector).
    let open_time: u64 = 0;

    // Checks-Effects-Interactions: mark seeded BEFORE transfers and external CPI.
    lp.seeded = true;
    lp.pool_state = pool_state_key;
    lp.usdc_seeded = lp_usdc_amount;
    lp.open_time = open_time;
    lp.quote_vault_bump = lp_quote_vault_bump;
    ctx.store(4, lp.encode());

    // Transfer earmarked USDC from auction vault -> lp_quote_vault via auction PDA signer.
    let auction_vault_key = ctx.get(3)?.key;
    ctx.out.transfers.push(TokenTransfer {
        source: auction_vault_key,
        destination: lp_quote_vault_key,
        authority: TransferAuth::Pda {
            seeds: vec![SEED_AUCTION.to_vec(), id_le.to_vec()],
            bump: a.bump,
        },
        amount: lp_usdc_amount,
    });

    // Build exact 32-byte Raydium cp-swap initialize instruction payload.
    let mut cpi_data = Vec::with_capacity(32);
    cpi_data.extend_from_slice(&RAYDIUM_CPMM_INIT_DISCRIMINATOR);
    cpi_data.extend_from_slice(&init_amount_0.to_le_bytes());
    cpi_data.extend_from_slice(&init_amount_1.to_le_bytes());
    cpi_data.extend_from_slice(&open_time.to_le_bytes());

    let raydium_auth_key = ctx.get(12)?.key;
    let token_0_vault_key = ctx.get(16)?.key;
    let token_1_vault_key = ctx.get(17)?.key;
    let observation_state_key = ctx.get(19)?.key;
    let rent_key = sysvar_rent_id();

    // Exact 20-account Raydium CPMM Initialize layout.
    let cpi_accounts = vec![
        ExternalCpiMeta { key: lp_authority_key, is_signer: true, is_writable: true }, // 1. creator
        ExternalCpiMeta { key: amm_config_key, is_signer: false, is_writable: false }, // 2. amm_config
        ExternalCpiMeta { key: raydium_auth_key, is_signer: false, is_writable: false }, // 3. authority
        ExternalCpiMeta { key: pool_state_key, is_signer: pool_state_is_signer, is_writable: true }, // 4. pool_state
        ExternalCpiMeta { key: token_0_mint, is_signer: false, is_writable: false }, // 5. token_0_mint
        ExternalCpiMeta { key: token_1_mint, is_signer: false, is_writable: false }, // 6. token_1_mint
        ExternalCpiMeta { key: lp_mint_key, is_signer: false, is_writable: true }, // 7. lp_mint
        ExternalCpiMeta { key: creator_token_0, is_signer: false, is_writable: true }, // 8. creator_token_0
        ExternalCpiMeta { key: creator_token_1, is_signer: false, is_writable: true }, // 9. creator_token_1
        ExternalCpiMeta { key: expected_lp_ata, is_signer: false, is_writable: true }, // 10. creator_lp_token
        ExternalCpiMeta { key: token_0_vault_key, is_signer: false, is_writable: true }, // 11. token_0_vault
        ExternalCpiMeta { key: token_1_vault_key, is_signer: false, is_writable: true }, // 12. token_1_vault
        ExternalCpiMeta { key: create_pool_fee_key, is_signer: false, is_writable: true }, // 13. create_pool_fee
        ExternalCpiMeta { key: observation_state_key, is_signer: false, is_writable: true }, // 14. observation_state
        ExternalCpiMeta { key: TOKEN_PROGRAM_ID, is_signer: false, is_writable: false }, // 15. token_program
        ExternalCpiMeta { key: TOKEN_PROGRAM_ID, is_signer: false, is_writable: false }, // 16. token_0_program
        ExternalCpiMeta { key: TOKEN_PROGRAM_ID, is_signer: false, is_writable: false }, // 17. token_1_program
        ExternalCpiMeta { key: atp_id, is_signer: false, is_writable: false }, // 18. associated_token_program
        ExternalCpiMeta { key: SYSTEM_PROGRAM_ID, is_signer: false, is_writable: false }, // 19. system_program
        ExternalCpiMeta { key: rent_key, is_signer: false, is_writable: false }, // 20. rent
    ];

    ctx.out.external_cpis.push(ExternalCpi {
        program_id: raydium_pid,
        accounts: cpi_accounts,
        data: cpi_data,
        signer_seeds: vec![
            SEED_LP_AUTHORITY.to_vec(),
            id_le.to_vec(),
            a.launch_mint.to_vec(),
        ],
        signer_bump: lp.authority_bump,
    });
    Ok(())
}

/// Clean wind-down reclaim of unused LP reserve launch tokens ONLY when a ForwardLaunch auction
/// transitions to Status::Cancelled (missed min_raise_quote_amount or emergency cancel).
/// Permissionless push-capable: destination MUST be an SPL Token account owned by auction.creator.
fn reclaim_cancelled_lp_reserve(ctx: &mut Ctx, auction_id: u64) -> Result<(), Error> {
    // 0 caller(s), 1 config, 2 auction, 3 lp_reserve(w), 4 lp_authority, 5 lp_token_vault(w),
    // 6 destination(w), 7 token_program
    let _caller = ctx.signer(0)?;
    let _c = ctx.config(1)?;
    let a = ctx.auction(2, auction_id)?;
    if a.kind != Kind::ForwardLaunch || a.status != Status::Cancelled {
        return Err(Error::WrongStatus);
    }
    ctx.writable(3)?;
    ctx.writable(5)?;
    ctx.writable(6)?;
    ctx.token_program(7)?;

    let mut lp = load_lp_reserve(ctx, 3, auction_id, &a.launch_mint)?;
    if lp.seeded || lp.reclaimed {
        return Err(Error::LpAlreadySeeded);
    }

    let id_le = auction_id.to_le_bytes();
    let lp_authority_key = ctx.get(4)?.key;
    verify_pda(
        &lp_authority_key,
        &[SEED_LP_AUTHORITY, &id_le, &a.launch_mint],
        lp.authority_bump,
        ctx.program_id,
    )?;
    let lp_token_vault_key = ctx.get(5)?.key;
    verify_pda(
        &lp_token_vault_key,
        &[SEED_LP_TOKEN_VAULT, &id_le, &a.launch_mint],
        lp.token_vault_bump,
        ctx.program_id,
    )?;
    let lp_tv = ctx.token_account(5, &a.launch_mint, Some(&lp_authority_key))?;
    if lp.lp_token_amount == 0 || lp_tv.amount < lp.lp_token_amount {
        return Err(Error::InsufficientFunds);
    }
    // Strictly lock destination owner to auction.creator — zero fund redirection possible.
    let _dst = ctx.token_account(6, &a.launch_mint, Some(&a.creator))?;
    let dst_key = ctx.get(6)?.key;

    lp.reclaimed = true;
    ctx.store(3, lp.encode());

    ctx.out.transfers.push(TokenTransfer {
        source: lp_token_vault_key,
        destination: dst_key,
        authority: TransferAuth::Pda {
            seeds: vec![
                SEED_LP_AUTHORITY.to_vec(),
                id_le.to_vec(),
                a.launch_mint.to_vec(),
            ],
            bump: lp.authority_bump,
        },
        amount: lp.lp_token_amount,
    });
    Ok(())
}

/// After executing token transfers, verify exact balance deltas.
pub fn verify_deltas(
    before: &[(Pubkey, u64)],
    after: &[(Pubkey, u64)],
    transfers: &[TokenTransfer],
) -> Result<(), Error> {
    use std::collections::BTreeMap;
    let mut expected: BTreeMap<Pubkey, i128> = BTreeMap::new();
    for t in transfers {
        if t.source == t.destination {
            return Err(Error::InvalidTokenAccount);
        }
        *expected.entry(t.source).or_insert(0) -= t.amount as i128;
        *expected.entry(t.destination).or_insert(0) += t.amount as i128;
    }
    for (k, b) in before {
        let a = after.iter().find(|(x, _)| x == k).map(|(_, v)| *v).ok_or(Error::MissingAccount)?;
        let delta = a as i128 - *b as i128;
        if delta != *expected.get(k).unwrap_or(&0) {
            return Err(Error::BalanceDeltaMismatch);
        }
    }
    Ok(())
}
