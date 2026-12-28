# CiphDocks

**CiphDocks** ([https://ciphdocks.com](https://ciphdocks.com)) is open-source (**Apache-2.0**) Solana-native fair-launch infrastructure built to empower Solana builders.

CiphDocks is a native Rust Solana program for sealed-bid, uniform-price token launches. Bids stay hidden as commitments until the reveal window, every filled bidder is settled at one uniform clearing price, and the launch rules below are checked by the program itself instead of by off-chain promises.

- **Live app:** [https://ciphdocks.com](https://ciphdocks.com) (Solana Devnet)
- **Live program:** [`8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm`](https://explorer.solana.com/address/8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm?cluster=devnet) on Solana Devnet
- **License:** Apache-2.0

---

## On-Chain Fair-Launch Invariants

These rules are enforced by `packages/contracts-solana`:

- **Fair sealed-bid auctions with `>= 20%` Day-1 circulating supply.** A forward launch must put at least 20% of the launch mint's real on-chain supply up for the public auction (`sale_supply / mint_supply >= 2,000 bps`, `FAIR_LAUNCH_MIN_AUCTION_BPS`). Bids are commit-reveal sealed bids, and clearing is a uniform-price pro-rata batch: each revealed bid receives `floor(sale_supply * bid / total_demand)` and pays at the same clearing price (ceiling-rounded). The launch mint must be a classic SPL Token mint with revoked mint authority and revoked freeze authority.
- **`0%` TGE team unlock with a hard 365-day cliff in a keyless on-chain vault (PDA).** Team tokens are held by a token account whose authority is the program-derived `TreasuryVault` PDA, so no private key controls the vault. The cliff must be at least 365 days after creation (`MIN_TREASURY_CLIFF_SECS = 31,536,000`). Before the cliff, withdrawals by the creator and spends by the authorized agent are rejected with `CliffNotReached`. The atomic launch instructions also require the whole mint supply to be placed in program vaults (`sale_supply + locked_amount [+ lp_reserve_amount] == mint_supply`), so the creator holds 0 unlocked tokens on Day 1.
- **Native on-chain Solana execution with zero off-chain crutches, plus single-transaction Raydium CPMM CPI liquidity seeding.** Auction creation, bidding, clearing, settlement, claims, and vault locks all execute inside the Solana program. After a launch graduates, anyone can call `SeedRaydiumCpmmLp` (tag 23): one transaction that moves the reserved launch tokens and the earmarked share of raised USDC into a Raydium CPMM pool through a CPI pinned to the Raydium CPMM Devnet program, and sends the LP tokens to the associated token account of the keyless `lp_authority` PDA. No instruction in the program withdraws those LP tokens.
- **Zero custom post-quantum crypto.** CiphDocks uses standard Solana accounts and authorities and adds no custom post-quantum signature scheme, so it is designed to follow Solana's native post-quantum upgrade path.

The default allocation used by the Builder Starter Kit is **60% public auction / 20% Raydium CPMM liquidity reserve / 20% team vault**. The program enforces the `>= 20%` auction floor, the full-supply lock, and the 365-day cliff; 60/20/20 is the documented default split, not a fixed on-chain ratio.

> Devnet caveat: the deployed program is still upgradeable. Its upgrade authority is recorded in [`deployments/solana-devnet.json`](./deployments/solana-devnet.json). The vault rules above hold at the instruction level of the deployed program; making the program immutable is part of mainnet hardening.

---

## Live Solana Devnet Deployment

Recorded in [`deployments/solana-devnet.json`](./deployments/solana-devnet.json) and re-verified against live Devnet RPC.

| Item | Value |
| --- | --- |
| Network | `solana:devnet` |
| Program ID | [`8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm`](https://explorer.solana.com/address/8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm?cluster=devnet) (executable, `BPFLoaderUpgradeab1e11111111111111111111111`) |
| Deploy transaction | [`3obdrrTq71dEc4R6rLGubpZvi88axs6GqAPbN9TKma5hmFwWYPh9Xjw6exNSiz5gLg31ZjRc9gYTayExCtAtjcwy`](https://explorer.solana.com/tx/3obdrrTq71dEc4R6rLGubpZvi88axs6GqAPbN9TKma5hmFwWYPh9Xjw6exNSiz5gLg31ZjRc9gYTayExCtAtjcwy?cluster=devnet) |
| Config PDA | [`3kFt3EvKk3Pnnh4GtbJ5q9HYEFtGDwyp9pVvh49BTFHE`](https://explorer.solana.com/address/3kFt3EvKk3Pnnh4GtbJ5q9HYEFtGDwyp9pVvh49BTFHE?cluster=devnet) (`chain_id = 900`, `next_auction_id = 7`, `paused_new = false`) |
| Circle Devnet USDC mint | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (6 decimals, classic SPL Token) |
| Raydium CPMM Devnet program | `CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW` |
| Program source | `packages/contracts-solana` (Apache-2.0) |

### Live Devnet Auctions #3 & #4

| | Auction #3 | Auction #4 |
| --- | --- | --- |
| Status | Cleared | Cleared |
| Auction PDA | [`EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s`](https://explorer.solana.com/address/EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s?cluster=devnet) | [`9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW`](https://explorer.solana.com/address/9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW?cluster=devnet) |
| Launch mint | `4VFnxjVZvoyczXABXTWw3TXEXsqRDWiutudZimAQW9hV` | `DHvDt7iQkMBKrqtgnWnMoEEaiTZ6K1X3jFyyj1XCiEvx` |
| Keyless `TreasuryVault` PDA | `9qtdXU8YLmEiLoUyte7LeWKLUBFttCBk2QemawcdEnY9` | `DozU61aKU2xSHgxXF1bg75pjrtNzU8VmJY76Wr2G2GJk` |
| SPL token vault PDA | `BkxNLf75wRqqc9wwrHqhbW2guad7QA1pVCqocexxCNeg` | `6i64HUzNhBXRY4sEawHJGSedyhPHRYFP95VaDmzQ43ri` |
| Locked / spent | `500,000` tokens locked, `0` spent | `500,000` tokens locked, `0` spent |
| Cliff | 365 days; unlock `2027-12-26 17:52:56 UTC` | 365 days; unlock `2027-12-26 18:57:52 UTC` |
| Clear transaction | — | [`2MGXb9mrwJ9KCqbV2PQsZ7tBb9FfjT7P1dgi72FcDJzF6j3E8sGfN2tNHP6zfPQHeZgFrZ7mvJZWR1nQuww1qSpV`](https://explorer.solana.com/tx/2MGXb9mrwJ9KCqbV2PQsZ7tBb9FfjT7P1dgi72FcDJzF6j3E8sGfN2tNHP6zfPQHeZgFrZ7mvJZWR1nQuww1qSpV?cluster=devnet) |

Both auctions use the 2,235-byte V1 auction layout. Their public auction allocation is `300,000` of the `1,000,000` token mint supply (30%, above the 20% floor), and each team vault holds `500,000` tokens. They were created before the atomic full-supply launch instructions, so they demonstrate the sealed-bid auction and the keyless 365-day vault; they do not have Raydium LP reserve accounts. Live Devnet transactions that attempted early withdrawals from Auction #4's vault, by both the creator and the authorized agent, were rejected with `CliffNotReached` (see the Security tab on ciphdocks.com). Auction #4 was later cleared on Devnet; the clear transaction above finalized with `err = null`.

### Live Devnet Launch #6: V3 Atomic Fair Launch + Raydium CPMM Auto-LP

Launch #6 is the first live Devnet proof of the V3 atomic 60/20/20 fair launch followed by a single-transaction `SeedRaydiumCpmmLp` (tag 23) pool seed. All listed transactions finalized on 2026-12-27 with `err = null`.

| Item | Value |
| --- | --- |
| Status | Cleared; LP reserve `seeded = true` |
| Layout | V3 (`2,245` bytes), `lpQuoteBps = 5000` |
| Launch PDA | [`3xeMGcaCsR9L9CS7UppWLnaNYb46XZwdNe6YkpUcu2gb`](https://explorer.solana.com/address/3xeMGcaCsR9L9CS7UppWLnaNYb46XZwdNe6YkpUcu2gb?cluster=devnet) |
| Launch mint | [`2cw3em6e26M8QN294Hrh9CVBT2vWJMggwpAoyQKJMaH7`](https://explorer.solana.com/address/2cw3em6e26M8QN294Hrh9CVBT2vWJMggwpAoyQKJMaH7?cluster=devnet) (classic SPL, 6 decimals, `1,000,000` supply, mint and freeze authority revoked) |
| Raised / sold | `1` USDC raised, `600,000` tokens sold |
| Treasury PDA | [`5haoF2UFAtt2m2dQ9bDQtZFGDXXUyP2SkY9kJ4JijXYd`](https://explorer.solana.com/address/5haoF2UFAtt2m2dQ9bDQtZFGDXXUyP2SkY9kJ4JijXYd?cluster=devnet) (`200,000` tokens, 365-day cliff; vault [`HBMr7en4cGzawDWyr4Y8DFQJkTcSKZpmcVKiSL8wyX7L`](https://explorer.solana.com/address/HBMr7en4cGzawDWyr4Y8DFQJkTcSKZpmcVKiSL8wyX7L?cluster=devnet)) |
| LP Reserve PDA | [`8ME4rmMpJaXKhJzxfSJAkxghy73hkrxn5NnUPjx7R6Pd`](https://explorer.solana.com/address/8ME4rmMpJaXKhJzxfSJAkxghy73hkrxn5NnUPjx7R6Pd?cluster=devnet) (`200,000` tokens + `0.5` USDC) |
| Raydium CPMM pool | [`H96QYif5mrWiPN7MPWRFUpHQFdVrmH8UNUs6qZuCvhWm`](https://explorer.solana.com/address/H96QYif5mrWiPN7MPWRFUpHQFdVrmH8UNUs6qZuCvhWm?cluster=devnet) (owned by `CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW`) |
| LP mint | `8gf2sWVUNPq4vL5U91ANrUte5Sez1z2quVR19sq9wUL8` |
| Pool launch-token vault | `5nyMwMrVUGED14LbiCqGhi1FYHSHC5K9ZvBRTHjs4FG6` (`200,000` tokens) |
| Pool USDC vault | `3p5Ez97oN9pzWcqs6zieS1Kh86YoHoMEXefTrScPWJua` (`0.5` USDC) |

| Step | Transaction |
| --- | --- |
| Create and lock SPL mint | [`A1HM5ZJaRhYpx1ypTKUxQdBZi4grpJcrwN7Luook9UqsvR7j9ZPCaNcw2gyP5ZDHBAtvm7MH1gj6xYGF55SCTGo`](https://explorer.solana.com/tx/A1HM5ZJaRhYpx1ypTKUxQdBZi4grpJcrwN7Luook9UqsvR7j9ZPCaNcw2gyP5ZDHBAtvm7MH1gj6xYGF55SCTGo?cluster=devnet) |
| `CreateFairLaunchAtomicWithLp` | [`VrwQQzn43CNR39caP6xF2P4MoyCJmdsppsz41zEeipeyVGuMAu28HhHrvAhwvyQCYkZq4Pheq9Zg2oG1D5Xx7KY`](https://explorer.solana.com/tx/VrwQQzn43CNR39caP6xF2P4MoyCJmdsppsz41zEeipeyVGuMAu28HhHrvAhwvyQCYkZq4Pheq9Zg2oG1D5Xx7KY?cluster=devnet) |
| `CommitBid` | [`NzThEMqcwTr1F54w5QtQKKkdj1hkmvrvwKP8yK922rhoUozq39ijvpAa1vptS1RY7Up3Rab7XT5ytAtqorBh4or`](https://explorer.solana.com/tx/NzThEMqcwTr1F54w5QtQKKkdj1hkmvrvwKP8yK922rhoUozq39ijvpAa1vptS1RY7Up3Rab7XT5ytAtqorBh4or?cluster=devnet) |
| `RevealBid` | [`2mrRTfyvEgigCPYX279eeeFW78JxcEGF89UR7ELG76bEUtd4mq6oB8RUhzKFuGm1ppWwJt3K8wbncQ3FmhCehsCK`](https://explorer.solana.com/tx/2mrRTfyvEgigCPYX279eeeFW78JxcEGF89UR7ELG76bEUtd4mq6oB8RUhzKFuGm1ppWwJt3K8wbncQ3FmhCehsCK?cluster=devnet) |
| `ClearAuction` | [`5GEWtED4nFmAcAEtNmCiPD8t4rr7gLkD88eWSckM7ZFZjcBs8WjwJVp46Gvj5VSGHThsiZPfcA6A5DpE71MhdVLj`](https://explorer.solana.com/tx/5GEWtED4nFmAcAEtNmCiPD8t4rr7gLkD88eWSckM7ZFZjcBs8WjwJVp46Gvj5VSGHThsiZPfcA6A5DpE71MhdVLj?cluster=devnet) |
| `SeedRaydiumCpmmLp` | [`5257HuGaePJ4t6H3Bjn5jabfNHWF8gQe4MdHw5e5TMv4yAtrFYasKuopeZycypKVS6xNBb6JzTFGRfwHnaz3S6T5`](https://explorer.solana.com/tx/5257HuGaePJ4t6H3Bjn5jabfNHWF8gQe4MdHw5e5TMv4yAtrFYasKuopeZycypKVS6xNBb6JzTFGRfwHnaz3S6T5?cluster=devnet) |

---

## Build on CiphDocks

### Composable Rust CPI crate (`packages/ciphdocks-cpi`)

Apache-2.0 `solana-program` (`=2.2.1`) CPI client for other Solana programs:

- 14 CiphDocks PDA helpers (`config`, `auction`, `vault`, `launch_vault`, `bid`, `credit`, `agent`, `agent_vault`, `treasury`, `treasury_vault`, `lp_reserve`, `lp_authority`, `lp_token_vault`, `lp_quote_vault`), plus canonical Raydium CPMM pool address helpers
- 25 wire-exact instruction builders, one for each live instruction tag (`0..=24`)
- 11 typed `invoke` / `invoke_signed` CPI wrappers
- Account decoders for the V1 (2,235-byte), V2 (2,243-byte), and V3 (2,245-byte) auction layouts
- Pre-flight fair-launch validators for the allocation, full-supply lock, and cliff rules
- 7/7 tests passing (6 byte-parity tests against `packages/contracts-solana` and 1 downstream compile test)

See [`packages/ciphdocks-cpi/README.md`](./packages/ciphdocks-cpi/README.md).

### 5-minute Builder Starter Kit (`examples/builder-starter-kit/`)

Zero-dependency TypeScript quickstart (Node `>= 22.6`). It makes read-only Devnet calls to verify the program, the Config PDA, and Auctions #3 & #4 with their vaults, then compiles two unsigned 60/20/20 transactions (`CreateForwardLaunch` tag 2 and `CreateFairLaunchAtomicWithLp` tag 22). It uses no private keys and broadcasts nothing.

```bash
pnpm install
pnpm --dir examples/builder-starter-kit run verify
```

See [`examples/builder-starter-kit/README.md`](./examples/builder-starter-kit/README.md).

---

## Web App & API

The web app at [https://ciphdocks.com](https://ciphdocks.com) is a mobile-first React 19 UI with Phantom / Solflare wallet connect. Users sign every transaction in their own wallet. The site serves a strict Content-Security-Policy (`default-src 'self'`, scripts and styles only from the site itself).

| Endpoint | Description |
| --- | --- |
| `GET /` | Web app: overview, launches, How It Works, and Security & Audits tabs |
| `GET /api/health` | Service health; reports `mainnetSwapEnabled` |
| `GET /api/deployments` | Deployment metadata, including `deployments/solana-devnet.json` |
| `POST /api/commit` | Validates a client-computed domain-bound BN254 Poseidon sealed-bid `commitment` and `nullifier` (`chainId: 900` with a Base58 Solana pubkey) and returns public-signal metadata. Rejects plaintext `bidAmount` or `salt` (`plaintext_bid_not_allowed`) and does not submit a transaction |

**Swap is intentionally disabled (`OFF`) on ciphdocks.com through Colosseum judging.** While disabled, `/api/swap` routes return HTTP 503 `mainnet_swap_disabled`, and the live health endpoint reports `mainnetSwapEnabled: false`.

The site is deployed on Vercel. The earlier Render deployment (`ciphdocks.onrender.com`) is only an optional fallback.

---

## Repository Layout

```text
ciphdocks/
  packages/
    contracts-solana/     Native Rust Solana fair-launch program (auctions, keyless treasury vaults, Raydium CPMM Auto-LP)
    ciphdocks-cpi/        Composable Rust CPI crate for downstream Solana programs
    web/                  Mobile-first React 19 + Vite web app
    agents/               Launch Pack and Personal Scout agents, including Solana x402 payments
    x402-facilitator/     Self-hostable x402 v2 facilitator
    prover/               BN254 Poseidon sealed-bid commitment helpers
    circuits/             Circom bid-validity circuit used by the commitment tooling
    agent-accounts/       Planned spend-capped agent wallets (not implemented)
  examples/
    builder-starter-kit/  Read-only Devnet verification + unsigned 60/20/20 transaction builder
  server/                 Node server for the web app and /api/* routes
  deployments/            Deployment records (solana-devnet.json)
  docs/                   Security notes and compute-unit benchmarks
  LICENSE                 Apache-2.0
```

---

## Build & Test

```bash
pnpm install
pnpm run build

# Solana program: 119 tests
cd packages/contracts-solana && cargo test --offline

# CPI crate: 7 tests
cd packages/ciphdocks-cpi && cargo test --offline

# Web, server, and agent suite: 271 tests
pnpm test
```

| Suite | Command | Passing |
| --- | --- | --- |
| Solana program | `cd packages/contracts-solana && cargo test --offline` | 119 (adversarial security 41, agent 14, auction 28, min-raise graduation 9, Raydium Auto-LP 12, treasury 13, vectors 2) |
| CPI crate | `cd packages/ciphdocks-cpi && cargo test --offline` | 7 |
| Web, server & agents | `pnpm test` | 271 (agents 14, x402 facilitator 18, prover 15, EVM test harness 21, web & server 203) |
| **Total** | | **397** |

---

## Sealed-Bid Commitments

Commitments are computed client-side in the browser (`packages/web/src/zk/commitment.ts`) as `Poseidon(900, program_binding, auction_id, bidder_binding, bid_amount, salt)`, where `program_binding = SHA-256("ciphdocks-solana-program-v1" || program_id)[..31]` and `bidder_binding = SHA-256("ciphdocks-solana-bidder-v1" || bidder)[..31]`. `POST /api/commit` never accepts plaintext `bidAmount` or `salt` (returning `plaintext_bid_not_allowed` if present); it only validates the public fields (`chainId`, `auctionId`, `bidder`, `maxBudget`, `commitment`, `nullifier`) and returns commitment metadata without submitting a transaction. The program verifies reveals against the stored commitment on-chain. The proving keys checked into `packages/circuits` come from a single-party development setup and are not a production multi-party ceremony.

---

## License

Apache-2.0 — see [`LICENSE`](./LICENSE).

---

## Legacy Prototype Archives

`packages/contracts-evm` and `packages/contracts-stellar` are archived pre-Solana prototypes kept for history only.
They are **not** part of the live Solana product or the Colosseum Eternal submission.
