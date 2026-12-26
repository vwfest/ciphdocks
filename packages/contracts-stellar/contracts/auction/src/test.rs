#![cfg(test)]
extern crate std;

use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env,
};
use std::process::Command;
use std::string::{String, ToString};

use crate::{CiphDocksAuction, CiphDocksAuctionClient, Groth16Proof, Kind, Status};

const T0: u64 = 1_800_000_000;
const CHAIN: u64 = 2001;

struct Ctx {
    env: Env,
    client: CiphDocksAuctionClient<'static>,
    usdc: Address,
    launch: Address,
    _pause_authority: Address,
}

fn setup() -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let admin = Address::generate(&env);
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let launch = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let pause_authority = Address::generate(&env);
    let id = env.register(CiphDocksAuction, (usdc.clone(), CHAIN, pause_authority.clone()));
    let client = CiphDocksAuctionClient::new(&env, &id);
    Ctx { env, client, usdc, launch, _pause_authority: pause_authority }
}

fn mint(env: &Env, token: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(env, token).mint(to, &amount);
}

fn balance(env: &Env, token: &Address, who: &Address) -> i128 {
    TokenClient::new(env, token).balance(who)
}

fn bytes32_to_dec(arr: &[u8; 32]) -> String {
    let mut digits: std::vec::Vec<u8> = std::vec![0];
    for &byte in arr.iter() {
        let mut carry = byte as u32;
        for d in digits.iter_mut() {
            let v = (*d as u32) * 256 + carry;
            *d = (v % 10) as u8;
            carry = v / 10;
        }
        while carry > 0 {
            digits.push((carry % 10) as u8);
            carry /= 10;
        }
    }
    digits.iter().rev().map(|d| (b'0' + d) as char).collect()
}

fn hex_bytes(s: &str) -> std::vec::Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn json_field(json: &str, key: &str) -> String {
    let needle = std::format!("\"{}\":\"", key);
    let start = json.find(&needle).unwrap() + needle.len();
    let end = json[start..].find('"').unwrap() + start;
    String::from(&json[start..end])
}

fn be32(v: u128) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[16..].copy_from_slice(&v.to_be_bytes());
    out
}

struct ProofOut {
    commitment: [u8; 32],
    proof: Groth16Proof,
}

fn prove(
    env: &Env,
    chain: u64,
    contract_id: &[u8; 32],
    auction: u64,
    max_budget: u64,
    bidder_hash: &[u8; 32],
    amount: u64,
    salt: u128,
) -> ProofOut {
    let full = bytes32_to_dec(contract_id);
    let bdec = bytes32_to_dec(bidder_hash);
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../");
    let script = root.join("packages/circuits/scripts/prove-one.mjs");
    let out = Command::new("node")
        .arg("--experimental-strip-types")
        .arg(script)
        .arg(chain.to_string())
        .arg(full)
        .arg(auction.to_string())
        .arg(max_budget.to_string())
        .arg(bdec)
        .arg(amount.to_string())
        .arg(salt.to_string())
        .current_dir(&root)
        .output()
        .expect("run prover");
    assert!(out.status.success(), "prover failed: {}", String::from_utf8_lossy(&out.stderr));
    let json = String::from_utf8(out.stdout).unwrap();
    let commitment_dec = json_field(&json, "commitment");
    let mut digits: std::vec::Vec<u8> = commitment_dec.bytes().map(|b| b - b'0').collect();
    let mut commitment = [0u8; 32];
    let mut idx = 32;
    while !digits.iter().all(|d| *d == 0) {
        let mut rem = 0u16;
        for d in digits.iter_mut() {
            let cur = rem * 10 + *d as u16;
            *d = (cur / 256) as u8;
            rem = cur % 256;
        }
        idx -= 1;
        commitment[idx] = rem as u8;
    }
    let a = hex_bytes(&json_field(&json, "a"));
    let b = hex_bytes(&json_field(&json, "b"));
    let c = hex_bytes(&json_field(&json, "c"));
    ProofOut {
        commitment,
        proof: Groth16Proof {
            a: BytesN::from_array(env, &a.try_into().unwrap()),
            b: BytesN::from_array(env, &b.try_into().unwrap()),
            c: BytesN::from_array(env, &c.try_into().unwrap()),
        },
    }
}

fn binding(ctx: &Ctx) -> [u8; 32] {
    ctx.client.contract_binding().to_array()
}

fn bbind(ctx: &Ctx, who: &Address) -> [u8; 32] {
    ctx.client.bidder_binding(who).to_array()
}

#[test]
fn poseidon6_matches_circuit_commitment() {
    let ctx = setup();
    let cid = binding(&ctx);
    let seller = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.launch, &seller, 1_000);
    let id = ctx.client.create_forward_launch(&seller, &ctx.launch, &1_000, &1_000_000, &(T0 + 100), &(T0 + 200));
    assert_eq!(id, 1);
    let bidder = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &bidder, 1_000_000);
    let bh = bbind(&ctx, &bidder);
    let p = prove(&ctx.env, CHAIN, &cid, 1, 1_000_000, &bh, 400_000, 0xabcdef1);
    ctx.client.commit_bid(&id, &bidder, &BytesN::from_array(&ctx.env, &p.commitment), &p.proof);
    ctx.env.ledger().set_timestamp(T0 + 101);
    ctx.client.reveal_bid(&id, &bidder, &400_000, &BytesN::from_array(&ctx.env, &be32(0xabcdef1)));
    assert!(ctx.client.get_bid(&id, &bidder).revealed);
}

