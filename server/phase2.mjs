// CiphDocks Phase 2 HTTP handlers: x402 challenges, Launch Pack reverse auctions,
// and spend-capped Personal Scout agents. All state is in-memory and bounded.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { ethers } from "ethers";
import {
  NETWORKS,
  ChallengeRegistry,
  ChallengeError,
  signBaseEip3009Payment,
  signStellarPayment,
  signSolanaPayment,
  parseMicroUsdc,
} from "../packages/x402-facilitator/src/index.ts";
import {
  LaunchPackRegistry,
  LaunchPackError,
  launchPackCommitment,
  newSalt,
  LAUNCH_PACK_KINDS,
} from "../packages/agents/src/index.ts";
import {
  PersonalScoutAgent,
  MIN_SCOUT_BUDGET_USDC,
  MAX_SCOUT_BUDGET_USDC,
} from "../packages/agents/src/index.ts";

export const PHASE2_NETWORKS = ["eip155:84532", "stellar:testnet", "solana:devnet"];

const DEMO_RECIPIENTS = {
  "eip155:84532": "0xC1d0c5FaC1117a70000000000000000000000000",
  "stellar:testnet": "GCIPHDOCKSX402DEMOPROVIDERSTELLARTESTNET",
  "solana:devnet": "CiphDocksX402DemoProviderSo1anaDevnet1111",
};

export class Phase2Error extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function rejectUnknownKeys(body, allowed) {
  for (const k of Object.keys(body)) {
    if (!allowed.includes(k)) throw new Phase2Error("unknown_field");
  }
}

// Ephemeral demo signers, generated per process and never persisted or returned.
function makeDemoSigners() {
  const evm = new ethers.Wallet(ethers.hexlify(randomBytes(32)));
  const st = generateKeyPairSync("ed25519");
  const so = generateKeyPairSync("ed25519");
  return {
    evm,
    stellar: { ...st, der: st.publicKey.export({ format: "der", type: "spki" }).toString("hex") },
    solana: { ...so, der: so.publicKey.export({ format: "der", type: "spki" }).toString("hex") },
  };
}

async function signDemoPayment(signers, network, auth) {
  if (network === "eip155:84532" || network === "eip155:8453") {
    return signBaseEip3009Payment(signers.evm, network, { ...auth, from: signers.evm.address });
  }
  if (network === "solana:devnet") {
    return signSolanaPayment(signers.solana.privateKey, {
      ...auth,
      from: "CiphDocksDemoScoutSo1ana",
      publicKeyDerHex: signers.solana.der,
    });
  }
  return signStellarPayment(signers.stellar.privateKey, network, {
    ...auth,
    from: "GCIPHDOCKSDEMOSCOUTSTELLAR",
    publicKeyDerHex: signers.stellar.der,
  });
}

const MAX_SCOUTS = 500;

