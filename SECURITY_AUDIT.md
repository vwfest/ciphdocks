# CiphDocks Security Audit Report (Step 2 Contracts & Circuits)

Date: December 25, 2026 (America/Los_Angeles)
Scope:
- `packages/contracts-evm/contracts/CiphDocksAuctionEscrow.sol`
- `packages/contracts-evm/contracts/CiphDocksAgentWallet.sol`
- `packages/contracts-evm/contracts/CiphDocksBidVerifier.sol`
- `packages/contracts-stellar/contracts/auction/src/{lib.rs,groth16.rs,poseidon.rs,vk.rs}`
- `packages/contracts-stellar/contracts/mldsa-account/src/lib.rs`
- `packages/circuits/bid_validity.circom` & `packages/prover/src/index.ts`

All findings below were identified via adversarial line-by-line review, remediated directly in the contracts, and locked down with exploit-regression tests.

---

## Summary of Findings

| ID | Severity | Component | Summary | Status |
|---|---|---|---|---|
| F-01 | Critical | EVM Escrow, Soroban Auction | Untrusted `bidderHash` / `bidder_hash` parameter allowed mempool proof front-running & identity spoofing | Fixed + Tested |
| F-02 | Critical | EVM Escrow (`seedLp`) | LP seeder could return `usdc`/`launchToken` as `lpToken` (burning escrowed USDC), spoof pre-existing LP balance, omit slippage floor, or trap unspent residuals | Fixed + Tested |
| F-03 | High | EVM AgentWallet, Soroban ML-DSA Account v2 | Unbounded per-spend arrays (`Spend[]` / `Vec<Spend>`) allowed tiny-spend spam to DoS gas / Soroban instance storage | Fixed + Tested |
| F-04 | High | EVM Escrow | `maxBudget > uint64.max` could create unbiddable auctions (circuit uses 64-bit range checks); `revealBid` did not enforce canonical `salt < BN254_FR` | Fixed + Tested |
| F-05 | High | Soroban Auction | `create_forward_launch` did not reject `launch_token == usdc`, allowing settlement/sale credit key collision | Fixed + Tested |
| F-06 | Medium | EVM Escrow | Zero-raised forward launches with LP enabled trapped `lpTokenReserve` for 7 days (`LP_SEED_WINDOW`) | Fixed + Tested |
| F-07 | Medium | EVM Escrow, EVM AgentWallet | Non-zero-to-non-zero approve compatibility, zero-address/duplicate owner rotation bricking, self-spend griefing, fee-on-transfer & reentrancy verification | Fixed + Tested |
| F-08 | Medium | Soroban Auction, Soroban ML-DSA Account v2 | Missing `extend_ttl` calls on instance and persistent storage writes | Fixed + Tested |

---

## Detailed Findings & Remediations

### F-01 (Critical) — On-Chain Bidder Binding Missing in `commitBid` / `commit_bid`
- **Root Cause**: Both `CiphDocksAuctionEscrow.commitBid` and `ciphdocks-auction::commit_bid` accepted `bidderHash` / `bidder_hash` as an untrusted caller argument and passed it directly into Groth16 verification. An attacker monitoring the mempool could front-run a bidder's valid proof under a different address (especially dangerous in reverse auctions where bidding escrows 0 USDC, enabling free bidder-slot griefing).
- **Fix**:
  - **EVM**: Removed `bidderHash` parameter from `commitBid`; derived `uint256(uint160(msg.sender))` on-chain (exposed via `bidderBinding(address)`).
  - **Soroban**: Removed `bidder_hash` parameter from `commit_bid`; derived `SHA-256(XDR(bidder))[..31]` (248-bit canonical field element) on-chain (exposed via `bidder_binding(env, bidder)`).
- **Regression Tests**:
  - EVM: `forward: proof bound to another chain, contract, auction, or bidder is rejected`
  - Soroban: `proof_for_other_chain_contract_or_bidder_is_rejected`

