// SPDX-License-Identifier: Apache-2.0
//! Composable, zero-off-chain-crutch Solana CPI client for the live CiphDocks
//! sealed-bid fair-launch, keyless 365-day TreasuryVault, and single-tx Raydium CPMM
//! Auto-LP program (`8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm` on Solana Devnet).
//!
//! # Toly Fair-Launch Guarantees Enforced On-Chain
//! - **>= 20% Day-1 circulating supply** via sealed-bid uniform-clearing-price auction
//! - **0% TGE team unlock** with a hard **>= 365-day** keyless `TreasuryVault` PDA cliff
//! - **Zero unlocked creator tokens** at launch (`sale_supply + locked_amount + lp_reserve_amount == mint_supply`)
//! - **Minimum USDC raise graduation floor** with permissionless push-capable refunds/claims
//! - **Native Solana execution** with clean 32-byte `Pubkey` authorities (zero custom PQ crypto, ready for Solana's native PQ upgrade)

pub mod cpi;
pub mod instruction;
pub mod pda;
pub mod state;
pub mod validation;

use solana_program::pubkey;
use solana_program::pubkey::Pubkey;

/// Live deployed CiphDocks Solana Devnet program ID.
pub const CIPHDOCKS_PROGRAM_ID: Pubkey = pubkey!("8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm");
/// Circle Devnet USDC mint (6 decimals).
pub const CIRCLE_DEVNET_USDC_MINT: Pubkey = pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
/// Classic SPL Token program ID (Token-2022 is explicitly rejected on-chain).
pub const SPL_TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
/// SPL Associated Token Account program ID.
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
/// Solana System Program ID.
pub const SYSTEM_PROGRAM_ID: Pubkey = solana_program::system_program::ID;
/// Solana Rent Sysvar ID.
pub const SYSVAR_RENT_ID: Pubkey = solana_program::sysvar::rent::ID;

/// Official Raydium CPMM Devnet executable program ID.
pub const RAYDIUM_CPMM_DEVNET_PROGRAM_ID: Pubkey = pubkey!("CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW");
/// Official Raydium CPMM Devnet AMM config account (0.25% trade fee, 1 SOL pool creation fee).
pub const RAYDIUM_CPMM_DEVNET_AMM_CONFIG: Pubkey = pubkey!("9zSzfkYy6awexsHvmggeH36pfVUdDGyCcwmjT3AQPBj6");
/// Official Raydium CPMM Devnet pool creation fee receiver.
pub const RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE: Pubkey = pubkey!("G11FKBRaAkHAKuLCgLM6K6NUc9rTjPAznRCjZifrTQe2");
/// Default Devnet SOL lamports transferred from caller to `lp_authority` PDA for Raydium rent + 1 SOL pool fee.
pub const DEFAULT_RAYDIUM_FUND_LAMPORTS: u64 = 1_050_000_000;

/// Protocol constants matching `packages/contracts-solana`.
pub const CHAIN_ID_SOLANA: u64 = 900;
pub const CANCEL_GRACE_SECS: i64 = 24 * 60 * 60;
pub const MAX_BIDDERS: u32 = 64;
pub const USDC_DECIMALS: u8 = 6;
pub const FAIR_LAUNCH_MIN_AUCTION_BPS: u128 = 2_000; // >= 20% Day-1 circulating supply
pub const BPS_DENOM: u128 = 10_000;
pub const MIN_TREASURY_CLIFF_SECS: i64 = 365 * 24 * 60 * 60; // 31,536,000s hard 365-day cliff
pub const PRICE_SCALE: u128 = 1_000_000_000;

/// Program error codes (matching `packages/contracts-solana/src/error.rs` 1:1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum CiphDocksError {
    InvalidInstruction = 1,
    NotSigner = 2,
    NotWritable = 3,
    InvalidPda = 4,
    WrongOwner = 5,
    InvalidMint = 6,
    InvalidTokenProgram = 7,
    InvalidTokenAccount = 8,
    Paused = 9,
    InvalidAmount = 10,
    InvalidDeadlines = 11,
    AuctionNotFound = 12,
    BidNotFound = 13,
    WrongStatus = 14,
    CommitClosed = 15,
    RevealNotOpen = 16,
    RevealClosed = 17,
    ClearTooEarly = 18,
    CancelTooEarly = 19,
    AlreadyBid = 20,
    AlreadyRevealed = 21,
    TooManyBidders = 22,
    EmptyCommitment = 23,
    NonCanonicalField = 24,
    CommitmentMismatch = 25,
    InvalidReveal = 26,
    NothingToClaim = 27,
    Overflow = 28,
    AlreadyInitialized = 29,
    NotInitialized = 30,
    Unauthorized = 31,
    AccountAlreadyInUse = 32,
    InvalidCaps = 33,
    PerCallCapExceeded = 34,
    DailyCapExceeded = 35,
    InvalidNonce = 36,
    InvalidKey = 37,
    PqPolicyMismatch = 38,
    BalanceDeltaMismatch = 39,
    InvalidAccountData = 40,
    MissingAccount = 41,
    InvalidSystemProgram = 42,
    NotSettled = 43,
    InsufficientFunds = 44,
    CreatorSelfBidForbidden = 45,
    CliffNotReached = 46,
    InvalidCliff = 47,
    EpochCapExceeded = 48,
    FairLaunchShareTooLow = 49,
    InvalidEpochDuration = 50,
    MintAuthorityNotRevoked = 51,
    CliffTooShort = 52,
    FreezeAuthorityNotRevoked = 53,
    FullSupplyNotLocked = 54,
    InvalidRaydiumProgram = 55,
    LpAlreadySeeded = 56,
    InvalidLpRecipient = 57,
    InvalidLpConfig = 58,
}

impl From<CiphDocksError> for solana_program::program_error::ProgramError {
    fn from(e: CiphDocksError) -> Self {
        solana_program::program_error::ProgramError::Custom(e as u32)
    }
}