export function createPhase2({ facilitator }) {
  const challenges = new ChallengeRegistry();
  const launchPacks = new LaunchPackRegistry();
  const scouts = new Map();
  const demoSigners = makeDemoSigners();
  const scoutSigners = new Map();

  function x402Health() {
    return {
      ok: true,
      service: "ciphdocks-x402-facilitator",
      phase: 2,
      selfHostable: true,
      x402Version: 2,
      scheme: "exact",
      settlement: "local-verification",
      custody: "none",
      adminWithdrawal: false,
      binding: "sha256-domain-separated + hmac-sha256",
      antiReplay: "single-use nonce registry (bounded TTL + capacity) and single-use challenges",
      networks: PHASE2_NETWORKS.map((n) => {
        const c = NETWORKS[n];
        return {
          network: n,
          chainId: c.chainId,
          asset: c.usdcAsset,
          decimals: c.decimals,
          ...(c.programId ? { programId: c.programId } : {}),
          status: "ready",
        };
      }),
      openChallenges: challenges.size(),
    };
  }

  function issueChallenge(body) {
    if (body == null) body = {};
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["network", "recipient", "maxAmountMicroUsdc", "resource", "ttlSeconds"]);
    const network = body.network ?? "eip155:84532";
    if (!PHASE2_NETWORKS.includes(network)) throw new Phase2Error("unsupported_network");
    const recipient = body.recipient ?? DEMO_RECIPIENTS[network];
    const amount = body.maxAmountMicroUsdc ?? "100000";
    try {
      return challenges.issue({
        network,
        recipient,
        maxAmountMicroUsdc: amount,
        resource: body.resource,
        ttlSeconds: body.ttlSeconds,
      }, nowSec());
    } catch (e) {
      if (e instanceof ChallengeError) throw new Phase2Error(e.code, e.status);
      throw e;
    }
  }

  function challengeRequirements(ch) {
    return {
      scheme: "exact",
      network: ch.network,
      asset: ch.asset,
      payTo: ch.recipient,
      maxAmountRequired: ch.maxAmountMicroUsdc,
      resource: ch.resource,
    };
  }

  function bindingOf(ch) {
    return {
      challengeId: ch.challengeId,
      network: ch.network,
      asset: ch.asset,
      recipient: ch.recipient,
      amountMicroUsdc: ch.maxAmountMicroUsdc,
      nonce: ch.nonce,
      expiresAt: ch.expiresAt,
    };
  }

  /** Verify or settle a payment against a server-issued challenge. */
  function challengeVerifyOrSettle(body, settle) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["challenge", "challengeId", "payment", "paymentPayload"]);
    let payment = body.payment ?? body.paymentPayload;
    if (!isPlainObject(payment)) throw new Phase2Error("missing_payment");
    let presented = body.challenge;
    if (presented === undefined && typeof body.challengeId === "string") {
      presented = challenges.lookup(body.challengeId);
      if (!presented) return { ok: false, reason: "unknown_challenge" };
    }
    if (presented === undefined && typeof payment.challengeId === "string") {
      presented = challenges.lookup(payment.challengeId);
      if (!presented) return { ok: false, reason: "unknown_challenge" };
    }
    const now = nowSec();
    const chk = challenges.check(presented, now);
    if (!chk.ok) return { ok: false, reason: chk.reason };
    const ch = chk.challenge;
    const req = challengeRequirements(ch);
    const binding = bindingOf(ch);
    if (!settle) {
      const v = facilitator.verify(payment, req, now, binding);
      return { ok: v.valid, ...v };
    }
    // Settle first (adds the nonce), then consume the challenge. Both steps are
    // synchronous, so no concurrent request can interleave between them.
    const s = facilitator.settle(payment, req, now, binding);
    if (s.settled) challenges.consume(ch.challengeId);
    return { ok: s.settled, ...s };
  }

  /** One-tap demo: issue a 402 challenge, sign a demo payment bound to it, verify, settle, replay. */
  async function demoChallengeFlow(body) {
    if (body != null && !isPlainObject(body)) throw new Phase2Error("invalid_body");
    const network = (body && body.network) ?? "eip155:84532";
    if (!PHASE2_NETWORKS.includes(network)) throw new Phase2Error("unsupported_network");
    const amount = (body && body.maxAmountMicroUsdc) ?? "100000";
    const ch = issueChallenge({ network, maxAmountMicroUsdc: amount, resource: "/api/scout/research" });
    const now = nowSec();
    const payment = await signDemoPayment(demoSigners, network, {
      to: ch.recipient,
      value: ch.maxAmountMicroUsdc,
      validAfter: now - 5,
      validBefore: ch.expiresAt,
      nonce: ch.nonce,
    });
    payment.challengeId = ch.challengeId;
    const verified = challengeVerifyOrSettle({ challenge: ch, payment }, false);
    const settled = challengeVerifyOrSettle({ challenge: ch, payment }, true);
    const replay = challengeVerifyOrSettle({ challenge: ch, payment }, true);
    const tampered = { ...ch, recipient: ch.recipient + "x" };
    const tamperCheck = challenges.check(tampered, nowSec());
    return {
      httpStatus: 402,
      challenge: ch,
      payment: { network: payment.network, asset: payment.asset, challengeId: payment.challengeId, payer: payment.payload.authorization.from },
      verify: verified,
      settle: settled,
      replayRejected: { rejected: !replay.ok, reason: replay.reason },
      tamperedChallengeRejected: { rejected: !tamperCheck.ok, reason: tamperCheck.reason },
    };
  }

  // ---------------------------------------------------------------- launch packs
  function lpWrap(fn) {
    try {
      return fn();
    } catch (e) {
      if (e instanceof LaunchPackError) throw new Phase2Error(e.code, e.status);
      throw e;
    }
  }

  function launchPackList() {
    return {
      phase: 2,
      engine: "sealed-bid reverse auction (lowest valid revealed bid wins)",
      tieBreak: "earliest commit, then commitment hash",
      adminOverride: false,
      refunds: "pull-based, withdraw-always",
      packs: Object.entries(LAUNCH_PACK_KINDS).map(([kind, name]) => ({ kind, name })),
      presets: [
        { label: "Audit Pack · $150 USDC", kind: "audit", maxBudgetMicroUsdc: "150000000" },
        { label: "LP Seed Pack · $250 USDC", kind: "liquidity-mm", maxBudgetMicroUsdc: "250000000" },
        { label: "Full Launch Pack · $500 USDC", kind: "full-launch", maxBudgetMicroUsdc: "500000000" },
      ],
      chains: [84532, 2001, 900],
      auctions: launchPacks.list(),
    };
  }

  function launchPackCreate(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["chainId", "kind", "brief", "founder", "maxBudgetMicroUsdc", "commitWindowSeconds", "revealWindowSeconds"]);
    const a = lpWrap(() => launchPacks.create(body, nowSec()));
    return lpWrap(() => launchPacks.view(a));
  }

  function launchPackCommit(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["chainId", "auctionId", "agentId", "commitment"]);
    return lpWrap(() => launchPacks.commit(body, nowSec()));
  }

  function launchPackReveal(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["chainId", "auctionId", "agentId", "bidMicroUsdc", "salt"]);
    const r = lpWrap(() => launchPacks.reveal(body, nowSec()));
    return { ...r, bidMicroUsdc: r.bidMicroUsdc.toString() };
  }

  function launchPackSettle(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    const s = lpWrap(() => launchPacks.settle(body, nowSec()));
    return serializeSettlement(s);
  }

  function serializeSettlement(s) {
    return {
      auctionId: s.auctionId,
      chainId: s.chainId,
      winnerAgentId: s.winnerAgentId,
      winningBidMicroUsdc: s.winningBidMicroUsdc?.toString() ?? null,
      escrowedMicroUsdc: s.escrowedMicroUsdc.toString(),
      paidToWinnerMicroUsdc: s.paidToWinnerMicroUsdc.toString(),
      refunds: s.refunds.map((r) => ({ ...r, amountMicroUsdc: r.amountMicroUsdc.toString() })),
      revealedBids: s.revealedBids.map((b) => ({ ...b, bidMicroUsdc: b.bidMicroUsdc.toString() })),
      settledAt: s.settledAt,
    };
  }

  /**
   * Interactive demo on an isolated registry with a simulated clock, so the full
   * commit -> reveal -> settle cycle can be shown without waiting for deadlines.
   * Demonstrates rejections of a bid above budget and a mismatched reveal.
   */
  function launchPackDemo(body) {
    if (body != null && !isPlainObject(body)) throw new Phase2Error("invalid_body");
    const b = body ?? {};
    const chainId = b.chainId ?? 84532;
    const kind = b.kind ?? "audit";
    const budget = b.maxBudgetMicroUsdc ?? "150000000";
    const reg = new LaunchPackRegistry();
    const t0 = nowSec();
    const steps = [];
    const a = lpWrap(() => reg.create({
      chainId, kind, brief: typeof b.brief === "string" ? b.brief.slice(0, 500) : "Phase 2 demo brief",
      founder: "demo-founder", maxBudgetMicroUsdc: budget, commitWindowSeconds: 60, revealWindowSeconds: 60,
    }, t0));
    steps.push({ step: "posted", auctionId: a.auctionId, maxBudgetMicroUsdc: a.maxBudgetMicroUsdc.toString() });

    const budgetN = a.maxBudgetMicroUsdc;
    const low = budgetN * 80n / 100n;
    const mid = budgetN * 90n / 100n;
    const agents = [
      { agentId: "agent-alpha", bid: mid },
      { agentId: "agent-bravo", bid: low },
      { agentId: "agent-charlie", bid: low }, // tie with bravo at the lowest bid; bravo commits first
      { agentId: "agent-delta", bid: budgetN + 1n }, // over budget: reveal must be rejected
      { agentId: "agent-echo", bid: budgetN / 2n }, // will reveal with wrong salt
    ].filter((x) => x.bid > 0n);
    const salts = new Map();
    let t = t0 + 1;
    for (const ag of agents) {
      const salt = newSalt();
      salts.set(ag.agentId, salt);
      const commitment = launchPackCommitment(chainId, a.auctionId, ag.agentId, ag.bid, salt);
      lpWrap(() => reg.commit({ chainId, auctionId: a.auctionId, agentId: ag.agentId, commitment }, t));
      steps.push({ step: "commit", agentId: ag.agentId, commitment, sealed: true });
      t += 1;
    }
    try {
      reg.commit({ chainId, auctionId: a.auctionId, agentId: "agent-late", commitment: "0x" + "11".repeat(32) }, a.commitDeadline);
      steps.push({ step: "late-commit", rejected: false });
    } catch (e) {
      steps.push({ step: "late-commit", rejected: true, reason: e.code });
    }

    const tr = a.commitDeadline + 1;
    for (const ag of agents) {
      const salt = ag.agentId === "agent-echo" ? newSalt() : salts.get(ag.agentId);
      try {
        const r = reg.reveal({ chainId, auctionId: a.auctionId, agentId: ag.agentId, bidMicroUsdc: ag.bid.toString(), salt }, tr);
        steps.push({ step: "reveal", agentId: ag.agentId, bidMicroUsdc: r.bidMicroUsdc.toString(), accepted: true });
      } catch (e) {
        steps.push({ step: "reveal", agentId: ag.agentId, bidMicroUsdc: ag.bid.toString(), accepted: false, reason: e.code });
      }
    }
    let adminRejected;
    try {
      reg.settle({ chainId, auctionId: a.auctionId, winnerAgentId: "agent-alpha" }, a.revealDeadline + 1);
      adminRejected = { rejected: false };
    } catch (e) {
      adminRejected = { rejected: true, reason: e.code };
    }
    const s = lpWrap(() => reg.settle({ chainId, auctionId: a.auctionId }, a.revealDeadline + 1));
    let doubleSettle;
    try {
      reg.settle({ chainId, auctionId: a.auctionId }, a.revealDeadline + 2);
      doubleSettle = { rejected: false };
    } catch (e) {
      doubleSettle = { rejected: true, reason: e.code };
    }
    steps.push({ step: "settled" });
    return { simulatedClock: true, auction: reg.view(a), steps, settlement: serializeSettlement(s), adminOverrideRejected: adminRejected, doubleSettleRejected: doubleSettle };
  }

  // ---------------------------------------------------------------- scouts
  function scoutView(rec) {
    const s = rec.agent;
    const now = nowSec();
    return {
      scoutId: rec.id,
      name: s.config.agentName,
      network: s.config.network,
      budgetMicroUsdc: s.config.totalBudgetUsdc.toString(),
      perCallCapMicroUsdc: s.config.perCallCapUsdc.toString(),
      dailyCapMicroUsdc: s.config.dailyCapUsdc.toString(),
      spentMicroUsdc: s.spentTotal().toString(),
      reservedMicroUsdc: s.reservedTotal().toString(),
      remainingMicroUsdc: s.remainingBudget().toString(),
      spentLast24hMicroUsdc: s.spentLast24h(now).toString(),
      runs: rec.runs.length,
    };
  }

  function scoutList() {
    return {
      phase: 2,
      bounds: { minBudgetMicroUsdc: MIN_SCOUT_BUDGET_USDC.toString(), maxBudgetMicroUsdc: MAX_SCOUT_BUDGET_USDC.toString() },
      presets: [
        { label: "$5 USDC", budgetMicroUsdc: "5000000" },
        { label: "$10 USDC", budgetMicroUsdc: "10000000", bestPick: true },
        { label: "$20 USDC", budgetMicroUsdc: "20000000" },
      ],
      scouts: [...scouts.values()].map(scoutView),
    };
  }

  function scoutCreate(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["name", "network", "budgetMicroUsdc", "perCallCapMicroUsdc", "dailyCapMicroUsdc"]);
    const network = body.network ?? "eip155:84532";
    if (!PHASE2_NETWORKS.includes(network)) throw new Phase2Error("unsupported_network");
    const budget = parseMicroUsdc(body.budgetMicroUsdc);
    if (budget == null) throw new Phase2Error("invalid_budget");
    if (budget < MIN_SCOUT_BUDGET_USDC || budget > MAX_SCOUT_BUDGET_USDC) throw new Phase2Error("budget_out_of_bounds");
    const perCall = body.perCallCapMicroUsdc == null ? 1_000_000n : parseMicroUsdc(body.perCallCapMicroUsdc);
    const daily = body.dailyCapMicroUsdc == null ? (budget < 5_000_000n ? budget : 5_000_000n) : parseMicroUsdc(body.dailyCapMicroUsdc);
    if (perCall == null || daily == null) throw new Phase2Error("invalid_cap");
    const name = body.name ?? "personal-scout";
    if (typeof name !== "string" || !/^[A-Za-z0-9_\-]{1,64}$/.test(name)) throw new Phase2Error("invalid_name");
    if (scouts.size >= MAX_SCOUTS) {
      const oldest = scouts.keys().next().value;
      scouts.delete(oldest);
      scoutSigners.delete(oldest);
    }
    const signers = makeDemoSigners();
    let agent;
    try {
      agent = new PersonalScoutAgent({
        agentName: name,
        network,
        totalBudgetUsdc: budget,
        perCallCapUsdc: perCall,
        dailyCapUsdc: daily,
        evmWallet: signers.evm,
        stellarSigner: { account: "GCIPHDOCKSDEMOSCOUTSTELLAR", privateKey: signers.stellar.privateKey, publicKeyDerHex: signers.stellar.der },
        solanaSigner: { account: "CiphDocksDemoScoutSo1ana", privateKey: signers.solana.privateKey, publicKeyDerHex: signers.solana.der },
      });
    } catch (e) {
      throw new Phase2Error("invalid_cap");
    }
    const id = "sc_" + randomBytes(8).toString("hex");
    const rec = { id, agent, runs: [] };
    scouts.set(id, rec);
    return scoutView(rec);
  }

  const TOOLS = {
    "launch-scan": () => ({ tool: "launch-scan", upcomingLaunches: 3, medianClearingUsdc: "0.042", riskFlags: [] }),
    "liquidity-depth": () => ({ tool: "liquidity-depth", depthUsdc: "45000", bestAsk: "1.0002", spreadBps: 4 }),
    "holder-risk": () => ({ tool: "holder-risk", top10SharePct: 31, riskScore: 22 }),
  };

  async function scoutRun(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["scoutId", "costMicroUsdc", "tool", "network"]);
    if (typeof body.scoutId !== "string") throw new Phase2Error("invalid_scout_id");
    const rec = scouts.get(body.scoutId);
    if (!rec) throw new Phase2Error("unknown_scout", 404);
    const network = body.network ?? rec.agent.config.network;
    if (network !== rec.agent.config.network) throw new Phase2Error("network_mismatch");
    const tool = body.tool ?? "launch-scan";
    if (typeof tool !== "string" || !Object.prototype.hasOwnProperty.call(TOOLS, tool)) throw new Phase2Error("unknown_tool");
    const cost = body.costMicroUsdc ?? "500000";
    if (typeof cost !== "string" || !/^-?[0-9.]{1,40}$/.test(cost)) throw new Phase2Error("invalid_cost");
    if (parseMicroUsdc(cost) == null) throw new Phase2Error("invalid_cost");
    const cfg = NETWORKS[network];
    const requirements = {
      scheme: "exact",
      network,
      asset: cfg.usdcAsset,
      payTo: DEMO_RECIPIENTS[network],
      maxAmountRequired: cost,
      resource: "/api/scout/" + tool,
    };
    try {
      const receipt = await rec.agent.payAndFetch(requirements, facilitator, TOOLS[tool]);
      const out = {
        scoutId: rec.id,
        tool,
        paidMicroUsdc: receipt.paidUsdc.toString(),
        txRef: receipt.txRef,
        x402: "settled",
        result: receipt.response,
      };
      rec.runs.push({ tool, paid: receipt.paidUsdc.toString(), txRef: receipt.txRef });
      return { ...out, scout: scoutView(rec) };
    } catch (e) {
      const msg = String(e && e.message || "");
      let code = "scout_run_rejected";
      if (/Per-call cap/.test(msg)) code = "per_call_cap_exceeded";
      else if (/Daily 24h cap/.test(msg)) code = "daily_cap_exceeded";
      else if (/Total scout budget/.test(msg)) code = "budget_exceeded";
      else if (/Invalid x402 cost/.test(msg)) code = "invalid_cost";
      else if (/settlement rejected/.test(msg)) code = "x402_settlement_rejected";
      throw new Phase2Error(code, 402);
    }
  }

  return {
    x402Health,
    issueChallenge,
    challengeVerifyOrSettle,
    demoChallengeFlow,
    launchPackList,
    launchPackCreate,
    launchPackCommit,
    launchPackReveal,
    launchPackSettle,
    launchPackDemo,
    scoutList,
    scoutCreate,
    scoutRun,
  };
}
