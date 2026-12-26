//! Poseidon BN254 hash with 6 inputs (t = 7), matching circomlib.
//! soroban-poseidon 30.0.0 only ships t <= 6 (5 inputs), so this calls the
//! host `poseidon_permutation` with circomlib t = 7 parameters.
//!
//! Sponge: state = [0, in0, in1, in2, in3, in4, in5]; one permutation; output = state[0].
//! MDS mixing follows circomlib: new[i] = sum_j M[j][i] * state[j].

use soroban_sdk::{symbol_short, Bytes, BytesN, Env, Symbol, U256, Vec};

use crate::poseidon_t7::*;

fn u256_from_be(env: &Env, b: &[u8; 32]) -> U256 {
    U256::from_be_bytes(env, &Bytes::from_array(env, b))
}

/// Returns None if any input is not a canonical field element.
pub fn poseidon6(env: &Env, inputs: &[BytesN<32>; 6]) -> Option<BytesN<32>> {
    let modulus = {
        // BN254 scalar field modulus
        let m: [u8; 32] = [
            0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81,
            0x58, 0x5d, 0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93,
            0xf0, 0x00, 0x00, 0x01,
        ];
        m
    };
    let mut state: Vec<U256> = Vec::new(env);
    state.push_back(U256::from_u32(env, 0));
    for i in inputs.iter() {
        if i.to_array() >= modulus {
            return None;
        }
        state.push_back(U256::from_be_bytes(env, &Bytes::from(i.clone())));
    }

    let mut mds: Vec<Vec<U256>> = Vec::new(env);
    for row in POSEIDON_T7_MDS.iter() {
        let mut r: Vec<U256> = Vec::new(env);
        for v in row.iter() {
            r.push_back(u256_from_be(env, v));
        }
        mds.push_back(r);
    }
    let t = POSEIDON_T7_T as usize;
    let mut rc: Vec<Vec<U256>> = Vec::new(env);
    let rows = POSEIDON_T7_RC.len() / t;
    for r in 0..rows {
        let mut row: Vec<U256> = Vec::new(env);
        for j in 0..t {
            row.push_back(u256_from_be(env, &POSEIDON_T7_RC[r * t + j]));
        }
        rc.push_back(row);
    }

    let field: Symbol = symbol_short!("BN254");
    let out = env.crypto_hazmat().poseidon_permutation(
        &state,
        field,
        POSEIDON_T7_T,
        POSEIDON_T7_D,
        POSEIDON_T7_ROUNDS_F,
        POSEIDON_T7_ROUNDS_P,
        &mds,
        &rc,
    );
    let first = out.get(0)?;
    let bytes = first.to_be_bytes();
    let mut arr = [0u8; 32];
    let len = bytes.len() as usize;
    if len > 32 {
        return None;
    }
    bytes.copy_into_slice(&mut arr[32 - len..]);
    Some(BytesN::from_array(env, &arr))
}
