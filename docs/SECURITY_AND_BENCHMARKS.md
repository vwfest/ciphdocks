# Solana Security Tests and Compute-Unit Benchmarks

This document covers the Solana program in `packages/contracts-solana`, including its on-chain fair-launch invariants, uniform clearing-price math, adversarial security test suite, Compute-Unit (CU) benchmarks, and Solana native Q1 2027 post-quantum readiness.

## Threat Model

### Protected assets

- USDC and launch tokens held in auction escrow vaults, and the pull credits created by settlement.
- Launch tokens locked in `TreasuryVault` accounts.
- Integrity of auction clearing, fixed-supply fair-launch checks, treasury cliffs, and agent spending caps.
- Confidentiality of bids before the reveal window.

### Trust boundaries

- Solana runtime: verifies transaction signatures, enforces account ownership and writability, supplies the clock, and rolls back failed transactions.
- CiphDocks program: validates canonical PDAs, authorities, deadlines, SPL Mint invariants, and account state.
- Classic SPL Token program and the configured USDC mint: the only supported token program and payment mint.
- Pause authority: trusted only to stop creation of new auctions and treasuries.
- Program upgrade authority: can replace the deployed program and is therefore fully trusted. This is outside the instruction-level checks below.
- Bidders, creators, and AI-agent spenders: untrusted or partially trusted callers.

### Adversaries

| Adversary | Capability | Mitigation |
| --- | --- | --- |
| MEV searchers and snipers | Observe, copy, or reorder commitments | Every forward bidder escrows the same `max_budget`. Commitments bind chain, program, auction, bidder, spend amount, and salt. Reveals open only after commits close. Uniform clearing is order-independent. |
| Malicious creator | Bid on their own auction, hide extra supply, freeze tokens, or drain a treasury early | Creator self-bids are rejected (`Custom(45)`). Both `CreateAuction` and `CreateTreasuryVault` enforce classic SPL Token, revoked `mintAuthority` (`Custom(51)`), revoked `freezeAuthority` (`Custom(53)`), and `>= 20%` Day-1 circulating supply (`Custom(49)`). `CreateTreasuryVault` enforces a hard 365-day cliff (`31,536,000` seconds, `Custom(52)`). |
| Compromised AI-agent spender | Spend treasury tokens | Cannot spend before the 365-day cliff (`Custom(46)`); limited by a fixed-epoch cap (`Custom(48)`); the owner can rotate the agent without resetting the current epoch's usage. |
| Griefers | Replay instructions, omit or substitute accounts, spam bidders, or execute dust drains | Canonical PDAs, one-time state transitions, ordered bid lists, a 64-bidder limit, ceiling-rounded payments (preventing zero-cost free tokens), and permissionless timeout cancellation. |
| Token-2022 fee or hook exploits | Deliver fewer tokens than sent or run transfer hooks | Token-2022 programs, mints, and token accounts are rejected. The SBF entrypoint checks exact balance changes after each transfer. |
| Compromised pause authority | Pause the protocol | Pause blocks only new auctions and new treasuries. Existing auctions can still be cancelled, settled, and claimed. |

### Uniform Clearing-Price & Allocation Math (`clear_forward`)

Forward launch auctions use a checked `u128` uniform-price pro-rata clearing mechanism with fixed-point price scaling:

- `PRICE_SCALE: u128 = 1_000_000_000` (`1e9`).
- Each revealed bidder `i` commits a sealed USDC spend `amount_i` (`1 <= amount_i <= max_budget == escrowed`).
- Order-independent aggregate demand: `total_demand = sum(amount_i)` in `u128`.
- Pro-rata token allocation (floor division):
  ```
  tokens_i = floor(sale_supply * amount_i / total_demand)
  ```
- Uniform payment (ceiling division when `tokens_i > 0`, else `0`):
  ```
  pay_i = ceil(tokens_i * total_demand / sale_supply)
  ```
- Stored fixed-point clearing price (USDC base units per launch-token base unit scaled by `PRICE_SCALE`, or `0` if `sold == 0`):
  ```
  clearing_price = floor(total_demand * PRICE_SCALE / sale_supply)
  ```

Mathematical invariants verified by unit and adversarial tests:

