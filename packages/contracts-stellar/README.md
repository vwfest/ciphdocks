# contracts-stellar

Stellar Soroban contracts for CiphDocks Phase 1.

- `contracts/auction`: USDC auction escrow for forward launches and reverse agent auctions. Proofs are checked with the Groth16 verifier bound to `chain_id` and `contract_id`. Pause blocks only new auctions. Refunds are pull claims. Timeout cancel is permissionless and refunds the poster and bidders. There is no admin withdrawal.
- `contracts/mldsa-account`: ML-DSA-65 custom account v2. `spend` enforces a per-call USDC cap and a rolling 24h USDC cap. `rotate_key` replaces the owner key and keeps the account address, balance and history. `__check_auth` only authorizes calls to this account, so a direct USDC `transfer` or `approve` cannot bypass the caps. `owner_withdraw` is signed by the owner and is not capped, matching the Base agent wallet.

Test: `cargo test --workspace` with Rust 1.92.

A wasm release build needs `stellar contract build` (stellar-cli v30+), which is not installed here. Native tests use the Soroban test host.
