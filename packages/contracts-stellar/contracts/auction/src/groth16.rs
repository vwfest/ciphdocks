//! BN254 Groth16 verifier for the CiphDocks bid-validity circuit, using
//! Soroban BN254 host functions (Protocol 26+).
//!
//! Pairing equation:
//! `e(-A, B) * e(alpha, beta) * e(vk_x, gamma) * e(C, delta) == 1`
//! where `vk_x = ic[0] + sum(pub_input[i] * ic[i+1])`.
//!
//! Public inputs: `[commitment, chain_id, contract_id, auction_id, max_budget, bidder_hash]`.

use soroban_sdk::{
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    vec, BytesN, Env, Vec,
};

use crate::vk::{
    VK_ALPHA_G1, VK_BETA_G2, VK_DELTA_G2, VK_GAMMA_G2, VK_IC_0, VK_IC_1, VK_IC_2, VK_IC_3, VK_IC_4,
    VK_IC_5, VK_IC_6, VK_IC_LEN,
};
use crate::Error;

const FR_MODULUS_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

#[soroban_sdk::contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Groth16Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

pub fn canonical_fr(bytes: &BytesN<32>) -> Result<Bn254Fr, Error> {
    if bytes.to_array() >= FR_MODULUS_BE {
        return Err(Error::InvalidPublicInput);
    }
    Ok(Bn254Fr::from_bytes(bytes.clone()))
}

pub fn fr_from_u64(env: &Env, value: u64) -> BytesN<32> {
    let mut out = [0u8; 32];
    out[24..].copy_from_slice(&value.to_be_bytes());
    BytesN::from_array(env, &out)
}

fn ic_points(env: &Env) -> Vec<BytesN<64>> {
    let mut ic = Vec::new(env);
    for p in [VK_IC_0, VK_IC_1, VK_IC_2, VK_IC_3, VK_IC_4, VK_IC_5, VK_IC_6] {
        ic.push_back(BytesN::from_array(env, &p));
    }
    ic
}

pub fn verify_groth16(
    env: &Env,
    proof: &Groth16Proof,
    public_inputs: &Vec<BytesN<32>>,
) -> Result<(), Error> {
    let ic = ic_points(env);
    if ic.len() != VK_IC_LEN || public_inputs.len() + 1 != ic.len() {
        return Err(Error::InvalidProof);
    }
    let bn = env.crypto().bn254();
    let a = Bn254G1Affine::from_bytes(proof.a.clone());
    let b = Bn254G2Affine::from_bytes(proof.b.clone());
    let c = Bn254G1Affine::from_bytes(proof.c.clone());

    if !bn.g1_is_on_curve(&a) || !bn.g1_is_on_curve(&c) {
        return Err(Error::InvalidProof);
    }

    let mut points = Vec::new(env);
    let mut scalars = Vec::new(env);
    points.push_back(Bn254G1Affine::from_bytes(ic.get(0).unwrap()));
    scalars.push_back(canonical_fr(&fr_from_u64(env, 1))?);
    for i in 0..public_inputs.len() {
        let input = public_inputs.get(i).unwrap();
        scalars.push_back(canonical_fr(&input)?);
        points.push_back(Bn254G1Affine::from_bytes(ic.get(i + 1).unwrap()));
    }
    let vk_x = bn.g1_msm(points, scalars);

    let vp1 = vec![
        env,
        -a,
        Bn254G1Affine::from_bytes(BytesN::from_array(env, &VK_ALPHA_G1)),
        vk_x,
        c,
    ];
    let vp2 = vec![
        env,
        b,
        Bn254G2Affine::from_bytes(BytesN::from_array(env, &VK_BETA_G2)),
        Bn254G2Affine::from_bytes(BytesN::from_array(env, &VK_GAMMA_G2)),
        Bn254G2Affine::from_bytes(BytesN::from_array(env, &VK_DELTA_G2)),
    ];
    if bn.pairing_check(vp1, vp2) {
        Ok(())
    } else {
        Err(Error::InvalidProof)
    }
}