- **Zero over-allocation:** `sum(tokens_i) = sold <= sale_supply`; any rounding dust `unsold = sale_supply - sold` is credited back to the creator.
- **Exact budget bound:** Because `tokens_i <= sale_supply * amount_i / total_demand` and `amount_i` is an integer, `pay_i = ceil(tokens_i * total_demand / sale_supply) <= amount_i <= escrowed` always holds; `refund_i = escrowed - pay_i`.
- **Zero free-token dust drain:** Whenever `tokens_i > 0`, ceiling division guarantees `pay_i >= 1`; whenever `tokens_i == 0`, `pay_i == 0` and the bidder receives a 100% refund.
- **Strict fund conservation:** `sum(pay_i) == raised` and all USDC + launch-token vaults drain to `0` after claims.

### Scope limitations and non-goals

- Self-bid prevention checks only the creator's own address. It does not detect separate wallets controlled by the same person.
- A commitment hides a bid only if the bidder uses a private, unpredictable salt. A unit test cannot prove cryptographic hiding; the tests verify that only the salted commitment is stored and that different salts produce different commitments.
- A bidder who does not reveal before the deadline receives no allocation and can recover escrowed USDC. The protocol does not force bidders to reveal.
- After the 365-day cliff, the treasury owner can withdraw the remaining tokens without the agent cap.
- Pausing does not freeze existing treasury withdrawals after the cliff.
- Not covered: compromise of the program upgrade authority, compromise of a user's own wallet, freezes or other controls on the USDC mint, Solana consensus or clock failures, market manipulation outside this program, and formal verification.
- Clearing fails atomically with `Overflow` when aggregate payments or the scaled `clearing_price` exceed `u64`. The failed transaction rolls back, and participants can recover 100% of escrowed funds after the cancellation grace period.

## Adversarial Test Matrix

All 41 adversarial regression tests below are in [`packages/contracts-solana/tests/adversarial_security.rs`](../packages/contracts-solana/tests/adversarial_security.rs). They call the same encoded `processor::process` entry that the SBF program uses. Every expected rejection checks both the error variant and its numeric code, and compares all accounts before and after the call, including owners, lamports, data, and token balances. The native harness models transaction rollback; the benchmark separately executes the compiled program on a local validator.

