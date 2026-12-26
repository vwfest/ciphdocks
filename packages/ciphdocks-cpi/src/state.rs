// SPDX-License-Identifier: Apache-2.0
//! Fixed little-endian on-chain account decoders matching `packages/contracts-solana/src/codec.rs`
//! byte-for-byte (including V1 / V2 / V3 backward-compatible `Auction` layouts).

use solana_program::pubkey::Pubkey;

use crate::CiphDocksError;

pub const CONFIG_LEN: usize = 83;
pub const AUCTION_LEN: usize = 2235;
pub const AUCTION_LEN_V2: usize = 2243;
pub const AUCTION_LEN_V3: usize = 2245;
pub const LP_RESERVE_LEN: usize = 137;
pub const BID_LEN: usize = 108;
pub const CREDIT_LEN: usize = 82;
pub const AGENT_LEN: usize = 567;
pub const TREASURY_LEN: usize = 171;

pub const TAG_CONFIG: u8 = 1;
pub const TAG_AUCTION: u8 = 2;
pub const TAG_BID: u8 = 3;
pub const TAG_CREDIT: u8 = 4;
pub const TAG_AGENT: u8 = 5;
pub const TAG_TREASURY: u8 = 6;
pub const TAG_LP_RESERVE: u8 = 7;

struct Reader<'a> {
    b: &'a [u8],
    o: usize,
}

impl<'a> Reader<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self { b, o: 0 }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], CiphDocksError> {
        let end = self.o.checked_add(n).ok_or(CiphDocksError::InvalidAccountData)?;
        if end > self.b.len() {
            return Err(CiphDocksError::InvalidAccountData);
        }
        let s = &self.b[self.o..end];
        self.o = end;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, CiphDocksError> {
        Ok(self.take(1)?[0])
    }
    fn bool(&mut self) -> Result<bool, CiphDocksError> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(CiphDocksError::InvalidAccountData),
        }
    }
    fn u16(&mut self) -> Result<u16, CiphDocksError> {
        let s = self.take(2)?;
        Ok(u16::from_le_bytes([s[0], s[1]]))
    }
    fn u32(&mut self) -> Result<u32, CiphDocksError> {
        let s = self.take(4)?;
        Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn u64(&mut self) -> Result<u64, CiphDocksError> {
        let s = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(s);
        Ok(u64::from_le_bytes(a))
    }
    fn i64(&mut self) -> Result<i64, CiphDocksError> {
        Ok(self.u64()? as i64)
    }
    fn key(&mut self) -> Result<Pubkey, CiphDocksError> {
        let s = self.take(32)?;
        let mut a = [0u8; 32];
        a.copy_from_slice(s);
        Ok(Pubkey::new_from_array(a))
    }
    fn bytes32(&mut self) -> Result<[u8; 32], CiphDocksError> {
        let s = self.take(32)?;
        let mut a = [0u8; 32];
        a.copy_from_slice(s);
        Ok(a)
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
    pub fn decode(d: &[u8]) -> Result<Self, CiphDocksError> {
        if d.len() != CONFIG_LEN || d[0] != TAG_CONFIG {
            return Err(CiphDocksError::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Self {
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
    pub min_raise_quote_amount: u64,
    pub lp_quote_bps: u16,
    pub layout_v2: bool,
    pub layout_v3: bool,
}

impl Auction {
    pub fn decode(d: &[u8]) -> Result<Self, CiphDocksError> {
        let (layout_v2, layout_v3) = match d.len() {
            AUCTION_LEN => (false, false),
            AUCTION_LEN_V2 => (true, false),
            AUCTION_LEN_V3 => (true, true),
            _ => return Err(CiphDocksError::InvalidAccountData),
        };
        if d[0] != TAG_AUCTION {
            return Err(CiphDocksError::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        let id = r.u64()?;
        let kind = match r.u8()? {
            0 => Kind::ForwardLaunch,
            1 => Kind::ReverseAgent,
            _ => return Err(CiphDocksError::InvalidAccountData),
        };
        let status = match r.u8()? {
            0 => Status::Open,
            1 => Status::Cleared,
            2 => Status::Cancelled,
            _ => return Err(CiphDocksError::InvalidAccountData),
        };
        Ok(Self {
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
    pub fn decode(d: &[u8]) -> Result<Self, CiphDocksError> {
        if d.len() != BID_LEN || d[0] != TAG_BID {
            return Err(CiphDocksError::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Self {
            auction_id: r.u64()?,
            bidder: r.key()?,
            commitment: r.bytes32()?,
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
    pub fn decode(d: &[u8]) -> Result<Self, CiphDocksError> {
        if d.len() != CREDIT_LEN || d[0] != TAG_CREDIT {
            return Err(CiphDocksError::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Self {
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
    pub fn decode(d: &[u8]) -> Result<Self, CiphDocksError> {
        if d.len() != AGENT_LEN || d[0] != TAG_AGENT {
            return Err(CiphDocksError::InvalidAccountData);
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
        let pq_policy = r.bytes32()?;
        let pq_required = r.bool()?;
        let total_spent = r.u64()?;
        let mut buckets = Vec::with_capacity(25);
        for _ in 0..25 {
            buckets.push(HourBucket { hour_id: r.u64()?, amount: r.u64()? });
        }
        let bump = r.u8()?;
        Ok(Self {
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
    pub fn decode(d: &[u8]) -> Result<Self, CiphDocksError> {
        if d.len() != TREASURY_LEN || d[0] != TAG_TREASURY {
            return Err(CiphDocksError::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Self {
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
    pub fn decode(d: &[u8]) -> Result<Self, CiphDocksError> {
        if d.len() != LP_RESERVE_LEN || d[0] != TAG_LP_RESERVE {
            return Err(CiphDocksError::InvalidAccountData);
        }
        let mut r = Reader::new(d);
        r.u8()?;
        Ok(Self {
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
