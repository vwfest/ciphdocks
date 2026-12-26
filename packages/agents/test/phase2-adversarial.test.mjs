import test from "node:test";
import assert from "node:assert/strict";
import {
  LaunchPackRegistry,
  launchPackCommitment,
  PersonalScoutAgent,
} from "../src/index.ts";
import { X402Facilitator } from "../../x402-facilitator/src/index.ts";
import { ethers } from "ethers";

const T0 = 1_800_000_000;

function posted(reg, over = {}) {
  return reg.create({ chainId: 84532, kind: "audit", brief: "b", founder: "founder1", maxBudgetMicroUsdc: "150000000", commitWindowSeconds: 100, revealWindowSeconds: 100, ...over }, T0);
}
function commitBid(reg, a, agentId, bid, salt, at = T0 + 1, chainId = a.chainId) {
  const commitment = launchPackCommitment(a.chainId, a.auctionId, agentId, bid, salt);
  return reg.commit({ chainId, auctionId: a.auctionId, agentId, commitment }, at);
}
const S1 = "salt-aaaaaaaaaaaaaaaa";
const S2 = "salt-bbbbbbbbbbbbbbbb";
const S3 = "salt-cccccccccccccccc";

test("launch pack: lowest valid revealed bid wins, tie goes to earliest commit, refund is exact", () => {
  const reg = new LaunchPackRegistry();
  const a = posted(reg);
  commitBid(reg, a, "alpha", 140000000n, S1, T0 + 1);
  commitBid(reg, a, "bravo", 120000000n, S2, T0 + 2);
  commitBid(reg, a, "charlie", 120000000n, S3, T0 + 3);
  const tr = a.commitDeadline + 1;
  reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "charlie", bidMicroUsdc: "120000000", salt: S3 }, tr);
  reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "140000000", salt: S1 }, tr);
  reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "bravo", bidMicroUsdc: "120000000", salt: S2 }, tr);
  const s = reg.settle({ chainId: 84532, auctionId: a.auctionId }, a.revealDeadline);
  assert.equal(s.winnerAgentId, "bravo");
  assert.equal(s.paidToWinnerMicroUsdc, 120000000n);
  assert.equal(s.refunds[0].amountMicroUsdc, 30000000n);
  assert.equal(s.refunds[0].withdrawAlways, true);
  const c = reg.claimRefund(84532, a.auctionId, "founder1");
  assert.equal(c.amountMicroUsdc, 30000000n);
  assert.throws(() => reg.claimRefund(84532, a.auctionId, "founder1"), /already_claimed/);
  assert.throws(() => reg.claimRefund(84532, a.auctionId, "attacker"), /nothing_to_claim/);
});

test("adversarial: launch pack rejects bid > maxBudget, zero bid, negative bid", () => {
  const reg = new LaunchPackRegistry();
  const a = posted(reg);
  commitBid(reg, a, "over", 150000001n, S1);
  commitBid(reg, a, "zero", 0n, S2);
  const tr = a.commitDeadline + 1;
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "over", bidMicroUsdc: "150000001", salt: S1 }, tr), /bid_exceeds_max_budget/);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "zero", bidMicroUsdc: "0", salt: S2 }, tr), /invalid_bid/);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "zero", bidMicroUsdc: "-5", salt: S2 }, tr), /invalid_bid/);
  for (const bad of ["-1", "0", "1.5", "abc"]) {
    assert.throws(() => posted(reg, { maxBudgetMicroUsdc: bad }), /invalid_budget/, bad);
  }
});

test("adversarial: reveal hash mismatch, wrong salt, swapped agent rejected", () => {
  const reg = new LaunchPackRegistry();
  const a = posted(reg);
  commitBid(reg, a, "alpha", 100000000n, S1);
  commitBid(reg, a, "bravo", 90000000n, S2);
  const tr = a.commitDeadline + 1;
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "50000000", salt: S1 }, tr), /commitment_mismatch/);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S2 }, tr), /commitment_mismatch/);
  // bravo tries to reveal alpha's bid under bravo's identity
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "bravo", bidMicroUsdc: "100000000", salt: S1 }, tr), /commitment_mismatch/);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "ghost", bidMicroUsdc: "1", salt: S1 }, tr), /no_commitment/);
});