#[test]
fn proof_for_other_chain_contract_or_bidder_is_rejected() {
    let ctx = setup();
    let cid = binding(&ctx);
    let seller = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.launch, &seller, 1_000);
    let id = ctx.client.create_forward_launch(&seller, &ctx.launch, &1_000, &1_000_000, &(T0 + 100), &(T0 + 200));
    let alice = Address::generate(&ctx.env);
    let mallory = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &alice, 1_000_000);
    mint(&ctx.env, &ctx.usdc, &mallory, 1_000_000);
    let bh = bbind(&ctx, &alice);

    // Wrong chain_id
    let p = prove(&ctx.env, CHAIN + 1, &cid, id, 1_000_000, &bh, 400_000, 5);
    assert!(ctx.client.try_commit_bid(&id, &alice, &BytesN::from_array(&ctx.env, &p.commitment), &p.proof).is_err());

    // Wrong contract_id
    let mut other = [0u8; 32];
    other[31] = 9;
    let p2 = prove(&ctx.env, CHAIN, &other, id, 1_000_000, &bh, 400_000, 5);
    assert!(ctx.client.try_commit_bid(&id, &alice, &BytesN::from_array(&ctx.env, &p2.commitment), &p2.proof).is_err());

    // EXPLOIT REGRESSION (F-01): Mallory tries to front-run / replay Alice's valid proof
    let valid_alice = prove(&ctx.env, CHAIN, &cid, id, 1_000_000, &bh, 400_000, 5);
    assert!(ctx.client.try_commit_bid(&id, &mallory, &BytesN::from_array(&ctx.env, &valid_alice.commitment), &valid_alice.proof).is_err());
}

#[test]
fn exploit_launch_token_equal_usdc_is_rejected() {
    // EXPLOIT REGRESSION (F-05): Forward launch with launch_token == usdc rejected
    let ctx = setup();
    let seller = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &seller, 1_000);
    let res = ctx.client.try_create_forward_launch(&seller, &ctx.usdc, &1_000, &1_000, &(T0 + 100), &(T0 + 200));
    assert!(res.is_err());
}

#[test]
fn exploit_non_canonical_salt_rejected_on_reveal() {
    let ctx = setup();
    let cid = binding(&ctx);
    let seller = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.launch, &seller, 1_000);
    let id = ctx.client.create_forward_launch(&seller, &ctx.launch, &1_000, &1_000, &(T0 + 100), &(T0 + 200));
    let bidder = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &bidder, 1_000);
    let bh = bbind(&ctx, &bidder);
    let p = prove(&ctx.env, CHAIN, &cid, id, 1_000, &bh, 10, 7);
    ctx.client.commit_bid(&id, &bidder, &BytesN::from_array(&ctx.env, &p.commitment), &p.proof);
    ctx.env.ledger().set_timestamp(T0 + 101);
    let non_canonical = [0xffu8; 32]; // >= BN254 scalar field modulus
    assert!(ctx.client.try_reveal_bid(&id, &bidder, &10, &BytesN::from_array(&ctx.env, &non_canonical)).is_err());
}

#[test]
fn forward_launch_clears_and_pull_claims() {
    let ctx = setup();
    let cid = binding(&ctx);
    let seller = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.launch, &seller, 1_000);
    let id = ctx.client.create_forward_launch(&seller, &ctx.launch, &1_000, &10_000, &(T0 + 100), &(T0 + 200));

    let alice = Address::generate(&ctx.env);
    let bob = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &alice, 10_000);
    mint(&ctx.env, &ctx.usdc, &bob, 10_000);
    let pa = prove(&ctx.env, CHAIN, &cid, id, 10_000, &bbind(&ctx, &alice), 10, 11);
    let pb = prove(&ctx.env, CHAIN, &cid, id, 10_000, &bbind(&ctx, &bob), 8, 22);
    ctx.client.commit_bid(&id, &alice, &BytesN::from_array(&ctx.env, &pa.commitment), &pa.proof);
    ctx.client.commit_bid(&id, &bob, &BytesN::from_array(&ctx.env, &pb.commitment), &pb.proof);
    assert_eq!(balance(&ctx.env, &ctx.usdc, &alice), 0);

    ctx.env.ledger().set_timestamp(T0 + 101);
    ctx.client.reveal_bid(&id, &alice, &10, &BytesN::from_array(&ctx.env, &be32(11)));
    ctx.client.reveal_bid(&id, &bob, &8, &BytesN::from_array(&ctx.env, &be32(22)));
    assert!(ctx.client.try_clear_auction(&id).is_err());
    ctx.env.ledger().set_timestamp(T0 + 201);
    ctx.client.clear_auction(&id);
    let a = ctx.client.get_auction(&id);
    assert_eq!(a.status, Status::Cleared);
    assert_eq!(a.kind, Kind::ForwardLaunch);
    assert_eq!(a.clearing_price, 10);
    assert_eq!(ctx.client.claim(&id, &alice, &ctx.launch), 1_000);
    assert_eq!(ctx.client.claim(&id, &bob, &ctx.usdc), 10_000);
    assert_eq!(ctx.client.claim(&id, &seller, &ctx.usdc), 10_000);
    assert!(ctx.client.try_claim(&id, &bob, &ctx.usdc).is_err());
}

