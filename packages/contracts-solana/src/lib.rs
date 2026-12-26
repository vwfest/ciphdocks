//! CiphDocks Solana programs (AGPL-3.0-only): withdraw-always sealed-bid SPL-USDC auction
//! escrow and spend-capped agent smart account.
//!
//! The core logic is a pure-Rust state machine (`processor`) with deterministic PDA,
//! instruction and account validation, so `cargo test` runs natively. The on-chain SBF
//! entrypoint is compiled with `--features sbf`.

pub mod codec;
pub mod error;
pub mod field;
pub mod pda;
pub mod poseidon;
mod poseidon_t7;
pub mod processor;

#[cfg(feature = "sbf")]
pub mod sbf;

pub use codec::Pubkey;
pub use error::Error;
