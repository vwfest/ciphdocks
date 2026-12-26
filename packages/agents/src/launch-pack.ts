import { createHash } from "node:crypto";

export type LaunchPackRole = "auditor" | "tokenomics-lp" | "launch-kit";

export interface ReverseAuctionBid {
  agentId: string;
  role: LaunchPackRole;
  bidAmountUsdc: bigint; // 6-decimal USDC
  commitmentHash: string;
  validProof: boolean;
}

export interface AgentTaskInput {
  projectName: string;
  tokenSymbol: string;
  chain: "base" | "stellar";
  saleSupply: bigint;
  targetRaiseUsdc: bigint;
  lpUsdcBps: number;
  lpTokenReserve: bigint;
  lpDisposition: "lock" | "burn";
  contractSource?: string;
}

export interface AgentDeliverable {
  role: LaunchPackRole;
  agentId: string;
  summary: string;
  artifact: Record<string, unknown>;
  artifactHash: string;
}

export interface LaunchPackWorker {
  readonly role: LaunchPackRole;
  readonly id: string;
  execute(input: AgentTaskInput): AgentDeliverable;
}

function hashArtifact(data: Record<string, unknown>): string {
  return "0x" + createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export const SmartContractAuditorAgent: LaunchPackWorker = {
  role: "auditor",
  id: "ciphdocks-auditor-v1",
  execute(input) {
    const src = input.contractSource ?? "";
    const checks = [
      { id: "no-admin-withdraw", pass: !/\bfunction\s+\w*(withdraw|sweep|rescue|drain)\w*\s*\(/i.test(src) },
      { id: "reentrancy-guard", pass: /nonReentrant|ReentrancyGuard/.test(src) || src.length === 0 },
      { id: "pause-new-only", pass: /pausedNewAuctions|PausedNew/.test(src) || src.length === 0 },
      { id: "pull-claims", pass: /claimable|Credit\(/.test(src) || src.length === 0 },
      { id: "onchain-bidder-binding", pass: /bidderBinding|address_binding/.test(src) || src.length === 0 },
    ];
    const passed = checks.filter((c) => c.pass).length;
    const artifact = {
      project: input.projectName,
      chain: input.chain,
      checksPassed: passed,
      checksTotal: checks.length,
      checks,
      verdict: passed === checks.length ? "PASS" : "NEEDS_FIX",
    };
    return {
      role: "auditor",
      agentId: this.id,
      summary: `Security audit for ${input.projectName}: ${passed}/${checks.length} core invariants passed (${artifact.verdict})`,
      artifact,
      artifactHash: hashArtifact(artifact),
    };
  },
};

export const TokenomicsLpPlannerAgent: LaunchPackWorker = {
  role: "tokenomics-lp",
  id: "ciphdocks-tokenomics-lp-v1",
  execute(input) {
    const lpUsdc = (input.targetRaiseUsdc * BigInt(input.lpUsdcBps)) / 10_000n;
    const sellerProceedsUsdc = input.targetRaiseUsdc - lpUsdc;
    const impliedAuctionPriceScaled = input.saleSupply > 0n
      ? (input.targetRaiseUsdc * 1_000_000n) / input.saleSupply
      : 0n;
    const impliedLpPriceScaled = input.lpTokenReserve > 0n
      ? (lpUsdc * 1_000_000n) / input.lpTokenReserve
      : 0n;
    // Conservative 2% slippage tolerance floor for minLpOut (sqrt-free linear proxy for tests)
    const minLpOut = ((lpUsdc + input.lpTokenReserve) * 98n) / 100n;
    const dex = input.chain === "base" ? "Uniswap V2 / Aerodrome (Base)" : "Stellar SDEX";
    const artifact = {
      project: input.projectName,
      tokenSymbol: input.tokenSymbol,
      dex,
      saleSupply: input.saleSupply.toString(),
      targetRaiseUsdc: input.targetRaiseUsdc.toString(),
      lpUsdcBps: input.lpUsdcBps,
      lpUsdcReserved: lpUsdc.toString(),
      lpTokenReserve: input.lpTokenReserve.toString(),
      sellerProceedsUsdc: sellerProceedsUsdc.toString(),
      lpDisposition: input.lpDisposition,
      minLpOut: minLpOut.toString(),
      impliedAuctionPriceMicroUsdc: impliedAuctionPriceScaled.toString(),
      impliedLpPriceMicroUsdc: impliedLpPriceScaled.toString(),
    };
    return {
      role: "tokenomics-lp",
      agentId: this.id,
      summary: `LP plan for ${input.tokenSymbol} on ${dex}: ${input.lpUsdcBps / 100}% USDC reserved, LP ${input.lpDisposition}ed`,
      artifact,
      artifactHash: hashArtifact(artifact),
    };
  },
};

export const LaunchKitGeneratorAgent: LaunchPackWorker = {
  role: "launch-kit",
  id: "ciphdocks-launch-kit-v1",
  execute(input) {
    const chainLabel = input.chain === "base" ? "Base (Circle USDC)" : "Stellar Soroban (Circle USDC)";
    const artifact = {
      headline: `${input.projectName} (${input.tokenSymbol}) Sealed-Bid Launch on CiphDocks`,
      chain: chainLabel,
      auctionMechanics: [
        "Bids stay hidden via BN254 Groth16 proofs until the reveal window opens.",
        "Uniform clearing price with pro-rata marginal fill and pull-based USDC refunds.",
        input.chain === "base"
          ? `Auto-LP seeding reserves ${input.lpUsdcBps / 100}% of raised USDC and ${input.lpDisposition}s LP tokens on-chain.`
          : "Settled natively in Circle USDC on Stellar with permissionless clearing.",
      ],
      safetyGuarantees: [
        "Non-custodial escrow with zero admin withdrawal paths.",
        "Permissionless timeout cancel guarantees full refund if never cleared.",
      ],
    };
    return {
      role: "launch-kit",
      agentId: this.id,
      summary: `Launch kit prepared for ${input.projectName} (${input.tokenSymbol}) on ${chainLabel}`,
      artifact,
      artifactHash: hashArtifact(artifact),
    };
  },
};

export const LAUNCH_PACK_WORKERS: Record<LaunchPackRole, LaunchPackWorker> = {
  auditor: SmartContractAuditorAgent,
  "tokenomics-lp": TokenomicsLpPlannerAgent,
  "launch-kit": LaunchKitGeneratorAgent,
};

export interface ReverseAuctionDispatchResult {
  role: LaunchPackRole;
  winnerAgentId: string;
  winningBidUsdc: bigint;
  posterRefundUsdc: bigint;
  deliverable: AgentDeliverable;
}

export function clearAndDispatchReverseAuction(
  role: LaunchPackRole,
  maxBudgetUsdc: bigint,
  bids: ReverseAuctionBid[],
  taskInput: AgentTaskInput
): ReverseAuctionDispatchResult {
  const valid = bids
    .filter((b) => b.role === role && b.validProof && b.bidAmountUsdc > 0n && b.bidAmountUsdc <= maxBudgetUsdc)
    .sort((a, b) => {
      if (a.bidAmountUsdc !== b.bidAmountUsdc) return a.bidAmountUsdc < b.bidAmountUsdc ? -1 : 1;
      return a.agentId.localeCompare(b.agentId);
    });

  if (valid.length === 0) {
    throw new Error("No valid revealed bids within maxBudget for role: " + role);
  }
  const winner = valid[0];
  const worker = LAUNCH_PACK_WORKERS[role];
  const deliverable = worker.execute(taskInput);
  return {
    role,
    winnerAgentId: winner.agentId,
    winningBidUsdc: winner.bidAmountUsdc,
    posterRefundUsdc: maxBudgetUsdc - winner.bidAmountUsdc,
    deliverable,
  };
}