### F-02 (Critical) — LP Seeder Token Aliasing, Balance Spoofing, Slippage & Residual Accounting
- **Root Cause**: `CiphDocksAuctionEscrow.seedLp` checked `IERC20Min(lpToken).balanceOf(address(this)) >= lpAmount` without rejecting `lpToken == address(usdc)` or `lpToken == launchToken`, without measuring newly minted LP delta against previously locked LP balances, and without a `minLpOut` slippage check. A malicious or buggy seeder could return `usdc` as `lpToken` and trigger `BURN_ADDRESS` transfer of other auctions' escrowed USDC, or spoof 0-mint LP against prior launches.
- **Fix**:
  - Added `minLpOut` to `LpConfig` and `lockedLpBalance[lpToken]` tracking in storage.
  - Explicitly reject `lpToken == address(0) || lpToken == address(usdc) || lpToken == token` (`InvalidLpToken`).
  - Compute `actualLp = balanceOf(escrow) - lockedLpBalance[lpToken]`; enforce `actualLp >= lpAmount && actualLp >= a.lpMinOut`.
  - Measure exact `usdcSpent` and `tokenSpent` deltas; credit any unspent dust back to `claimable[auctionId][creator]` so nothing is trapped.
  - Reset approvals to `0` before non-zero approve and after `seed()`.
- **Regression Test**:
  - EVM: `EXPLOIT (F-02): malicious LP seeder cannot alias USDC, spoof 0-mint LP, violate minLpOut, or reenter`

### F-03 (High) — Unbounded Rolling-Window Spend Array DoS
- **Root Cause**: Both `CiphDocksAgentWallet` (`Spend[] private spends`) and `MlDsaAccountV2` (`Vec<Spend>` in instance storage) appended a record on every `spend()` and iterated over them on every call. Spamming 1-wei / 1-stroop spends could exhaust EVM block gas or Soroban's 64 KB instance storage limit, bricking the wallet.
- **Fix**: Replaced unbounded arrays with a fixed-size **25-bucket hourly ring buffer** (`HourBucket[25]` on EVM, `Map<u32, HourBucket>` with 25 slots on Soroban). Lookup and update are strictly **O(25)** constant time and constant storage regardless of transaction count, and strictly conservative across any 24-hour sliding window.
- **Regression Tests**:
  - EVM: `EXPLOIT (F-03, F-07): high-s malleability, zero-owner rotation, self-spend, and 1-wei spend spam DoS` (verifies constant gas across 50 spends)
  - Soroban: `exploit_tiny_spend_spam_stays_bounded_and_self_spend_rejected`