test("adversarial: wrong chain / cross-auction replay rejected", () => {
  const reg = new LaunchPackRegistry();
  const a = posted(reg);
  const b = posted(reg, { chainId: 900 });
  commitBid(reg, a, "alpha", 100000000n, S1);
  const tr = a.commitDeadline + 1;
  assert.throws(() => reg.reveal({ chainId: 900, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S1 }, tr), /chain_mismatch/);
  assert.throws(() => reg.commit({ chainId: 2001, auctionId: a.auctionId, agentId: "x", commitment: "0x" + "11".repeat(32) }, T0 + 1), /chain_mismatch/);
  assert.throws(() => reg.settle({ chainId: 900, auctionId: a.auctionId }, a.revealDeadline + 1), /chain_mismatch/);
  // commitment computed for auction a replayed into auction b on another chain
  const replay = launchPackCommitment(a.chainId, a.auctionId, "alpha", 100000000n, S1);
  reg.commit({ chainId: 900, auctionId: b.auctionId, agentId: "alpha", commitment: replay }, T0 + 1);
  assert.throws(() => reg.reveal({ chainId: 900, auctionId: b.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S1 }, b.commitDeadline + 1), /commitment_mismatch/);
  assert.throws(() => reg.create({ chainId: 1, kind: "audit", maxBudgetMicroUsdc: "5" }, T0), /unsupported_chain/);
});

test("adversarial: late commit, early/late reveal, early settle, double settle rejected", () => {
  const reg = new LaunchPackRegistry();
  const a = posted(reg);
  commitBid(reg, a, "alpha", 100000000n, S1);
  assert.throws(() => commitBid(reg, a, "late", 1n, S2, a.commitDeadline), /commit_window_closed/);
  assert.throws(() => commitBid(reg, a, "alpha", 1n, S2, T0 + 2), /duplicate_commit/);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S1 }, a.commitDeadline - 1), /reveal_window_not_open/);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S1 }, a.revealDeadline), /reveal_window_closed/);
  reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S1 }, a.commitDeadline);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S1 }, a.commitDeadline + 1), /already_revealed/);
  assert.throws(() => reg.settle({ chainId: 84532, auctionId: a.auctionId }, a.revealDeadline - 1), /reveal_window_open/);
  reg.settle({ chainId: 84532, auctionId: a.auctionId }, a.revealDeadline);
  assert.throws(() => reg.settle({ chainId: 84532, auctionId: a.auctionId }, a.revealDeadline + 1), /already_settled/);
  assert.throws(() => reg.reveal({ chainId: 84532, auctionId: a.auctionId, agentId: "alpha", bidMicroUsdc: "100000000", salt: S1 }, a.commitDeadline + 1), /already_settled/);
});

test("adversarial: admin-drain / winner override attempts rejected; no valid reveals refunds founder in full", () => {
  const reg = new LaunchPackRegistry();
  const a = posted(reg);
  commitBid(reg, a, "alpha", 100000000n, S1);
  for (const k of ["winnerAgentId", "admin", "override", "forceWinner", "recipient", "withdrawTo"]) {
    assert.throws(() => reg.settle({ chainId: 84532, auctionId: a.auctionId, [k]: "attacker" }, a.revealDeadline + 1), /admin_override_rejected/, k);
  }
  const s = reg.settle({ chainId: 84532, auctionId: a.auctionId }, a.revealDeadline + 1);
  assert.equal(s.winnerAgentId, null);
  assert.equal(s.refunds[0].party, "founder1");
  assert.equal(s.refunds[0].amountMicroUsdc, 150000000n);
  assert.equal(typeof reg.adminWithdraw, "undefined");
  assert.equal(typeof reg.withdraw, "undefined");
});

// ------------------------------------------------------------------ scouts
function scout(over = {}) {
  return new PersonalScoutAgent({
    agentName: "s", network: "eip155:84532", totalBudgetUsdc: 10_000_000n, perCallCapUsdc: 1_000_000n, dailyCapUsdc: 5_000_000n,
    evmWallet: new ethers.Wallet("0x" + "22".repeat(32)), ...over,
  });
}
function q(amount, network = "eip155:84532") {
  return { scheme: "exact", network, asset: network === "eip155:84532" ? "0x036CbD53842c5426634e7929541eC2318f3dCF7e" : "x", payTo: new ethers.Wallet("0x" + "44".repeat(32)).address, maxAmountRequired: amount, resource: "/api/scout/x" };
}

