//! Fixed little-endian account layouts and instruction codec shared by the state machine
//! and the SBF entrypoint. Every decoder rejects wrong lengths and unknown tags.

use crate::error::Error;

pub type Pubkey = [u8; 32];

pub const CONFIG_LEN: usize = 1 + 1 + 32 + 32 + 8 + 8 + 1; // 83
pub const AUCTION_LEN: usize = 185 + 1 + 1 + 32 * 64; // 2235, V1 layout (live Devnet Auctions #3 & #4)
pub const AUCTION_LEN_V2: usize = AUCTION_LEN + 8; // 2243, V2 layout (+ trailing u64 min_raise_quote_amount)
pub const AUCTION_LEN_V3: usize = AUCTION_LEN_V2 + 2; // 2245, V3 layout (+ trailing u16 lp_quote_bps)
pub const LP_RESERVE_LEN: usize = 1 + 8 + 32 + 32 + 8 + 2 + 1 + 1 + 32 + 8 + 8 + 1 + 1 + 1 + 1; // 137
pub const BID_LEN: usize = 1 + 8 + 32 + 32 + 8 + 1 + 8 + 8 + 8 + 1 + 1; // 108
pub const CREDIT_LEN: usize = 1 + 8 + 32 + 32 + 8 + 1; // 82
pub const AGENT_LEN: usize = 1 + 32 + 32 + 32 + 8 + 8 + 8 + 4 + 32 + 1 + 8 + 25 * 16 + 1; // 567
pub const TREASURY_LEN: usize = 1 + 8 + 32 + 32 + 32 + 8 + 8 + 8 + 8 + 8 + 8 + 8 + 8 + 1 + 1; // 171

pub const TAG_CONFIG: u8 = 1;
pub const TAG_AUCTION: u8 = 2;
pub const TAG_BID: u8 = 3;
pub const TAG_CREDIT: u8 = 4;
pub const TAG_AGENT: u8 = 5;
pub const TAG_TREASURY: u8 = 6;
pub const TAG_LP_RESERVE: u8 = 7;

pub struct Reader<'a> {
    b: &'a [u8],
    o: usize,
}

impl<'a> Reader<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Reader { b, o: 0 }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], Error> {
        let end = self.o.checked_add(n).ok_or(Error::InvalidInstruction)?;
        if end > self.b.len() {
            return Err(Error::InvalidInstruction);
        }
        let s = &self.b[self.o..end];
        self.o = end;
        Ok(s)
    }
    pub fn u8(&mut self) -> Result<u8, Error> {
        Ok(self.take(1)?[0])
    }
    pub fn bool(&mut self) -> Result<bool, Error> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(Error::InvalidAccountData),
        }
    }
    pub fn u16(&mut self) -> Result<u16, Error> {
        let s = self.take(2)?;
        Ok(u16::from_le_bytes([s[0], s[1]]))
    }
    pub fn u32(&mut self) -> Result<u32, Error> {
        let s = self.take(4)?;
        Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    pub fn u64(&mut self) -> Result<u64, Error> {
        let s = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(s);
        Ok(u64::from_le_bytes(a))
    }
    pub fn i64(&mut self) -> Result<i64, Error> {
        Ok(self.u64()? as i64)
    }
    pub fn key(&mut self) -> Result<Pubkey, Error> {
        let s = self.take(32)?;
        let mut a = [0u8; 32];
        a.copy_from_slice(s);
        Ok(a)
    }
    pub fn done(&self) -> bool {
        self.o == self.b.len()
    }
}