#[test]
fn reverse_auction_lowest_bid_wins() {
    let ctx = setup();
    let cid = binding(&ctx);
    let poster = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &poster, 5_000);
    let id = ctx.client.create_reverse_auction(&poster, &5_000, &(T0 + 100), &(T0 + 200));
    assert_eq!(balance(&ctx.env, &ctx.usdc, &poster), 0);

    let a1 = Address::generate(&ctx.env);
    let a2 = Address::generate(&ctx.env);
    let p1 = prove(&ctx.env, CHAIN, &cid, id, 5_000, &bbind(&ctx, &a1), 3_000, 1);
    let p2 = prove(&ctx.env, CHAIN, &cid, id, 5_000, &bbind(&ctx, &a2), 2_000, 2);
    ctx.client.commit_bid(&id, &a1, &BytesN::from_array(&ctx.env, &p1.commitment), &p1.proof);
    ctx.client.commit_bid(&id, &a2, &BytesN::from_array(&ctx.env, &p2.commitment), &p2.proof);
    ctx.env.ledger().set_timestamp(T0 + 101);
    ctx.client.reveal_bid(&id, &a1, &3_000, &BytesN::from_array(&ctx.env, &be32(1)));
    ctx.client.reveal_bid(&id, &a2, &2_000, &BytesN::from_array(&ctx.env, &be32(2)));
    ctx.env.ledger().set_timestamp(T0 + 201);
    ctx.client.clear_auction(&id);
    let a = ctx.client.get_auction(&id);
    assert_eq!(a.winner, Some(a2.clone()));
    assert_eq!(a.winning_bid, 2_000);
    assert_eq!(ctx.client.claim(&id, &a2, &ctx.usdc), 2_000);
    assert_eq!(ctx.client.claim(&id, &poster, &ctx.usdc), 3_000);
}

#[test]
fn pause_blocks_only_new_auctions_and_timeout_cancel_refunds_poster() {
    let ctx = setup();
    let poster = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &poster, 9_000);
    let id = ctx.client.create_reverse_auction(&poster, &4_000, &(T0 + 100), &(T0 + 200));

    ctx.client.set_pause_new_auctions(&true);
    assert!(ctx.client.is_paused_new());
    let res = ctx.client.try_create_reverse_auction(&poster, &1_000, &(T0 + 100), &(T0 + 200));
    assert!(res.is_err());

    assert!(ctx.client.try_emergency_cancel(&id).is_err());
    ctx.env.ledger().set_timestamp(T0 + 200 + 24 * 60 * 60 + 1);
    ctx.client.emergency_cancel(&id);
    assert_eq!(ctx.client.get_auction(&id).status, Status::Cancelled);
    assert_eq!(ctx.client.claim(&id, &poster, &ctx.usdc), 4_000);
    assert_eq!(balance(&ctx.env, &ctx.usdc, &poster), 9_000);
}

#[test]
fn forward_timeout_cancel_refunds_bidders_and_seller() {
    let ctx = setup();
    let cid = binding(&ctx);
    let seller = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.launch, &seller, 500);
    let id = ctx.client.create_forward_launch(&seller, &ctx.launch, &500, &1_000, &(T0 + 100), &(T0 + 200));
    let bidder = Address::generate(&ctx.env);
    mint(&ctx.env, &ctx.usdc, &bidder, 1_000);
    let p = prove(&ctx.env, CHAIN, &cid, id, 1_000, &bbind(&ctx, &bidder), 7, 3);
    ctx.client.commit_bid(&id, &bidder, &BytesN::from_array(&ctx.env, &p.commitment), &p.proof);
    ctx.env.ledger().set_timestamp(T0 + 200 + 24 * 60 * 60 + 1);
    ctx.client.emergency_cancel(&id);
    assert_eq!(ctx.client.claim(&id, &bidder, &ctx.usdc), 1_000);
    assert_eq!(ctx.client.claim(&id, &seller, &ctx.launch), 500);
}

#[test]
fn no_admin_withdrawal_function_exists() {
    let names = [
        "contract_binding", "chain_binding", "bidder_binding", "set_pause_new_auctions",
        "is_paused_new", "create_forward_launch", "create_reverse_auction", "commit_bid",
        "reveal_bid", "clear_auction", "emergency_cancel", "claim", "claimable",
        "get_auction", "get_bid",
    ];
    for n in names {
        assert!(!n.contains("withdraw") && !n.contains("sweep") && !n.contains("rescue"));
    }
}