test("adversarial: scout budget outside $5-$20 ($4.99, $20.01) rejected; bad caps rejected", () => {
  assert.throws(() => scout({ totalBudgetUsdc: 4_990_000n }), /between 5 and 20/);
  assert.throws(() => scout({ totalBudgetUsdc: 20_010_000n }), /between 5 and 20/);
  assert.throws(() => scout({ totalBudgetUsdc: 10 }), /between 5 and 20/);
  assert.throws(() => scout({ perCallCapUsdc: -1n }), /positive/);
  assert.throws(() => scout({ dailyCapUsdc: 0n }), /positive/);
  assert.throws(() => scout({ dailyCapUsdc: 10_000_001n }), /Daily cap cannot exceed/);
  assert.throws(() => scout({ perCallCapUsdc: 6_000_000n }), /Invalid per-call/);
  scout({ totalBudgetUsdc: 5_000_000n, dailyCapUsdc: 5_000_000n });
  scout({ totalBudgetUsdc: 20_000_000n });
});

test("adversarial: per-call cap bypass, negative/zero/non-canonical spend rejected", async () => {
  const s = scout();
  const f = new X402Facilitator();
  await assert.rejects(() => s.payAndFetch(q("1000001"), f, () => 1, T0), /Per-call cap exceeded/);
  for (const bad of ["-1", "0", "-1000000", "1.5", "1e6", "0500000", ""]) {
    await assert.rejects(() => s.payAndFetch(q(bad), f, () => 1, T0), /Invalid x402 cost/, bad);
  }
  assert.equal(s.spentTotal(), 0n);
  assert.equal(s.reservedTotal(), 0n);
});

test("adversarial: daily cap exhaustion and total budget exhaustion rejected", async () => {
  const s = scout({ dailyCapUsdc: 2_000_000n });
  const f = new X402Facilitator();
  await s.payAndFetch(q("1000000"), f, () => 1, T0);
  await s.payAndFetch(q("1000000"), f, () => 1, T0 + 1);
  await assert.rejects(() => s.payAndFetch(q("1"), f, () => 1, T0 + 2), /Daily 24h cap exceeded/);
  await s.payAndFetch(q("1000000"), f, () => 1, T0 + 26 * 3600);
  assert.equal(s.spentTotal(), 3_000_000n);

  const t = scout({ totalBudgetUsdc: 5_000_000n, dailyCapUsdc: 5_000_000n, perCallCapUsdc: 5_000_000n });
  for (let i = 0; i < 5; i++) await t.payAndFetch(q("1000000"), f, () => 1, T0 + i * 26 * 3600);
  await assert.rejects(() => t.payAndFetch(q("1"), f, () => 1, T0 + 5 * 26 * 3600), /Total scout budget exceeded|Daily 24h cap exceeded/);
  assert.equal(t.spentTotal(), 5_000_000n);
});

test("adversarial: concurrent race cannot bypass daily cap or per-call cap", async () => {
  const s = scout({ dailyCapUsdc: 3_000_000n });
  const f = new X402Facilitator();
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => s.payAndFetch(q("1000000"), f, () => 1, T0)));
  const ok = results.filter((r) => r.status === "fulfilled").length;
  assert.equal(ok, 3);
  assert.equal(s.spentTotal(), 3_000_000n);
  assert.equal(s.reservedTotal(), 0n);

  const t = scout({ totalBudgetUsdc: 5_000_000n, dailyCapUsdc: 5_000_000n, perCallCapUsdc: 2_000_000n });
  const res2 = await Promise.allSettled(Array.from({ length: 8 }, () => t.payAndFetch(q("2000000"), f, () => 1, T0)));
  assert.equal(res2.filter((r) => r.status === "fulfilled").length, 2);
  assert.equal(t.spentTotal(), 4_000_000n);
});

test("adversarial: failed settlement rolls back reservation", async () => {
  const s = scout();
  const f = new X402Facilitator();
  await assert.rejects(() => s.payAndFetch({ ...q("1000000"), payTo: "not-an-address" }, f, () => 1, T0));
  assert.equal(s.reservedTotal(), 0n);
  // Valid signature path but facilitator rejects (recipient differs from requirements is fine here; force rejection via expired time)
  const rejecting = { settle: () => ({ settled: false, reason: "nonce_replayed" }) };
  await assert.rejects(() => s.payAndFetch(q("1000000"), rejecting, () => 1, T0), /settlement rejected/);
  assert.equal(s.reservedTotal(), 0n);
  assert.equal(s.spentTotal(), 0n);
  await assert.rejects(() => s.payAndFetch(q("1000000", "stellar:testnet"), f, () => 1, T0), /Network mismatch/);
  const r = await s.payAndFetch(q("1000000"), f, () => 1, T0);
  assert.equal(r.paidUsdc, 1_000_000n);
});
