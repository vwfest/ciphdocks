# circuits

`bid_validity.circom` is the universal CiphDocks bid-validity circuit.

It proves `0 < bid_amount <= max_budget` and outputs
`commitment = Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt)`.

Public inputs: `chain_id`, `contract_id`, `auction_id`, `max_budget`, `bidder_hash`.
Private inputs: `bid_amount`, `salt`.

Range checks: `bid_amount`, `max_budget`, `auction_id`, and `chain_id` are 64-bit. `salt`, `bidder_hash`, and `contract_id` are 248-bit.

`setup.sh` compiles the circuit and runs a deterministic single-party development/testnet setup. It is not a production MPC ceremony.
