use ciphdocks_solana::poseidon::*;
use num_bigint::BigUint;

fn n(x: &[u8; 32]) -> String { BigUint::from_bytes_be(x).to_string() }

#[test]
fn poseidon_matches_circomlibjs() {
    let out = poseidon6(&[fr_from_u64(900), fr_from_u64(1), fr_from_u64(1), fr_from_u64(2), fr_from_u64(25000000), fr_from_u64(12345)]).unwrap();
    assert_eq!(n(&out), "11705993273999782763309980768787101937896552804417514885454299772833183504169");
    let prog = [7u8; 32];
    let bidder = [9u8; 32];
    assert_eq!(n(&program_binding(&prog)), "148808769708353825542025248353270669193266659866425356641315011971975663447");
    assert_eq!(n(&bidder_binding(&bidder)), "317387491278429216198130219424519284290648827318093500526558772407850133911");
    let c = bid_commitment(900, &prog, 1, &bidder, 25000000, &fr_from_u64(12345)).unwrap();
    assert_eq!(n(&c), "21822530871292826150048902830250668363214231284177415351035542288538544692271");
}

#[test]
fn constants_decode() {
    use ciphdocks_solana::processor::*;
    assert_eq!(base58_pubkey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").unwrap(), TOKEN_PROGRAM_ID);
    let m = circle_devnet_usdc_mint();
    assert_eq!(m.len(), 32);
    assert!(base58_pubkey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncD0").is_none());
    for (name, len) in [("config", ciphdocks_solana::codec::CONFIG_LEN)] { let _ = (name, len); }
    let c = ciphdocks_solana::codec::Config { bump: 1, pause_authority: [1;32], usdc_mint: m, chain_id: 900, next_id: 1, paused_new: false };
    assert_eq!(c.encode().len(), ciphdocks_solana::codec::CONFIG_LEN);
    assert_eq!(ciphdocks_solana::codec::Config::decode(&c.encode()).unwrap(), c);
}