### F-04 (High) — Circuit 64-Bit Budget Bounds & Canonical Salt Enforcement
- **Root Cause**: `bid_validity.circom` constrains `max_budget` and `auction_id` to 64 bits (`Num2Bits(64)`), but EVM `createForwardLaunch` / `createReverseAuction` allowed `uint256 maxBudget > type(uint64).max`, which would create permanently unbiddable auctions. `revealBid` also did not reject `salt >= BN254_FR`, allowing modularly aliased reveal inputs.
- **Fix**: Enforced `maxBudget <= type(uint64).max` and `nextAuctionId <= type(uint64).max` on creation, and `salt < BN254_FR` in `revealBid` (Soroban's `poseidon6` already rejects inputs `>= FR_MODULUS_BE`).
- **Regression Tests**:
  - EVM: `EXPLOIT (F-04): maxBudget > uint64.max rejected so unbiddable auctions cannot be created`, `forward: reveal checks commitment, window, and canonical salt`
  - Soroban: `exploit_non_canonical_salt_rejected_on_reveal`

### F-05 (High) — Soroban Forward Launch Token Collision (`launch_token == usdc`)
- **Root Cause**: `ciphdocks-auction::create_forward_launch` did not verify `launch_token != usdc`, allowing sale token and settlement USDC credits to collide on the same storage key.
- **Fix**: Added `if launch_token == usdc(&env) { return Err(Error::InvalidToken); }`.
- **Regression Test**:
  - Soroban: `exploit_launch_token_equal_usdc_is_rejected`

### F-06 (Medium) — Zero-Raised Forward Launch LP Reserve 7-Day Lockup
- **Root Cause**: When a forward launch with LP enabled cleared with 0 raised USDC (or `lpUsdc == 0` due to rounding), `a.lpStatus` was set to `Reserved`, causing `seedLp()` to revert with `LpNoLiquidity` and locking `lpTokenReserve` for 7 days until `releaseUnseededLp()`.
- **Fix**: When `lpUsdc == 0` at clearing, immediately mark `a.lpStatus = LpStatus.Released` and credit `a.lpTokenReserve` back to `claimable[auctionId][creator][launchToken]`.
- **Regression Test**:
  - EVM: `EXPLOIT (F-06): zero-raised forward launch immediately releases LP token reserve to seller`

### F-07 (Medium) — Token Edge Cases, Reentrancy & AgentWallet Surface Hardening
- **Checks & Fixes**:
  - Verified fee-on-transfer ERC20s revert via strict balance-delta check in `_pull`.
  - Verified malicious reentrant ERC20 transfer callbacks cannot re-enter `claim()` (protected by CEI + `nonReentrant`).
  - Hardened `CiphDocksAgentWallet`: rejected all-zero `owner` / `newOwner` (prevents permanent ECDSA bricking), rejected duplicate rotation, rejected self-spend (`to == address(this)`), added `nonReentrant` on `rotateOwner` / `setCaps`, verified high-`s` ECDSA signature malleability rejection, and verified ABI contains no `approve` / `execute` / arbitrary `call` bypass surface.
  - Hardened `_forceApprove` to zero allowance before setting a non-zero allowance.
- **Regression Tests**:
  - EVM: `EXPLOIT (F-07): fee-on-transfer ERC20 rejected on createForwardLaunch`, `EXPLOIT (F-07): reentrant ERC20 cannot double-claim via transfer callback`, `EXPLOIT (F-03, F-07): ...`

### F-08 (Medium) — Soroban Storage TTL Extensions
- **Root Cause**: Persistent and instance storage entries in `ciphdocks-auction` and `ciphdocks-mldsa-account` did not call `extend_ttl`, risking archival before pull claims or key rotations on mainnet.
- **Fix**: Added `bump_instance` and `bump_persistent` (`extend_ttl(17_280, 518_400)`) across all state writes in both Soroban contracts.

---

## Verified Invariants
- **Exact Escrow Conservation**: For forward launches, `sum(allocations) + unsold == saleSupply` and `sum(bidder refunds) + sellerUsdc + lpUsdcReserved == sum(bidder escrowed)` to the exact wei/stroop.
- **Zero Admin Withdrawal**: Neither EVM nor Soroban escrow exposes any `withdraw`, `sweep`, `rescue`, `drain`, or `skim` path.
- **Pause-New-Only & Permissionless Exit**: Pausing blocks only new auction creation; `clear`, `emergencyCancel`, and pull `claim` remain open.
- **Trusted Setup Caveat**: `packages/circuits/artifacts/` uses a single-party dev/testnet Groth16 setup and MUST be replaced with a multi-party ceremony before mainnet deployment.

## Step 4 — CiphDocksV2LpSeeder

| ID | Severity | Component | Summary | Status |
|---|---|---|---|---|
| F-09 | High | CiphDocksV2LpSeeder | Seeder must only accept the escrow, reject fake/aliased LP pairs, enforce slippage and deadline, reset router allowances, and return residuals | Fixed + Tested |

### F-09 (High) — Production V2 LP seeder adapter
- **Design**: `CiphDocksV2LpSeeder` implements the escrow `seed` interface and an explicit `seedLp` entry with `minToken`, `minUsdc`, `minLpOut`, and `deadline`.
- **Caller**: only the bound escrow may call `seed`, `seedLp`, or `configure`.
- **Binding**: router, factory, and USDC are immutable. The escrow is bound once by the deployer because the seeder must be deployed before the escrow that stores the seeder address. After `bindEscrow`, the escrow address cannot be changed.
- **Pair check**: LP token is `factory.getPair(usdc, launchToken)` (created if missing). Zero address, USDC, launch token, seeder, and escrow are rejected. `token0`/`token1` must be exactly the USDC/launch-token pair.
- **LP accounting**: newly minted LP is the seeder's pair-balance delta, must be non-zero, at least the router-reported liquidity, and at least `minLpOut`. LP is transferred to the escrow.
- **Residuals**: unspent launch tokens and USDC left on the seeder are returned to the escrow in the same transaction.
- **Approvals**: router allowance is zeroed before setting a new allowance and reset to zero after `addLiquidity`.
- **Reentrancy**: `nonReentrant` on both entry points.
- **Regression tests** (`packages/contracts-evm/test/seeder.test.mjs`): residual return, unauthorized caller, zero-LP router, USDC alias pair, slippage breach, expired deadline, reentrant callback.


## Solana Phase 1 — `packages/contracts-solana`

Native state-machine tests: 44 passed, 0 failed (`cargo test`: 28 auction, 14 agent, 2 vector). The SBPFv3 build was deployed to a local validator and exercised end to end (initialize, forward launch, commit, duplicate commit rejection, wrong-salt reveal rejection `0x19`, reveal via the Poseidon syscall at about 43k CU, pause, clear, settle, claim while paused, double-claim rejection, agent init). Devnet status: `deployed` — program `8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm` at slot `537229375`; the dumped on-chain bytecode sha256 `2ad3445ca0f23f2439c78461cd6c06b33d0acaee65bc7c08e5d7c57c051a9894` matches the local SBPFv3 artifact (258,368 bytes). The upgrade authority is the deployer `9GCMaBsQDQSMoYwDAnVH3ccAspuEkT8DPHfVS7iUGb33`, so the program remains upgradeable by that key.

| Threat | Control | Regression |
| --- | --- | --- |
| PDA spoofing / wrong bump / wrong owner | Canonical seeds `auction`, `vault`, `bid`, `credit`, `agent`; stored bump; program-owner checks | `exploit_pda_spoofing_wrong_auction_account_rejected`, `exploit_wrong_bump_or_non_canonical_pda_rejected`, `exploit_wrong_owner_program_account_rejected`, `exploit_substituted_vault_pda_rejected`, `exploit_bid_pda_for_other_bidder_rejected` |
| Wrong SPL mint / fake token program / Token-2022 | Circle USDC mint pinned; classic Token program only | `exploit_wrong_spl_mint_rejected`, `exploit_fake_token_program_or_token2022_substitution_rejected`, `exploit_initialize_with_non_circle_mint_rejected` |
| Commitment replay across chain, program, auction, bidder | Domain-bound Poseidon inputs including chain 900 and bidder | `exploit_cross_chain_program_auction_bidder_replay_rejected`, `exploit_duplicate_commit_rejected`, `exploit_reveal_with_wrong_amount_or_salt_rejected_and_double_reveal_rejected` |
| Admin withdrawal | No withdraw/sweep instruction; unknown tags rejected | `exploit_admin_withdrawal_instruction_does_not_exist` |
| Pause blocking exits | Pause gates only new auction creation | `pause_blocks_only_new_auctions_never_withdraw_claim_or_refund` |
| Missing signer / stolen claim | Signer checks; claim destination must be owned by the claimant | `exploit_missing_signer_cannot_commit_reveal_or_claim_for_others`, `exploit_claim_requires_owner_signature_and_owner_destination` |
| Fee-on-transfer / balance spoofing | Vault balance delta must equal the requested amount | `exploit_fee_on_transfer_delta_mismatch_detected` |
| Rounding / dust / overflow | Checked arithmetic; pro-rata floor; zero and dust bids rejected | `pro_rata_rounding_never_oversells_supply`, `zero_overflow_and_dust_bid_edges`, `forward_launch_clears_and_pull_claims_conserve_funds` |
| Agent spend-cap bypass | Per-call cap, conservative 25-bucket rolling window, monotonic nonce, owner-only caps and rotation, PQ policy hook | `exploit_per_call_cap_overflow_rejected`, `daily_cap_is_rolling_24h_with_conservative_25h_window`, `exploit_replay_nonce_reuse_rejected`, `exploit_unauthorized_key_rotation_rejected`, `exploit_agent_cannot_raise_its_own_caps`, `post_quantum_policy_hook_enforced_when_required` |

Server: `POST /api/commit` for chain 900 rejects invalid Base58, wrong decoded length, the all-zero key, address-family confusion with Stellar/Base, and bids above max budget. Covered in `server/server.test.mjs`.