#[derive(Default)]
pub struct Writer {
    pub b: Vec<u8>,
}
impl Writer {
    pub fn u8(&mut self, v: u8) {
        self.b.push(v);
    }
    pub fn bool(&mut self, v: bool) {
        self.b.push(if v { 1 } else { 0 });
    }
    pub fn u16(&mut self, v: u16) {
        self.b.extend_from_slice(&v.to_le_bytes());
    }
    pub fn u32(&mut self, v: u32) {
        self.b.extend_from_slice(&v.to_le_bytes());
    }
    pub fn u64(&mut self, v: u64) {
        self.b.extend_from_slice(&v.to_le_bytes());
    }
    pub fn i64(&mut self, v: i64) {
        self.b.extend_from_slice(&v.to_le_bytes());
    }
    pub fn key(&mut self, v: &Pubkey) {
        self.b.extend_from_slice(v);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub bump: u8,
    pub pause_authority: Pubkey,
    pub usdc_mint: Pubkey,
    pub chain_id: u64,
    pub next_id: u64,
    pub paused_new: bool,
}

impl Config {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(TAG_CONFIG);
        w.u8(self.bump);
        w.key(&self.pause_authority);
        w.key(&self.usdc_mint);
        w.u64(self.chain_id);
        w.u64(self.next_id);
        w.bool(self.paused_new);
        w.b
    }
    pub fn decode(d: &[u8]) -> Result<Self, Error> {
        if d.len() != CONFIG_LEN || d[0] != TAG_CONFIG {
            return Err(Error::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Config {
            bump: r.u8()?,
            pause_authority: r.key()?,
            usdc_mint: r.key()?,
            chain_id: r.u64()?,
            next_id: r.u64()?,
            paused_new: r.bool()?,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    ForwardLaunch = 0,
    ReverseAgent = 1,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Open = 0,
    Cleared = 1,
    Cancelled = 2,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Auction {
    pub id: u64,
    pub kind: Kind,
    pub status: Status,
    pub creator: Pubkey,
    pub launch_mint: Pubkey,
    pub max_budget: u64,
    pub sale_supply: u64,
    pub commit_deadline: i64,
    pub reveal_deadline: i64,
    pub cancel_after: i64,
    pub clearing_price: u64,
    pub raised: u64,
    pub sold: u64,
    pub winner: Pubkey,
    pub winning_bid: u64,
    pub bump: u8,
    pub vault_bump: u8,
    pub bidder_count: u32,
    pub creator_settled: bool,
    pub clearing_done: bool,
    pub bidders: Vec<Pubkey>,
    /// Minimum USDC quote raise required for ForwardLaunch graduation (0 = no floor).
    pub min_raise_quote_amount: u64,
    /// Basis points (0..=10000) of raised USDC earmarked for Raydium CPMM Auto-LP (0 = no auto-LP).
    pub lp_quote_bps: u16,
    /// True for >=2243-byte V2/V3 accounts; false for legacy 2235-byte V1 accounts (preserves exact byte length on re-encode).
    pub layout_v2: bool,
    /// True for 2245-byte V3 accounts carrying trailing u16 lp_quote_bps.
    pub layout_v3: bool,
}

pub const ZERO_KEY: Pubkey = [0u8; 32];

impl Auction {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(TAG_AUCTION);
        w.u64(self.id);
        w.u8(self.kind as u8);
        w.u8(self.status as u8);
        w.key(&self.creator);
        w.key(&self.launch_mint);
        w.u64(self.max_budget);
        w.u64(self.sale_supply);
        w.i64(self.commit_deadline);
        w.i64(self.reveal_deadline);
        w.i64(self.cancel_after);
        w.u64(self.clearing_price);
        w.u64(self.raised);
        w.u64(self.sold);
        w.key(&self.winner);
        w.u64(self.winning_bid);
        w.u8(self.bump);
        w.u8(self.vault_bump);
        w.u32(self.bidder_count);
        w.bool(self.creator_settled);
        w.bool(self.clearing_done);
        for i in 0..64 {
            let k = self.bidders.get(i).copied().unwrap_or(ZERO_KEY);
            w.key(&k);
        }
        if self.layout_v2 || self.layout_v3 {
            w.u64(self.min_raise_quote_amount);
        }
        if self.layout_v3 {
            w.u16(self.lp_quote_bps);
        }
        w.b
    }
    pub fn decode(d: &[u8]) -> Result<Self, Error> {
        let (layout_v2, layout_v3) = if d.len() == AUCTION_LEN {
            (false, false)
        } else if d.len() == AUCTION_LEN_V2 {
            (true, false)
        } else if d.len() == AUCTION_LEN_V3 {
            (true, true)
        } else {
            return Err(Error::InvalidAccountData);
        };
        if d[0] != TAG_AUCTION {
            return Err(Error::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        let id = r.u64()?;
        let kind = match r.u8()? {
            0 => Kind::ForwardLaunch,
            1 => Kind::ReverseAgent,
            _ => return Err(Error::InvalidAccountData),
        };
        let status = match r.u8()? {
            0 => Status::Open,
            1 => Status::Cleared,
            2 => Status::Cancelled,
            _ => return Err(Error::InvalidAccountData),
        };
        Ok(Auction {
            id,
            kind,
            status,
            creator: r.key()?,
            launch_mint: r.key()?,
            max_budget: r.u64()?,
            sale_supply: r.u64()?,
            commit_deadline: r.i64()?,
            reveal_deadline: r.i64()?,
            cancel_after: r.i64()?,
            clearing_price: r.u64()?,
            raised: r.u64()?,
            sold: r.u64()?,
            winner: r.key()?,
            winning_bid: r.u64()?,
            bump: r.u8()?,
            vault_bump: r.u8()?,
            bidder_count: r.u32()?,
            creator_settled: r.bool()?,
            clearing_done: r.bool()?,
            bidders: {
                let mut v = Vec::with_capacity(64);
                for _ in 0..64 {
                    v.push(r.key()?);
                }
                v
            },
            min_raise_quote_amount: if layout_v2 { r.u64()? } else { 0 },
            lp_quote_bps: if layout_v3 { r.u16()? } else { 0 },
            layout_v2,
            layout_v3,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bid {
    pub auction_id: u64,
    pub bidder: Pubkey,
    pub commitment: [u8; 32],
    pub escrowed: u64,
    pub revealed: bool,
    pub amount: u64,
    pub allocation: u64,
    pub payment: u64,
    pub settled: bool,
    pub bump: u8,
}

impl Bid {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(TAG_BID);
        w.u64(self.auction_id);
        w.key(&self.bidder);
        w.key(&self.commitment);
        w.u64(self.escrowed);
        w.bool(self.revealed);
        w.u64(self.amount);
        w.u64(self.allocation);
        w.u64(self.payment);
        w.bool(self.settled);
        w.u8(self.bump);
        w.b
    }
    pub fn decode(d: &[u8]) -> Result<Self, Error> {
        if d.len() != BID_LEN || d[0] != TAG_BID {
            return Err(Error::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Bid {
            auction_id: r.u64()?,
            bidder: r.key()?,
            commitment: r.key()?,
            escrowed: r.u64()?,
            revealed: r.bool()?,
            amount: r.u64()?,
            allocation: r.u64()?,
            payment: r.u64()?,
            settled: r.bool()?,
            bump: r.u8()?,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Credit {
    pub auction_id: u64,
    pub owner: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub bump: u8,
}

impl Credit {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(TAG_CREDIT);
        w.u64(self.auction_id);
        w.key(&self.owner);
        w.key(&self.mint);
        w.u64(self.amount);
        w.u8(self.bump);
        w.b
    }
    pub fn decode(d: &[u8]) -> Result<Self, Error> {
        if d.len() != CREDIT_LEN || d[0] != TAG_CREDIT {
            return Err(Error::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Credit {
            auction_id: r.u64()?,
            owner: r.key()?,
            mint: r.key()?,
            amount: r.u64()?,
            bump: r.u8()?,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HourBucket {
    pub hour_id: u64,
    pub amount: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Agent {
    pub owner: Pubkey,
    pub authority: Pubkey,
    pub usdc_mint: Pubkey,
    pub per_call_cap: u64,
    pub daily_cap: u64,
    pub nonce: u64,
    pub rotation_count: u32,
    pub pq_policy: [u8; 32],
    pub pq_required: bool,
    pub total_spent: u64,
    pub buckets: Vec<HourBucket>,
    pub bump: u8,
}

impl Agent {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(TAG_AGENT);
        w.key(&self.owner);
        w.key(&self.authority);
        w.key(&self.usdc_mint);
        w.u64(self.per_call_cap);
        w.u64(self.daily_cap);
        w.u64(self.nonce);
        w.u32(self.rotation_count);
        w.key(&self.pq_policy);
        w.bool(self.pq_required);
        w.u64(self.total_spent);
        for b in self.buckets.iter() {
            w.u64(b.hour_id);
            w.u64(b.amount);
        }
        w.u8(self.bump);
        w.b
    }
    pub fn decode(d: &[u8]) -> Result<Self, Error> {
        if d.len() != AGENT_LEN || d[0] != TAG_AGENT {
            return Err(Error::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        let owner = r.key()?;
        let authority = r.key()?;
        let usdc_mint = r.key()?;
        let per_call_cap = r.u64()?;
        let daily_cap = r.u64()?;
        let nonce = r.u64()?;
        let rotation_count = r.u32()?;
        let pq_policy = r.key()?;
        let pq_required = r.bool()?;
        let total_spent = r.u64()?;
        let mut buckets = Vec::with_capacity(25);
        for _ in 0..25 {
            buckets.push(HourBucket { hour_id: r.u64()?, amount: r.u64()? });
        }
        let bump = r.u8()?;
        Ok(Agent {
            owner,
            authority,
            usdc_mint,
            per_call_cap,
            daily_cap,
            nonce,
            rotation_count,
            pq_policy,
            pq_required,
            total_spent,
            buckets,
            bump,
        })
    }
}


/// Program-owned locked dev/treasury + spend-capped AI-agent vault PDA.
/// Authorities are clean 32-byte Solana Pubkeys (no custom PQ crypto) ready for
/// Solana's native Q1 2027 PQ upgrade (SIMD-0759 / SIMD-0772).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreasuryVault {
    pub auction_id: u64,
    pub mint: Pubkey,
    pub owner_authority: Pubkey,
    pub agent_spender: Pubkey,
    pub locked_amount: u64,
    pub cliff_ts: i64,
    pub created_at: i64,
    pub epoch_duration_secs: i64,
    pub epoch_spend_cap: u64,
    pub current_epoch_index: u64,
    pub current_epoch_spent: u64,
    pub total_spent: u64,
    pub bump: u8,
    pub vault_bump: u8,
}

impl TreasuryVault {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(TAG_TREASURY);
        w.u64(self.auction_id);
        w.key(&self.mint);
        w.key(&self.owner_authority);
        w.key(&self.agent_spender);
        w.u64(self.locked_amount);
        w.i64(self.cliff_ts);
        w.i64(self.created_at);
        w.i64(self.epoch_duration_secs);
        w.u64(self.epoch_spend_cap);
        w.u64(self.current_epoch_index);
        w.u64(self.current_epoch_spent);
        w.u64(self.total_spent);
        w.u8(self.bump);
        w.u8(self.vault_bump);
        w.b
    }
    pub fn decode(d: &[u8]) -> Result<Self, Error> {
        if d.len() != TREASURY_LEN || d[0] != TAG_TREASURY {
            return Err(Error::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(TreasuryVault {
            auction_id: r.u64()?,
            mint: r.key()?,
            owner_authority: r.key()?,
            agent_spender: r.key()?,
            locked_amount: r.u64()?,
            cliff_ts: r.i64()?,
            created_at: r.i64()?,
            epoch_duration_secs: r.i64()?,
            epoch_spend_cap: r.u64()?,
            current_epoch_index: r.u64()?,
            current_epoch_spent: r.u64()?,
            total_spent: r.u64()?,
            bump: r.u8()?,
            vault_bump: r.u8()?,
        })
    }
}

/// Instruction set. Tag byte followed by fixed-width little-endian arguments.

/// Program-owned companion account tracking an atomic fair-launch's Raydium CPMM Auto-LP reserve.
/// LP tokens minted by Raydium CPMM are permanently locked in the ATA of the keyless `lp_authority`
/// PDA (zero withdrawal instruction exists anywhere in this program).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LpReserve {
    pub auction_id: u64,
    pub launch_mint: Pubkey,
    pub usdc_mint: Pubkey,
    pub lp_token_amount: u64,
    pub lp_quote_bps: u16,
    pub seeded: bool,
    pub reclaimed: bool,
    pub pool_state: Pubkey,
    pub usdc_seeded: u64,
    pub open_time: u64,
    pub bump: u8,
    pub authority_bump: u8,
    pub token_vault_bump: u8,
    pub quote_vault_bump: u8,
}

impl LpReserve {
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        w.u8(TAG_LP_RESERVE);
        w.u64(self.auction_id);
        w.key(&self.launch_mint);
        w.key(&self.usdc_mint);
        w.u64(self.lp_token_amount);
        w.u16(self.lp_quote_bps);
        w.bool(self.seeded);
        w.bool(self.reclaimed);
        w.key(&self.pool_state);
        w.u64(self.usdc_seeded);
        w.u64(self.open_time);
        w.u8(self.bump);
        w.u8(self.authority_bump);
        w.u8(self.token_vault_bump);
        w.u8(self.quote_vault_bump);
        w.b
    }
    pub fn decode(d: &[u8]) -> Result<Self, Error> {
        if d.len() != LP_RESERVE_LEN || d[0] != TAG_LP_RESERVE {
            return Err(Error::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(LpReserve {
            auction_id: r.u64()?,
            launch_mint: r.key()?,
            usdc_mint: r.key()?,
            lp_token_amount: r.u64()?,
            lp_quote_bps: r.u16()?,
            seeded: r.bool()?,
            reclaimed: r.bool()?,
            pool_state: r.key()?,
            usdc_seeded: r.u64()?,
            open_time: r.u64()?,
            bump: r.u8()?,
            authority_bump: r.u8()?,
            token_vault_bump: r.u8()?,
            quote_vault_bump: r.u8()?,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Instruction {
    /// payer(s,w), config(w, PDA ["config"]), usdc_mint, token_program, system_program; args: pause_authority
    Initialize { pause_authority: Pubkey },
    /// pause_authority(s), config(w); args: paused
    SetPauseNew { paused: bool },
    /// seller(s,w), config(w), auction(w), vault(w), launch_vault(w), seller_launch_ata, launch_mint, usdc_mint, token_program, system_program
    CreateForwardLaunch {
        sale_supply: u64,
        max_budget: u64,
        commit_deadline: i64,
        reveal_deadline: i64,
        min_raise_quote_amount: u64,
    },
    /// poster(s,w), config(w), auction(w), vault(w), poster_usdc_ata, usdc_mint, token_program, system_program
    CreateReverseAuction { max_budget: u64, commit_deadline: i64, reveal_deadline: i64 },
    /// bidder(s,w), config, auction(w), bid(w), vault(w), bidder_usdc_ata, usdc_mint, token_program, system_program
    CommitBid { auction_id: u64, commitment: [u8; 32] },
    /// bidder(s), config, auction, bid(w)
    RevealBid { auction_id: u64, amount: u64, salt: [u8; 32] },
    /// caller, config, auction(w), vault(w), launch_vault(w)
    ClearAuction { auction_id: u64 },
    /// caller, config, auction(w)
    EmergencyCancel { auction_id: u64 },
    /// owner(s), config, auction, bid(w), credit(w), system_program
    SettleBid { auction_id: u64 },
    SettleCreator { auction_id: u64 },
    /// owner(s,w), config, auction, credit(w), vault(w), launch_vault(w), destination, mint, token_program
    Claim { auction_id: u64 },
    /// owner(s,w), agent(w), usdc_mint, token_program, system_program
    InitAgent { authority: Pubkey, per_call_cap: u64, daily_cap: u64 },
    /// authority(s), agent(w), agent_vault, vault_authority(PDA), destination, usdc_mint, token_program
    AgentSpend { amount: u64, nonce: u64, pq_policy: [u8; 32] },
    /// authority(s), agent(w)
    RotateAuthority { new_authority: Pubkey },
    /// authority(s), agent(w)
    SetCaps { per_call_cap: u64, daily_cap: u64 },
    /// authority(s), agent(w)
    SetPqPolicy { policy: [u8; 32], required: bool },
    /// owner(s), agent, agent_vault, vault_authority(PDA), destination, usdc_mint, token_program
    AgentOwnerWithdraw { amount: u64 },
    /// owner_authority(s,w), config, auction, treasury(w), treasury_vault(w), owner_token_ata(w), mint, token_program, system_program
    CreateTreasuryVault {
        auction_id: u64,
        locked_amount: u64,
        cliff_ts: i64,
        agent_spender: Pubkey,
        epoch_duration_secs: i64,
        epoch_spend_cap: u64,
    },
    /// agent_spender(s), treasury(w), treasury_vault(w), destination(w), mint, token_program
    TreasuryAgentSpend { auction_id: u64, amount: u64 },
    /// owner_authority(s), treasury(w), treasury_vault(w), destination(w), mint, token_program
    WithdrawTreasury { auction_id: u64, amount: u64 },
    /// owner_authority(s), treasury(w)
    UpdateTreasuryAgent { auction_id: u64, new_agent_spender: Pubkey, new_epoch_spend_cap: u64 },
    /// seller(s,w), config(w), auction(w), vault(w), launch_vault(w), treasury(w), treasury_vault(w),
    /// seller_launch_ata(w), launch_mint, usdc_mint, token_program, system_program
    CreateFairLaunchAtomic {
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
    },
    /// seller(s,w), config(w), auction(w), vault(w), launch_vault(w), treasury(w), treasury_vault(w),
    /// lp_reserve(w), lp_authority, lp_token_vault(w), seller_launch_ata(w), launch_mint, usdc_mint,
    /// token_program, system_program
    CreateFairLaunchAtomicWithLp {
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
    },
    /// Permissionless single-tx Raydium CPMM CPI Auto-LP seeder (24 accounts).
    /// `open_time` is hard-set to 0 on-chain (immediate trading); `fund_lamports` funds keyless
    /// `lp_authority` PDA for Raydium rent + pool creation fee in the same atomic transaction.
    SeedRaydiumCpmmLp {
        auction_id: u64,
        fund_lamports: u64,
    },
    /// Clean wind-down reclaim of unused LP reserve launch tokens on a Cancelled auction (8 accounts).
    ReclaimCancelledLpReserve {
        auction_id: u64,
    },
}

fn exact(r: &Reader) -> Result<(), Error> {
    if r.done() { Ok(()) } else { Err(Error::InvalidInstruction) }
}

impl Instruction {
    pub fn decode(data: &[u8]) -> Result<Self, Error> {
        let mut r = Reader::new(data);
        let tag = r.u8()?;
        let ix = match tag {
            0 => Instruction::Initialize { pause_authority: r.key()? },
            1 => {
                let paused = match r.u8()? {
                    0 => false,
                    1 => true,
                    _ => return Err(Error::InvalidInstruction),
                };
                Instruction::SetPauseNew { paused }
            }
            2 => Instruction::CreateForwardLaunch {
                sale_supply: r.u64()?,
                max_budget: r.u64()?,
                commit_deadline: r.i64()?,
                reveal_deadline: r.i64()?,
                min_raise_quote_amount: if r.done() { 0 } else { r.u64()? },
            },
            3 => Instruction::CreateReverseAuction {
                max_budget: r.u64()?,
                commit_deadline: r.i64()?,
                reveal_deadline: r.i64()?,
            },
            4 => Instruction::CommitBid { auction_id: r.u64()?, commitment: r.key()? },
            5 => Instruction::RevealBid { auction_id: r.u64()?, amount: r.u64()?, salt: r.key()? },
            6 => Instruction::ClearAuction { auction_id: r.u64()? },
            7 => Instruction::EmergencyCancel { auction_id: r.u64()? },
            8 => Instruction::SettleBid { auction_id: r.u64()? },
            16 => Instruction::SettleCreator { auction_id: r.u64()? },
            9 => Instruction::Claim { auction_id: r.u64()? },
            10 => Instruction::InitAgent { authority: r.key()?, per_call_cap: r.u64()?, daily_cap: r.u64()? },
            11 => Instruction::AgentSpend { amount: r.u64()?, nonce: r.u64()?, pq_policy: r.key()? },
            12 => Instruction::RotateAuthority { new_authority: r.key()? },
            13 => Instruction::SetCaps { per_call_cap: r.u64()?, daily_cap: r.u64()? },
            14 => {
                let policy = r.key()?;
                let required = match r.u8()? {
                    0 => false,
                    1 => true,
                    _ => return Err(Error::InvalidInstruction),
                };
                Instruction::SetPqPolicy { policy, required }
            }
            15 => Instruction::AgentOwnerWithdraw { amount: r.u64()? },
            17 => Instruction::CreateTreasuryVault {
                auction_id: r.u64()?,
                locked_amount: r.u64()?,
                cliff_ts: r.i64()?,
                agent_spender: r.key()?,
                epoch_duration_secs: r.i64()?,
                epoch_spend_cap: r.u64()?,
            },
            18 => Instruction::TreasuryAgentSpend { auction_id: r.u64()?, amount: r.u64()? },
            19 => Instruction::WithdrawTreasury { auction_id: r.u64()?, amount: r.u64()? },
            20 => Instruction::UpdateTreasuryAgent {
                auction_id: r.u64()?,
                new_agent_spender: r.key()?,
                new_epoch_spend_cap: r.u64()?,
            },
            21 => Instruction::CreateFairLaunchAtomic {
                sale_supply: r.u64()?,
                max_budget: r.u64()?,
                commit_deadline: r.i64()?,
                reveal_deadline: r.i64()?,
                locked_amount: r.u64()?,
                cliff_ts: r.i64()?,
                agent_spender: r.key()?,
                epoch_duration_secs: r.i64()?,
                epoch_spend_cap: r.u64()?,
                min_raise_quote_amount: if r.done() { 0 } else { r.u64()? },
            },
            22 => Instruction::CreateFairLaunchAtomicWithLp {
                sale_supply: r.u64()?,
                max_budget: r.u64()?,
                commit_deadline: r.i64()?,
                reveal_deadline: r.i64()?,
                locked_amount: r.u64()?,
                cliff_ts: r.i64()?,
                agent_spender: r.key()?,
                epoch_duration_secs: r.i64()?,
                epoch_spend_cap: r.u64()?,
                min_raise_quote_amount: r.u64()?,
                lp_reserve_amount: r.u64()?,
                lp_quote_bps: r.u16()?,
            },
            23 => Instruction::SeedRaydiumCpmmLp {
                auction_id: r.u64()?,
                fund_lamports: r.u64()?,
            },
            24 => Instruction::ReclaimCancelledLpReserve {
                auction_id: r.u64()?,
            },
            _ => return Err(Error::InvalidInstruction),
        };
        exact(&r)?;
        Ok(ix)
    }
}
