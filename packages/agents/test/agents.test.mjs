import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { ethers } from "ethers";
import {
  clearAndDispatchReverseAuction,
  PersonalScoutAgent,
  MIN_SCOUT_BUDGET_USDC,
  MAX_SCOUT_BUDGET_USDC,
} from "../src/index.ts";
import { NETWORKS, X402Facilitator } from "../../x402-facilitator/src/index.ts";

const NOW = 1_800_000_000;

test("Launch Pack reverse auction selects lowest valid bid and runs Auditor, Tokenomics/LP, and Launch Kit", () => {
  const escrowSource = readFileSync(
    new URL("../../contracts-evm/contracts/CiphDocksAuctionEscrow.sol", import.meta.url),
    "utf8"
  );
  const taskInput = {
    projectName: "OrbitDex",
    tokenSymbol: "ORBIT",
    chain: "base",
    saleSupply: 1_000_000n,
    targetRaiseUsdc: 200_000_000_000n, // $200k USDC
    lpUsdcBps: 3000,                   // 30% to Uniswap V2 / Aerodrome LP
    lpTokenReserve: 300_000n,
    lpDisposition: "lock",
    contractSource: escrowSource,
  };

  // Auditor reverse auction ($50 max budget, lowest valid bid $32 wins; $20 invalid proof ignored)
  const auditRes = clearAndDispatchReverseAuction("auditor", 50_000_000n, [
    { agentId: "bad-proof-agent", role: "auditor", bidAmountUsdc: 20_000_000n, commitmentHash: "0x1", validProof: false },
    { agentId: "auditor-alpha", role: "auditor", bidAmountUsdc: 40_000_000n, commitmentHash: "0x2", validProof: true },
    { agentId: "ciphdocks-auditor-v1", role: "auditor", bidAmountUsdc: 32_000_000n, commitmentHash: "0x3", validProof: true },
  ], taskInput);
  assert.equal(auditRes.winnerAgentId, "ciphdocks-auditor-v1");
  assert.equal(auditRes.winningBidUsdc, 32_000_000n);
  assert.equal(auditRes.posterRefundUsdc, 18_000_000n);
  assert.equal(auditRes.deliverable.artifact.verdict, "PASS");

  // Tokenomics / LP planner
  const lpRes = clearAndDispatchReverseAuction("tokenomics-lp", 25_000_000n, [
    { agentId: "ciphdocks-tokenomics-lp-v1", role: "tokenomics-lp", bidAmountUsdc: 15_000_000n, commitmentHash: "0x4", validProof: true },
  ], taskInput);
  assert.equal(lpRes.deliverable.artifact.lpUsdcReserved, "60000000000");
  assert.equal(lpRes.deliverable.artifact.lpDisposition, "lock");

  // Launch kit generator
  const kitRes = clearAndDispatchReverseAuction("launch-kit", 20_000_000n, [
    { agentId: "ciphdocks-launch-kit-v1", role: "launch-kit", bidAmountUsdc: 10_000_000n, commitmentHash: "0x5", validProof: true },
  ], taskInput);
  assert.ok(kitRes.deliverable.summary.includes("OrbitDex"));
});

test("Personal Scout Agent enforces $5-$20 USDC budget bounds and pays Base x402 queries", async () => {
  const wallet = new ethers.Wallet("0x" + "55".repeat(32));
  const payTo = new ethers.Wallet("0x" + "66".repeat(32)).address;

  // Reject out-of-range budgets (< $5 or > $20)
  assert.throws(() => new PersonalScoutAgent({
    agentName: "too-small",
    network: "eip155:84532",
    totalBudgetUsdc: MIN_SCOUT_BUDGET_USDC - 1n,
    perCallCapUsdc: 1_000_000n,
    dailyCapUsdc: 4_000_000n,
    evmWallet: wallet,
  }));
  assert.throws(() => new PersonalScoutAgent({
    agentName: "too-big",
    network: "eip155:84532",
    totalBudgetUsdc: MAX_SCOUT_BUDGET_USDC + 1n,
    perCallCapUsdc: 2_000_000n,
    dailyCapUsdc: 10_000_000n,
    evmWallet: wallet,
  }));

  const scout = new PersonalScoutAgent({
    agentName: "base-scout",
    network: "eip155:84532",
    totalBudgetUsdc: 10_000_000n, // $10 USDC
    perCallCapUsdc: 2_000_000n,   // $2 per call
    dailyCapUsdc: 5_000_000n,     // $5 per 24h
    evmWallet: wallet,
  });

  const fac = new X402Facilitator();
  const req = {
    scheme: "exact",
    network: "eip155:84532",
    asset: NETWORKS["eip155:84532"].usdcAsset,
    payTo,
    maxAmountRequired: "2000000", // $2 USDC
    resource: "/api/scout/base-launch-risk",
  };

  const r1 = await scout.payAndFetch(req, fac, () => ({ riskScore: 12, lpLocked: true }), NOW);
  assert.equal(r1.paidUsdc, 2_000_000n);
  assert.equal(r1.remainingBudgetUsdc, 8_000_000n);

  const r2 = await scout.payAndFetch(req, fac, () => ({ riskScore: 18, lpLocked: true }), NOW + 10);
  assert.equal(r2.remainingBudgetUsdc, 6_000_000n);

  // 3rd call of $2 would push 24h spend to $6 > $5 daily cap -> rejected before signing
  await assert.rejects(() => scout.payAndFetch(req, fac, () => ({}), NOW + 20), /Daily 24h cap exceeded/);

  // Per-call cap exceeded ($2.50 > $2.00) -> rejected
  await assert.rejects(
    () => scout.payAndFetch({ ...req, maxAmountRequired: "2500000" }, fac, () => ({}), NOW + 20),
    /Per-call cap exceeded/
  );

  // After 25h window rolls off, scout can spend again up to remaining $6 total budget
  const r3 = await scout.payAndFetch(req, fac, () => ({ riskScore: 9 }), NOW + 25 * 3600 + 1);
  assert.equal(r3.remainingBudgetUsdc, 4_000_000n);
});

test("Personal Scout Agent pays Stellar x402 queries with Ed25519 signature", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const scout = new PersonalScoutAgent({
    agentName: "stellar-scout",
    network: "stellar:testnet",
    totalBudgetUsdc: 5_000_000n, // $5 USDC
    perCallCapUsdc: 1_000_000n,
    dailyCapUsdc: 5_000_000n,
    stellarSigner: {
      account: "GSCOUT_TEST_STELLAR",
      privateKey,
      publicKeyDerHex: publicKey.export({ format: "der", type: "spki" }).toString("hex"),
    },
  });
  const fac = new X402Facilitator();
  const req = {
    scheme: "exact",
    network: "stellar:testnet",
    asset: NETWORKS["stellar:testnet"].usdcAsset,
    payTo: "GPROVIDER_TEST_STELLAR",
    maxAmountRequired: "1000000",
    resource: "/api/scout/sdex-depth",
  };
  const r = await scout.payAndFetch(req, fac, () => ({ bestAsk: "1.02", depthUsdc: "45000" }), NOW);
  assert.equal(r.paidUsdc, 1_000_000n);
  assert.equal(r.remainingBudgetUsdc, 4_000_000n);
  assert.ok(r.txRef.startsWith("0x"));
});
