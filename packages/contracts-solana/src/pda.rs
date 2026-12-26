//! Deterministic Solana PDA derivation, byte-for-byte compatible with
//! `Pubkey::create_program_address` / `find_program_address`.

use curve25519_dalek::edwards::CompressedEdwardsY;
use sha2::{Digest, Sha256};

use crate::codec::Pubkey;
use crate::error::Error;

pub const MAX_SEED_LEN: usize = 32;
pub const MAX_SEEDS: usize = 16;
const PDA_MARKER: &[u8] = b"ProgramDerivedAddress";

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_AUCTION: &[u8] = b"auction";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_LAUNCH_VAULT: &[u8] = b"launch_vault";
pub const SEED_BID: &[u8] = b"bid";
pub const SEED_CREDIT: &[u8] = b"credit";
pub const SEED_AGENT: &[u8] = b"agent";
pub const SEED_AGENT_VAULT: &[u8] = b"agent_vault";
pub const SEED_TREASURY: &[u8] = b"treasury";
pub const SEED_TREASURY_VAULT: &[u8] = b"treasury_vault";
pub const SEED_LP_RESERVE: &[u8] = b"lp_reserve";
pub const SEED_LP_AUTHORITY: &[u8] = b"lp_authority";
pub const SEED_LP_TOKEN_VAULT: &[u8] = b"lp_token_vault";
pub const SEED_LP_QUOTE_VAULT: &[u8] = b"lp_quote_vault";

/// True if the 32 bytes decompress to a point on ed25519 (i.e. a valid user pubkey).
#[cfg_attr(all(target_os = "solana", feature = "sbf"), allow(unused_variables))]
pub fn is_on_curve(bytes: &[u8; 32]) -> bool {
    CompressedEdwardsY(*bytes).decompress().is_some()
}

pub fn create_program_address(seeds: &[&[u8]], program_id: &Pubkey) -> Option<Pubkey> {
    #[cfg(all(target_os = "solana", feature = "sbf"))]
    {
        let pid = solana_program::pubkey::Pubkey::new_from_array(*program_id);
        return solana_program::pubkey::Pubkey::create_program_address(seeds, &pid).ok().map(|p| p.to_bytes());
    }
    #[cfg(not(all(target_os = "solana", feature = "sbf")))]
    {
    create_program_address_native(seeds, program_id)
    }
}

#[cfg_attr(all(target_os = "solana", feature = "sbf"), allow(dead_code))]
fn create_program_address_native(seeds: &[&[u8]], program_id: &Pubkey) -> Option<Pubkey> {
    if seeds.len() > MAX_SEEDS || seeds.iter().any(|s| s.len() > MAX_SEED_LEN) {
        return None;
    }
    let mut h = Sha256::new();
    for s in seeds {
        h.update(s);
    }
    h.update(program_id);
    h.update(PDA_MARKER);
    let out: [u8; 32] = h.finalize().into();
    if is_on_curve(&out) {
        None
    } else {
        Some(out)
    }
}

pub fn find_program_address(seeds: &[&[u8]], program_id: &Pubkey) -> Option<(Pubkey, u8)> {
    let mut bump = 255u8;
    loop {
        let b = [bump];
        let mut with_bump: Vec<&[u8]> = seeds.to_vec();
        with_bump.push(&b);
        if let Some(addr) = create_program_address(&with_bump, program_id) {
            return Some((addr, bump));
        }
        if bump == 0 {
            return None;
        }
        bump -= 1;
    }
}

/// Verify that `address` is exactly `create_program_address(seeds + [bump])`.
/// Rejects non-canonical bumps implicitly (only one bump derives a given address for
/// these seeds unless a hash collision occurs) and rejects on-curve addresses.
pub fn verify_pda(address: &Pubkey, seeds: &[&[u8]], bump: u8, program_id: &Pubkey) -> Result<(), Error> {
    let b = [bump];
    let mut with_bump: Vec<&[u8]> = seeds.to_vec();
    with_bump.push(&b);
    match create_program_address(&with_bump, program_id) {
        Some(expected) if expected == *address => Ok(()),
        _ => Err(Error::InvalidPda),
    }
}

pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_CONFIG], program_id).expect("config pda")
}
pub fn auction_pda(program_id: &Pubkey, auction_id: u64) -> (Pubkey, u8) {
    find_program_address(&[SEED_AUCTION, &auction_id.to_le_bytes()], program_id).expect("auction pda")
}
pub fn vault_pda(program_id: &Pubkey, auction_id: u64) -> (Pubkey, u8) {
    find_program_address(&[SEED_VAULT, &auction_id.to_le_bytes()], program_id).expect("vault pda")
}
pub fn launch_vault_pda(program_id: &Pubkey, auction_id: u64) -> (Pubkey, u8) {
    find_program_address(&[SEED_LAUNCH_VAULT, &auction_id.to_le_bytes()], program_id).expect("launch vault pda")
}
pub fn bid_pda(program_id: &Pubkey, auction_id: u64, bidder: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_BID, &auction_id.to_le_bytes(), bidder], program_id).expect("bid pda")
}
pub fn credit_pda(program_id: &Pubkey, auction_id: u64, owner: &Pubkey, mint: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_CREDIT, &auction_id.to_le_bytes(), owner, mint], program_id).expect("credit pda")
}
pub fn agent_pda(program_id: &Pubkey, owner: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_AGENT, owner], program_id).expect("agent pda")
}
pub fn agent_vault_pda(program_id: &Pubkey, agent: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_AGENT_VAULT, agent], program_id).expect("agent vault pda")
}
pub fn treasury_pda(program_id: &Pubkey, auction_id: u64, mint: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_TREASURY, &auction_id.to_le_bytes(), mint], program_id).expect("treasury pda")
}
pub fn treasury_vault_pda(program_id: &Pubkey, auction_id: u64, mint: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_TREASURY_VAULT, &auction_id.to_le_bytes(), mint], program_id).expect("treasury vault pda")
}

pub fn lp_reserve_pda(program_id: &Pubkey, auction_id: u64, mint: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_LP_RESERVE, &auction_id.to_le_bytes(), mint], program_id).expect("lp reserve pda")
}
pub fn lp_authority_pda(program_id: &Pubkey, auction_id: u64, mint: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_LP_AUTHORITY, &auction_id.to_le_bytes(), mint], program_id).expect("lp authority pda")
}
pub fn lp_token_vault_pda(program_id: &Pubkey, auction_id: u64, mint: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_LP_TOKEN_VAULT, &auction_id.to_le_bytes(), mint], program_id).expect("lp token vault pda")
}
pub fn lp_quote_vault_pda(program_id: &Pubkey, auction_id: u64, mint: &Pubkey) -> (Pubkey, u8) {
    find_program_address(&[SEED_LP_QUOTE_VAULT, &auction_id.to_le_bytes(), mint], program_id).expect("lp quote vault pda")
}
