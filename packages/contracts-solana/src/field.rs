//! Fixed-limb BN254 scalar field arithmetic (4 x u64, Montgomery form).
//! Allocation-free and branch-light so the Poseidon permutation fits Solana's
//! compute budget on-chain. All inputs/outputs are plain (non-Montgomery) integers.

pub type Limbs = [u64; 4];

/// BN254 scalar field modulus.
pub const P: Limbs = [0x43e1f593f0000001, 0x2833e84879b97091, 0xb85045b68181585d, 0x30644e72e131a029];
/// -P^{-1} mod 2^64
const INV: u64 = 0xc2e1f593efffffff;
/// R^2 mod P, R = 2^256
const R2: Limbs = [0x1bb8e645ae216da7, 0x53fe3ab1e35c59e3, 0x8c49833d53bb8085, 0x0216d0b17f4e44a5];

pub fn from_be(b: &[u8; 32]) -> Limbs {
    let mut l = [0u64; 4];
    for i in 0..4 {
        let mut v = [0u8; 8];
        v.copy_from_slice(&b[(3 - i) * 8..(4 - i) * 8]);
        l[i] = u64::from_be_bytes(v);
    }
    l
}

pub fn to_be(l: &Limbs) -> [u8; 32] {
    let mut b = [0u8; 32];
    for i in 0..4 {
        b[(3 - i) * 8..(4 - i) * 8].copy_from_slice(&l[i].to_be_bytes());
    }
    b
}

fn gte(a: &Limbs, b: &Limbs) -> bool {
    for i in (0..4).rev() {
        if a[i] != b[i] {
            return a[i] > b[i];
        }
    }
    true
}

fn sub_p(a: &Limbs) -> Limbs {
    let mut r = [0u64; 4];
    let mut borrow = 0u64;
    for i in 0..4 {
        let (d1, b1) = a[i].overflowing_sub(P[i]);
        let (d2, b2) = d1.overflowing_sub(borrow);
        r[i] = d2;
        borrow = (b1 as u64) + (b2 as u64);
    }
    r
}

pub fn add(a: &Limbs, b: &Limbs) -> Limbs {
    let mut r = [0u64; 4];
    let mut carry = 0u128;
    for i in 0..4 {
        let s = a[i] as u128 + b[i] as u128 + carry;
        r[i] = s as u64;
        carry = s >> 64;
    }
    if carry != 0 || gte(&r, &P) {
        sub_p(&r)
    } else {
        r
    }
}

/// Montgomery multiplication: a * b * R^-1 mod P.
fn mont_mul(a: &Limbs, b: &Limbs) -> Limbs {
    let mut t = [0u64; 6];
    for i in 0..4 {
        let mut carry = 0u128;
        for j in 0..4 {
            let s = t[j] as u128 + (a[j] as u128) * (b[i] as u128) + carry;
            t[j] = s as u64;
            carry = s >> 64;
        }
        let s = t[4] as u128 + carry;
        t[4] = s as u64;
        t[5] = (s >> 64) as u64;

        let m = t[0].wrapping_mul(INV);
        let mut carry = 0u128;
        for j in 0..4 {
            let s = t[j] as u128 + (m as u128) * (P[j] as u128) + carry;
            if j > 0 {
                t[j - 1] = s as u64;
            }
            carry = s >> 64;
        }
        let s = t[4] as u128 + carry;
        t[3] = s as u64;
        t[4] = t[5] + (s >> 64) as u64;
    }
    let mut r = [t[0], t[1], t[2], t[3]];
    if t[4] != 0 || gte(&r, &P) {
        r = sub_p(&r);
    }
    r
}

pub fn to_mont(a: &Limbs) -> Limbs {
    mont_mul(a, &R2)
}

pub fn from_mont(a: &Limbs) -> Limbs {
    mont_mul(a, &[1, 0, 0, 0])
}

/// Multiply two Montgomery-form values.
pub fn mul_mont(a: &Limbs, b: &Limbs) -> Limbs {
    mont_mul(a, b)
}

pub fn is_less_than_p(a: &Limbs) -> bool {
    !gte(a, &P)
}
