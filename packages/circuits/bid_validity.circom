pragma circom 2.1.6;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/comparators.circom";
include "circomlib/circuits/bitify.circom";

// SPDX-License-Identifier: AGPL-3.0-only
// CiphDocks universal bid-validity circuit (Circom 2.1.x).
//
// Statement: the prover knows a private bid_amount and salt such that
//   0 < bid_amount <= max_budget
// and the public commitment is
//   commitment = Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt)
//
// Public inputs (also bound by the verifier): chain_id, contract_id, auction_id,
// max_budget, bidder_hash. Private inputs: bid_amount, salt.
//
// Domain separation:
//   chain_id     - CiphDocks chain registry id (see packages/prover/src/chains.ts)
//   contract_id  - field element derived from the auction contract instance
//                  (EVM: address as integer; Soroban: reduced hash of strkey)
//
// Range checks: bid_amount, max_budget, auction_id, chain_id use 64-bit
// decomposition; salt, bidder_hash, contract_id use 248-bit decomposition so
// every comparison is non-wrapping and every input is a unique field element
// representative (no modular aliasing of public inputs).

template CiphDocksBidValidity() {
    signal input bid_amount;   // private
    signal input salt;         // private
    signal input chain_id;     // public
    signal input contract_id;  // public
    signal input auction_id;   // public
    signal input max_budget;   // public
    signal input bidder_hash;  // public
    signal output commitment;

    // Range checks
    component bidBits = Num2Bits(64);
    bidBits.in <== bid_amount;

    component budgetBits = Num2Bits(64);
    budgetBits.in <== max_budget;

    component auctionBits = Num2Bits(64);
    auctionBits.in <== auction_id;

    component chainBits = Num2Bits(64);
    chainBits.in <== chain_id;

    component saltBits = Num2Bits(248);
    saltBits.in <== salt;

    component bidderBits = Num2Bits(248);
    bidderBits.in <== bidder_hash;

    component contractBits = Num2Bits(248);
    contractBits.in <== contract_id;

    // bid_amount > 0
    component gtZero = GreaterThan(64);
    gtZero.in[0] <== bid_amount;
    gtZero.in[1] <== 0;
    gtZero.out === 1;

    // bid_amount <= max_budget
    component leBudget = LessEqThan(64);
    leBudget.in[0] <== bid_amount;
    leBudget.in[1] <== max_budget;
    leBudget.out === 1;

    // commitment = Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt)
    component hasher = Poseidon(6);
    hasher.inputs[0] <== chain_id;
    hasher.inputs[1] <== contract_id;
    hasher.inputs[2] <== auction_id;
    hasher.inputs[3] <== bidder_hash;
    hasher.inputs[4] <== bid_amount;
    hasher.inputs[5] <== salt;
    commitment <== hasher.out;
}

component main {public [chain_id, contract_id, auction_id, max_budget, bidder_hash]} = CiphDocksBidValidity();