| Threat vector | Test function | Expected on-chain error |
| --- | --- | --- |
| Observer reads bid details from stored commitment | `commitments_store_only_salted_hashes_with_uniform_escrow` | None; stored bids contain no plaintext amount and escrow is uniform |
| Copy another bidder's commitment | `copied_commitment_cannot_be_revealed_by_another_bidder` | `CommitmentMismatch` (25); `Unauthorized` (31) |
| Reveal wrong amount, wrong salt, or noncanonical salt | `reveal_rejects_wrong_amount_salt_and_noncanonical_salt` | `CommitmentMismatch` (25); `InvalidReveal` (26); `NonCanonicalField` (24) |
| Reveal a commitment made for another auction, chain, or program | `reveal_rejects_commitments_bound_to_other_auctions_chains_or_programs` | `CommitmentMismatch` (25); `WrongOwner` (5); `InvalidAccountData` (40) |
| Reveal or clear outside the allowed time window | `reveal_window_boundaries_are_enforced` | `RevealNotOpen` (16); `RevealClosed` (17); `ClearTooEarly` (18) |
| Replay commitment or reveal in the same or another auction | `cross_auction_commitment_and_reveal_replay_rejected` | `AlreadyBid` (20); `CommitmentMismatch` (25); `AlreadyRevealed` (21) |
| Double clear, settle, or claim | `duplicate_clear_settle_and_claim_rejected` | `WrongStatus` (14); `NotSettled` (43); `NothingToClaim` (27); `WrongOwner` (5) |
| Substitute bid, credit, or vault accounts across auctions | `cross_auction_bid_and_credit_substitution_rejected` | `AlreadyBid` (20); `BidNotFound` (13); `InvalidPda` (4); `Unauthorized` (31) |
| Creator bids on own auction | `creator_self_bid_rejected_without_touching_escrow` | `CreatorSelfBidForbidden` (45) |
| Active or malformed mint authority in `CreateTreasuryVault` | `active_or_malformed_mint_authority_rejected` | `MintAuthorityNotRevoked` (51) |
| Active mint/freeze authority or `< 20%` supply in `CreateAuction` | `create_auction_enforces_revoked_mint_and_freeze_authority_and_min_supply` | `MintAuthorityNotRevoked` (51); `FreezeAuthorityNotRevoked` (53); `FairLaunchShareTooLow` (49) |
| Active or malformed freeze authority in `CreateTreasuryVault` | `create_treasury_vault_rejects_active_freeze_authority` | `FreezeAuthorityNotRevoked` (53) |
| Day-1 auction share below 20% (19.99%, 19.9999%); exact 20% accepted | `hidden_supply_below_twenty_percent_rejected_at_exact_boundary` | `FairLaunchShareTooLow` (49) |
| Zero mint supply, hidden supply, or over-allocation | `zero_and_inflated_mint_supply_rejected` | `InvalidMint` (6); `FairLaunchShareTooLow` (49); `InvalidAmount` (10); `InsufficientFunds` (44); `AccountAlreadyInUse` (32) |
| Treasury cliff shorter than 365 days (`31,536,000s`) | `treasury_cliff_shorter_than_365_days_rejected` | `CliffTooShort` (52) |
| Owner or agent drains treasury before cliff; exact cliff succeeds | `pre_cliff_owner_and_agent_drains_rejected_until_exact_cliff` | `CliffNotReached` (46) |
| Unauthorized or unsigned treasury actions; rotated-out agent | `unauthorized_treasury_actions_rejected` | `Unauthorized` (31); `NotSigner` (2); `InvalidTokenAccount` (8); `EpochCapExceeded` (48) |
| Single or cumulative agent spend above cap | `single_and_cumulative_agent_spends_over_cap_rejected` | `EpochCapExceeded` (48); `InsufficientFunds` (44); `InvalidAmount` (10) |
| Spend at epoch boundary or after a backwards clock | `fixed_epoch_rollover_occurs_only_at_exact_boundary` | `EpochCapExceeded` (48) |
| Carry unused caps across skipped epochs | `skipped_epochs_do_not_carry_over_unused_caps` | `EpochCapExceeded` (48) |
| Spend or withdraw more than treasury holds | `treasury_cannot_pay_more_than_remaining_locked_funds` | `InsufficientFunds` (44) |
| Token-2022 in `CreateAuction` | `token_2022_rejected_by_create_auction` | `InvalidTokenProgram` (7); `InvalidMint` (6); `InvalidTokenAccount` (8) |
| Token-2022 in `CreateTreasuryVault` | `token_2022_rejected_by_create_treasury_vault` | `InvalidTokenProgram` (7); `InvalidMint` (6); `InvalidTokenAccount` (8) |
| Token-2022 in `CommitBid` | `token_2022_rejected_by_commit_bid` | `InvalidTokenProgram` (7); `InvalidMint` (6); `InvalidTokenAccount` (8) |
| Token-2022 in `Claim` and treasury payouts | `token_2022_rejected_by_claim_and_treasury_payouts` | `InvalidTokenProgram` (7); `InvalidMint` (6); `InvalidTokenAccount` (8) |
| Transfer delivers less than requested | `fee_on_transfer_rolls_back_commit_and_claim` | `BalanceDeltaMismatch` (39) |
| Pause blocks creation; cleared auction still settles and pays | `paused_config_blocks_creation_but_allows_cleared_withdrawals` | `Paused` (9); `Unauthorized` (31) |
| Pause still allows emergency cancellation and refunds | `paused_config_allows_emergency_cancel_and_refunds` | `CancelTooEarly` (19) before the grace period |
| Activity on a cancelled auction; repeated refunds | `cancelled_auction_rejects_activity_and_refunds_once` | `WrongStatus` (14); `NotSettled` (43); `NothingToClaim` (27) |
| Extreme auction supply, budget, deadlines, or auction counter | `extreme_auction_parameters_fail_without_partial_state` | `InvalidAmount` (10); `InsufficientFunds` (44); `Overflow` (28); `InvalidDeadlines` (11) |
| Maximum valid supply, budget, and bid | `maximum_bid_and_supply_clear_and_conserve_funds` | None; full `u64::MAX` supply cleared at `PRICE_SCALE` |
| Inconsistent bid amount exceeding escrow | `demand_overflow_blocks_clearing_and_preserves_refunds` | `InvalidReveal` (26) |
| Aggregate payment overflow | `aggregate_payment_overflow_is_rejected_atomically` | `Overflow` (28) |
| Extreme `clearing_price` `u64` overflow | `clearing_price_u64_overflow_rejected_atomically_and_refunds_preserved` | `Overflow` (28); emergency cancel refunds 100% |
| Extreme treasury amounts, caps, cliff, and epoch duration | `extreme_treasury_parameters_are_checked` | `InvalidEpochDuration` (50); `InvalidCaps` (33); `InvalidAmount` (10); `Overflow` (28); `InvalidCliff` (47); `CliffNotReached` (46); `InsufficientFunds` (44) |
| Treasury accounting counter overflow | `treasury_counter_overflow_rejected_atomically` | `Overflow` (28); `InvalidEpochDuration` (50) |
| Single-bidder uniform clearing distributes full Day-1 supply | `uniform_clearing_single_bidder_receives_full_day1_supply` | None; full 300,000 tokens distributed, excess USDC refunded |
| Multi-bidder pro-rata clearing and zero-free-token dust-drain prevention | `uniform_clearing_multi_bidder_pro_rata_and_dust_drain_prevented` | None; pro-rata allocation and ceiling-rounded payments conserved |
| Pro-rata rounding dust | `pro_rata_dust_returns_to_creator_and_cannot_be_claimed_twice` | `NothingToClaim` (27) on repeated claim |
| Bids rounded down to zero allocation | `zero_allocation_dust_bids_receive_full_refunds` | None; full refunds |
| Varied clearing scenarios conserve tokens | `varied_clearing_scenarios_conserve_every_base_unit` | None; funds conserved |

