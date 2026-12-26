//! Pure-Rust BN254 Poseidon hash with 6 inputs (t = 7), matching circomlib and the
//! Soroban `poseidon6` implementation (same t = 7 round constants and MDS matrix).
//!
//! Sponge: state = [0, in0, in1, in2, in3, in4, in5]; one permutation; output = state[0].
//! MDS mixing follows circomlib: new[i] = sum_j M[j][i] * state[j].

use sha2::{Digest, Sha256};

use crate::field as F;
use crate::poseidon_t7::*;

/// BN254 scalar field modulus.
pub const BN254_MODULUS_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

pub fn is_canonical_fr(x: &[u8; 32]) -> bool {
    *x < BN254_MODULUS_BE
}

fn sbox(x: &F::Limbs) -> F::Limbs {
    let x2 = F::mul_mont(x, x);
    let x4 = F::mul_mont(&x2, &x2);
    F::mul_mont(&x4, x)
}

/// Poseidon(6) over BN254. Returns None if any input is not a canonical field element.
pub fn poseidon6(inputs: &[[u8; 32]; 6]) -> Option<[u8; 32]> {
    #[cfg(all(target_os = "solana", feature = "sbf"))]
    {
        for i in inputs.iter() {
            if !is_canonical_fr(i) {
                return None;
            }
        }
        #[repr(C)]
        struct SliceRef {
            addr: *const u8,
            len: u64,
        }
        let refs: [SliceRef; 6] = core::array::from_fn(|i| SliceRef { addr: inputs[i].as_ptr(), len: 32 });
        let mut out = [0u8; 32];
        // Solana Poseidon syscall: parameters 0 = BN254 x^5, endianness 0 = big-endian.
        // Verified on a local validator to equal circomlib Poseidon(6).
        let rc = unsafe {
            solana_define_syscall::definitions::sol_poseidon(
                0,
                0,
                refs.as_ptr() as *const u8,
                6,
                out.as_mut_ptr(),
            )
        };
        if rc != 0 {
            return None;
        }
        return Some(out);
    }
    #[cfg(not(all(target_os = "solana", feature = "sbf")))]
    {
    poseidon6_native(inputs)
    }
}

#[cfg_attr(all(target_os = "solana", feature = "sbf"), allow(dead_code))]
fn poseidon6_native(inputs: &[[u8; 32]; 6]) -> Option<[u8; 32]> {
    let mut state: Vec<F::Limbs> = Vec::with_capacity(7);
    state.push(F::to_mont(&[0u64; 4]));
    for i in inputs.iter() {
        if !is_canonical_fr(i) {
            return None;
        }
        state.push(F::to_mont(&F::from_be(i)));
    }
    let t = POSEIDON_T7_T as usize;
    let rf = POSEIDON_T7_ROUNDS_F as usize;
    let rp = POSEIDON_T7_ROUNDS_P as usize;
    let mds: Vec<Vec<F::Limbs>> = POSEIDON_T7_MDS
        .iter()
        .map(|row| row.iter().map(|v| F::to_mont(&F::from_be(v))).collect())
        .collect();
    let rc: Vec<F::Limbs> = POSEIDON_T7_RC.iter().map(|v| F::to_mont(&F::from_be(v))).collect();

    for r in 0..(rf + rp) {
        for j in 0..t {
            state[j] = F::add(&state[j], &rc[r * t + j]);
        }
        let full = r < rf / 2 || r >= rf / 2 + rp;
        if full {
            for j in 0..t {
                state[j] = sbox(&state[j]);
            }
        } else {
            state[0] = sbox(&state[0]);
        }
        let mut next = vec![[0u64; 4]; t];
        for i in 0..t {
            let mut acc = [0u64; 4];
            for j in 0..t {
                acc = F::add(&acc, &F::mul_mont(&mds[i][j], &state[j]));
            }
            next[i] = acc;
        }
        state = next;
    }
    let out = F::from_mont(&state[0]);
    Some(F::to_be(&out))
}

pub fn fr_from_u64(v: u64) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[24..].copy_from_slice(&v.to_be_bytes());
    out
}

/// Map 32 arbitrary bytes into a 248-bit field element: first 31 bytes of SHA-256(domain || key),
/// left-padded to 32 bytes. Always canonical.


#[repr(C)]
struct SliceRef {
    addr: *const u8,
    len: u64,
}

pub fn hash_to_field248(domain: &[u8], key: &[u8; 32]) -> [u8; 32] {
    #[cfg(all(target_os = "solana", feature = "sbf"))]
    let d: [u8; 32] = {
        solana_program::hash::hashv(&[domain, key]).to_bytes()
    };
    #[cfg(not(all(target_os = "solana", feature = "sbf")))]
    let d: [u8; 32] = {
    let mut h = Sha256::new();
    h.update(domain);
    h.update(key);
    let d: [u8; 32] = h.finalize().into();
    d
    };
    let mut out = [0u8; 32];
    out[1..].copy_from_slice(&d[..31]);
    out
}

pub const PROGRAM_BINDING_DOMAIN: &[u8] = b"ciphdocks-solana-program-v1";
pub const BIDDER_BINDING_DOMAIN: &[u8] = b"ciphdocks-solana-bidder-v1";

/// Circuit `contract_id` for a Solana program id.
pub fn program_binding(program_id: &[u8; 32]) -> [u8; 32] {
    hash_to_field248(PROGRAM_BINDING_DOMAIN, program_id)
}

/// Circuit `bidder_hash` for a Solana bidder pubkey.
pub fn bidder_binding(bidder: &[u8; 32]) -> [u8; 32] {
    hash_to_field248(BIDDER_BINDING_DOMAIN, bidder)
}

/// commitment = Poseidon(chain_id, program_binding(program_id), auction_id, bidder_binding(bidder), bid, salt)
pub fn bid_commitment(
    chain_id: u64,
    program_id: &[u8; 32],
    auction_id: u64,
    bidder: &[u8; 32],
    bid: u64,
    salt: &[u8; 32],
) -> Option<[u8; 32]> {
    poseidon6(&[
        fr_from_u64(chain_id),
        program_binding(program_id),
        fr_from_u64(auction_id),
        bidder_binding(bidder),
        fr_from_u64(bid),
        *salt,
    ])
}