`RevealBid` does not accept a separate chain or domain value; the program derives those from on-chain state. The domain test therefore commits values computed for other domains and checks that revealing them fails.

A single SPL token vault cannot hold more than `u64::MAX` base units. The aggregate clearing-overflow, tampered-bid, and treasury counter-overflow tests inject inconsistent stored state to verify that the defensive checked arithmetic still rejects the operation, then restore valid state and verify refunds.

Run the Rust tests from the repository root:

```sh
cd packages/contracts-solana
cargo test --offline
```

## Compute-Unit Benchmark Report

### Reproduction

Requirements: Solana CLI with `solana-test-validator`, the SBF platform tools, and Node.js 22.6 or newer (for TypeScript type stripping). No additional npm or Cargo packages are needed.

```sh
node --experimental-strip-types scripts/bench-solana-cu.mjs --out /tmp/ciphdocks-cu.json
```

The script builds the program with `cargo-build-sbf --no-rustup-override --skip-tools-install --features sbf`. If installed platform tools are found under `$HOME/.cache/solana`, it adds them to `PATH`. Pass `--skip-build` to reuse an existing binary.

The script starts an isolated validator bound to localhost, verifies that the loaded program bytes match the built binary, and uses ephemeral keys kept only in memory. It stops the validator and deletes its temporary ledger on exit. It has no option to use a remote RPC endpoint.

The program accepts only the fixed Circle Devnet USDC mint address. The local validator therefore loads a fresh test mint at that address, controlled by an ephemeral local key. Both local tokens are minted through the classic SPL Token program, and the launch token's mint authority and freeze authority are revoked before the auction.

Each measurement is one signed transaction containing one instruction, confirmed on the local validator. The value is the transaction metadata's `computeUnitsConsumed`, including CPIs, and is checked against the program's compute log. No compute-budget instruction is added, so each transaction uses the default 200,000 CU budget. The auction has two bidders (`400,000` and `300,000` USDC base units on `300,000` launch tokens, allocating `171,428` + `128,571` = `299,999` tokens with `1` unsold base unit returned to the creator) and waits for real local-clock deadlines.

`CreateAuction` below means the `CreateForwardLaunch` instruction.

### Successful execution paths

| Instruction | CU | % of 200,000 CU | Result | Scenario |
| --- | ---: | ---: | --- | --- |
| CreateAuction | 152,953 | 76.48% | success | Forward launch; 300,000 of 1,000,000 tokens |
| CommitBid | 103,368 | 51.68% | success | First bidder; escrows 1,000,000 USDC base units |
| RevealBid | 43,141 | 21.57% | success | First bidder reveals correct amount and salt |
| ClearAuction | 82,963 | 41.48% | success | Two revealed bids |
| SettleBid | 83,074 | 41.54% | success | First winning bidder; creates USDC refund and launch-token credits |
| SettleCreator | 67,130 | 33.56% | success | Creates USDC proceeds and unsold-token credits |
| Claim | 58,870 | 29.43% | success | Bidder claims allocated launch tokens |
| CreateTreasuryVault | 90,894 | 45.45% | success | New treasury; 365-day cliff; 400,000 tokens locked |
| TreasuryAgentSpend | 21,348 | 10.67% | success | Successful post-cliff spend from local fixture treasury |
| WithdrawTreasury | 21,295 | 10.65% | success | Successful post-cliff owner withdrawal from local fixture treasury |
| UpdateTreasuryAgent | 7,921 | 3.96% | success | Owner rotates agent and changes cap before the cliff |

### Additional and rejected paths

| Instruction | CU | % of 200,000 CU | Result | Scenario |
| --- | ---: | ---: | --- | --- |
| TreasuryAgentSpend (pre-cliff) | 8,107 | 4.05% | Custom(46) | Rejected before the real 365-day cliff |
| WithdrawTreasury (pre-cliff) | 8,107 | 4.05% | Custom(46) | Rejected before the real 365-day cliff |
| CommitBid (second bidder) | 101,363 | 50.68% | success | Second bidder; escrows 1,000,000 USDC base units |
| RevealBid (second bidder) | 43,141 | 21.57% | success | Second bidder reveals correct amount and salt |
| SettleBid (second bidder) | 69,004 | 34.50% | success | Second winning bidder; creates two credits |
| Claim (USDC) | 90,503 | 45.25% | success | Bidder claims USDC refund |

The successful `TreasuryAgentSpend` and `WithdrawTreasury` measurements use a separate local genesis fixture for auction 2, loaded with `solana-test-validator --account-dir`. Its treasury cliff is in the past, and its vault is funded with local test tokens. The program binary is unchanged, and the 365-day minimum cliff still applies to newly created treasuries. The pre-cliff rejections above were measured on the treasury created normally for auction 1.

Compute usage can vary between runs because the script generates fresh keys, which changes the number of PDA bump derivations. These are single-run measurements, not worst-case bounds; `ClearAuction`, in particular, grows linearly with the number of bidders.

### Binary and toolchain

- SBF binary: `179,544 bytes`
- SHA-256: `baf89ff5909e14d1210e2a79157398ae86c4065f67f45b9c13ee40a325a9a816`
- Solana CLI: `solana-cli 4.4.2 (src:1def29ed; feat:9fd5a0b5, client:Agave)`
- Test validator: `solana-test-validator 4.4.2 (src:1def29ed; feat:9fd5a0b5, client:Agave)`
- SBF builder: `cargo-build-sbf 4.5.0 Default platform-tools: v1.57 Default Rust: 1.95.0`
- Rust compiler used for the SBF build: `rustc 1.95.0-dev (ae660768a 2026-08-17)`
- Cargo: `cargo 1.85.1 (d73d2caf9 2024-12-31)`
- Node.js: `v24.24.0`

## Native Q1 2027 Solana Post-Quantum Readiness

The Solana program deliberately implements **no custom post-quantum cryptography**. Adding signature verification inside the program would increase transaction size and compute usage, introduce a non-standard audit surface, and require the program to maintain its own signature-verification code. Signature verification remains the responsibility of the Solana runtime. The legacy agent account stores an optional `pq_policy` value, but the program only compares that value; it does not verify a post-quantum signature.

Every CiphDocks authority is stored as a standard 32-byte Solana `Pubkey`:

- `Config.pause_authority`
- `Auction.creator`
- `Bid.bidder` and `Credit.owner`
- `TreasuryVault.owner_authority`
- `TreasuryVault.agent_spender`

The program reads the runtime-provided `is_signer` flag and compares the signing account's 32-byte address with the stored authority. It does not itself verify Ed25519 signatures for these authorities. Program-owned vaults transfer tokens using PDA signatures.

This design is compatible with the address model proposed by [SIMD-0759, Typed Transaction Signers](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0759-typed-transaction-signers.md). That proposal adds runtime-verified ML-DSA-44 signatures while keeping signer addresses 32 bytes and leaving the program ABI unchanged. A new auction or treasury whose authorities are post-quantum addresses should therefore work without changing CiphDocks account layouts or instruction handlers. The treasury owner can also rotate `agent_spender` to a post-quantum address with `UpdateTreasuryAgent`.

This is not an unconditional guarantee, and existing authorities do not become post-quantum automatically:

- SIMD-0759 derives a distinct address for each non-Ed25519 key. It explicitly does not migrate existing Ed25519 accounts. Existing auctions, credits, and treasuries controlled by Ed25519 keys remain dependent on those keys unless the user moves funds or, where the program allows it, changes the authority.
- CiphDocks has no instruction to change an existing auction's `creator`, a bid's `bidder`, a credit's `owner`, the `pause_authority`, or a treasury's `owner_authority`. Protecting those existing positions would require withdrawal and recreation, or a future runtime mechanism that migrates existing addresses.
- [SIMD-0772, Post-Quantum Consensus Safety](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0772-post-quantum-consensus-safety.md) concerns validator finality votes in Alpenglow. It is a consensus-level change and does not itself change CiphDocks user authorization.
- At the time of writing, SIMD-0759 is marked `Idea` and SIMD-0772 is marked `Draft`. The targeted Q1 2027 timing and final behavior depend on Solana adopting and activating these proposals. The program upgrade authority would also need to move to a post-quantum address.
