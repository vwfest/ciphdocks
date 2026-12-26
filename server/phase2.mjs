import { verifyWalletAuth, WalletAuthError, parseAuthHeader } from "./wallet-auth.mjs";
// CiphDocks Phase 2 HTTP handlers: x402 challenges, Launch Pack reverse auctions,
// and spend-capped Personal Scout agents. Phase 2 state is persisted in the file-wal store (server/db.mjs).
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { PersistentNonceStore } from "./db.mjs";
import { ethers } from "ethers";
import {
  NETWORKS,
  ChallengeRegistry,
  ChallengeError,
  signBaseEip3009Payment,
  signStellarPayment,
  signSolanaPayment,
  parseMicroUsdc,
  verifySolanaDevnetUsdcPayment,
  verifyStellarTestnetUsdcPayment,
  explorerUrl,
  SOLANA_DEVNET_USDC_MINT,
  STELLAR_TESTNET_USDC_CODE,
  STELLAR_TESTNET_USDC_ISSUER,
  DEFAULT_SOLANA_DEVNET_RPC_URL,
  DEFAULT_STELLAR_HORIZON_URL,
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

export const MAX_SCOUTS_PER_USER = 10;
export const SCOUT_TTL_SECONDS = 7 * 24 * 3600;

export function createPhase2({ facilitator, store = null, env = process.env, fetchImpl = undefined }) {
  const challenges = new ChallengeRegistry();
  const launchPacks = new LaunchPackRegistry();
  const scouts = new Map();
  const demoSigners = makeDemoSigners();
  const scoutSigners = new Map();

  // ------------------------------------------------------------ persistence
  const SETTLED_RETENTION_SECONDS = 7 * 24 * 3600;
  const PENDING_TTL_SECONDS = 45;
  const MAX_STORED_CHALLENGES = 20_000;
  const MAX_STORED_TX_HASHES = 50_000;

  function assertX402Durable() {
    if (store && typeof store.x402Allowed === "function" && !store.x402Allowed(env)) {
      throw new Phase2Error("durable_storage_unavailable", 503);
    }
  }

  function requireAuth(body, action) {
    try {
      return verifyWalletAuth({ auth: body?.auth, action, payload: body, store, nowSec });
    } catch (e) {
      if (e instanceof WalletAuthError) throw new Phase2Error(e.code, e.status);
      throw new Phase2Error("wallet_auth_required", 401);
    }
  }

  function optionalHeaderAuth(authHeader, action) {
    if (!authHeader) return null;
    const parsed = typeof authHeader === "string" ? parseAuthHeader(authHeader) : authHeader;
    if (!parsed) throw new Phase2Error("invalid_wallet_auth", 401);
    try {
      return verifyWalletAuth({ auth: parsed, action, payload: {}, store, nowSec });
    } catch (e) {
      if (e instanceof WalletAuthError) throw new Phase2Error(e.code, e.status);
      throw new Phase2Error("invalid_wallet_auth", 401);
    }
  }

  function pruneExpiredScouts() {
    const cutoffMs = (nowSec() - SCOUT_TTL_SECONDS) * 1000;
    for (const [id, rec] of scouts) {
      const expMs = rec.expiresAt ? rec.expiresAt * 1000 : (rec.createdAt ?? 0) + SCOUT_TTL_SECONDS * 1000;
      if (expMs <= nowSec() * 1000 || (rec.createdAt ?? 0) < cutoffMs) {
        scouts.delete(id);
        scoutSigners.delete(id);
        deleteScoutRows(id);
      }
    }
  }


  /** Load challenges (and the persisted HMAC key) from the store into the registry. */
  function loadChallenges(tx) {
    if (!store) return;
    const k = tx.get("meta", "challenge_hmac_key");
    if (k && typeof k.v === "string" && /^[0-9a-f]{64,}$/.test(k.v)) challenges.setHmacKey(Buffer.from(k.v, "hex"));
    challenges.clearRecords();
    for (const [id, row] of tx.entries("x402_challenges")) {
      const { state, pendingUntil, consumedAt, ...challenge } = row;
      challenges.putRecord(challenge, state, pendingUntil ?? undefined);
    }
  }

  function pruneChallenges(tx, now) {
    for (const [id, row] of tx.entries("x402_challenges")) {
      if (row.state === "settled") {
        // Settled (replay-protected) records are kept well past expiry.
        if (row.expiresAt + SETTLED_RETENTION_SECONDS <= now) tx.del("x402_challenges", id);
      } else if (row.expiresAt + 60 <= now) {
        // Expired and never settled: cannot be settled any more, safe to drop.
        tx.del("x402_challenges", id);
      }
    }
    for (const [k, row] of tx.entries("x402_tx_hashes")) {
      if (row.status === "reserved") {
        if ((row.reservedUntil ?? 0) <= now) tx.del("x402_tx_hashes", k);
      } else if ((row.settledAt ?? 0) + SETTLED_RETENTION_SECONDS <= now) {
        tx.del("x402_tx_hashes", k);
      }
    }
  }

  function writeLaunchPacks(tx) {
    const st = launchPacks.exportState();
    {
      for (const t of ["launch_pack_auctions", "launch_pack_commits", "launch_pack_reveals", "launch_pack_settlements", "launch_pack_refunds"]) {
        for (const [k] of tx.entries(t)) tx.del(t, k);
      }
      for (const a of st.auctions) tx.put("launch_pack_auctions", a.auctionId, a);
      for (const b of st.bids) {
        tx.put("launch_pack_commits", b.auctionId + ":" + b.agentId, b);
        if (b.revealed) tx.put("launch_pack_reveals", b.auctionId + ":" + b.agentId, { auctionId: b.auctionId, agentId: b.agentId, bidMicroUsdc: b.bidMicroUsdc, commitment: b.commitment });
      }
      for (const x of st.settlements) tx.put("launch_pack_settlements", x.auctionId, x);
      for (const c of st.credits) tx.put("launch_pack_refunds", c.key, c);
      tx.put("meta", "launch_pack_seq", { v: st.seq });
    }
  }

  function readLaunchPacks(tx) {
      const auctions = tx.entries("launch_pack_auctions").map(([, a]) => a);
      const bids = tx.entries("launch_pack_commits").map(([, b]) => b);
      const settlements = tx.entries("launch_pack_settlements").map(([, x]) => x);
      const credits = tx.entries("launch_pack_refunds").map(([, c]) => c);
      const seq = tx.get("meta", "launch_pack_seq")?.v ?? 0;
      launchPacks.importState({ seq, auctions, bids, settlements, credits });
  }

  function loadLaunchPacks() {
    if (store) store.read((tx) => readLaunchPacks(tx));
  }

  /** Reload -> mutate -> persist inside one exclusive store transaction (cross-process safe). */
  function lpAtomic(fn) {
    if (!store) return fn();
    return store.transaction((tx) => {
      readLaunchPacks(tx);
      const out = fn();
      writeLaunchPacks(tx);
      return out;
    });
  }

  function persistScout(rec) {
    if (!store) return;
    const s = rec.agent;
    store.transaction((tx) => {
      tx.put("scouts", rec.id, {
        scoutId: rec.id,
        name: s.config.agentName,
        network: s.config.network,
        budgetMicroUsdc: s.config.totalBudgetUsdc.toString(),
        perCallCapMicroUsdc: s.config.perCallCapUsdc.toString(),
        dailyCapMicroUsdc: s.config.dailyCapUsdc.toString(),
        owner: rec.owner,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
        spend: s.exportSpendState(),
      });
      for (const [k] of tx.entries("scout_runs")) if (k.startsWith(rec.id + ":")) tx.del("scout_runs", k);
      rec.runs.forEach((r, i) => tx.put("scout_runs", rec.id + ":" + String(i).padStart(8, "0"), { scoutId: rec.id, index: i, ...r }));
    });
  }

  function loadScouts() {
    if (!store) return;
    const rows = store.read((tx) => ({
      scouts: tx.entries("scouts").map(([, r]) => r),
      runs: tx.entries("scout_runs").map(([, r]) => r),
    }));
    rows.scouts.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    for (const row of rows.scouts) {
      try {
        const signers = makeDemoSigners();
        const agent = new PersonalScoutAgent({
          agentName: row.name,
          network: row.network,
          totalBudgetUsdc: BigInt(row.budgetMicroUsdc),
          perCallCapUsdc: BigInt(row.perCallCapMicroUsdc),
          dailyCapUsdc: BigInt(row.dailyCapMicroUsdc),
          evmWallet: signers.evm,
          stellarSigner: { account: "GCIPHDOCKSDEMOSCOUTSTELLAR", privateKey: signers.stellar.privateKey, publicKeyDerHex: signers.stellar.der },
          solanaSigner: { account: "CiphDocksDemoScoutSo1ana", privateKey: signers.solana.privateKey, publicKeyDerHex: signers.solana.der },
        });
        agent.importSpendState(row.spend ?? { totalSpent: "0" });
        const runs = rows.runs.filter((r) => r.scoutId === row.scoutId).sort((a, b) => a.index - b.index)
          .map((r) => ({ tool: r.tool, paid: r.paid, txRef: r.txRef }));
        scouts.set(row.scoutId, { id: row.scoutId, owner: row.owner ?? "legacy", agent, runs, createdAt: row.createdAt ?? 0, expiresAt: row.expiresAt ?? (Math.floor((row.createdAt ?? 0) / 1000) + SCOUT_TTL_SECONDS) });
      } catch {
        // Skip corrupt rows rather than refusing to boot.
      }
    }
  }

  function deleteScoutRows(id) {
    if (!store) return;
    store.transaction((tx) => {
      tx.del("scouts", id);
      for (const [k] of tx.entries("scout_runs")) if (k.startsWith(id + ":")) tx.del("scout_runs", k);
    });
  }

  if (store) {
    store.transaction((tx) => {
      if (!tx.get("meta", "challenge_hmac_key")) {
        tx.put("meta", "challenge_hmac_key", { v: challenges.hmacKey().toString("hex") });
      }
      loadChallenges(tx);
    });
    loadLaunchPacks();
    loadScouts();
  }

  function x402Health() {
    if (store) store.read((tx) => loadChallenges(tx));
    const storageDesc = store ? store.describe(env) : { engine: "memory", backend: "memory", durable: false, failClosed: true, ready: false, path: null, persistentAcrossRestarts: false, note: "No persistent store configured." };
    const durable = Boolean(storageDesc.durable);
    const ready = Boolean(storageDesc.ready);
    return {
      ok: ready,
      ready,
      durable,
      failClosed: true,
      backend: storageDesc.backend ?? storageDesc.engine,
      service: "ciphdocks-x402-facilitator",
      selfHostable: true,
      x402Version: 2,
      scheme: "exact",
      settlement: "local-verification (simulated preview) + on-chain testnet USDC verification",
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
      storage: storageDesc,
      onchainVerifiers: {
        "solana:devnet": {
          enabled: true,
          chainId: 900,
          usdcMint: SOLANA_DEVNET_USDC_MINT,
          rpcUrl: env.SOLANA_DEVNET_RPC_URL || DEFAULT_SOLANA_DEVNET_RPC_URL,
          commitment: "confirmed",
          rule: "successful tx, blockTime >= issuedAt - 60s, exact per-challenge SPL Memo match, net Circle Devnet USDC credit to recipient owner >= required amount",
          explorer: "https://explorer.solana.com/tx/{signature}?cluster=devnet",
        },
        "stellar:testnet": {
          enabled: true,
          chainId: 2001,
          usdcAsset: STELLAR_TESTNET_USDC_CODE + ":" + STELLAR_TESTNET_USDC_ISSUER,
          usdcIssuer: STELLAR_TESTNET_USDC_ISSUER,
          horizonUrl: env.STELLAR_HORIZON_URL || DEFAULT_STELLAR_HORIZON_URL,
          rule: "successful tx, created_at >= issuedAt - 60s, exact per-challenge text memo match, exact Circle Testnet USDC payment to recipient (7-decimal stroops converted exactly)",
          explorer: "https://stellar.expert/explorer/testnet/tx/{hash}",
        },
      },
      txHashReplayProtection: "each on-chain tx hash can settle at most one challenge (persisted)",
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
    const req = {
      network,
      recipient,
      maxAmountMicroUsdc: amount,
      resource: body.resource,
      ttlSeconds: body.ttlSeconds,
    };
    try {
      if (!store) return challenges.issue(req, nowSec());
      return store.transaction((tx) => {
        const now = nowSec();
        pruneChallenges(tx, now);
        loadChallenges(tx);
        if (tx.count("x402_challenges") >= MAX_STORED_CHALLENGES) throw new ChallengeError("challenge_capacity_exceeded", 503);
        const ch = challenges.issue(req, now);
        const rec = challenges.getRecord(ch.challengeId);
        tx.put("x402_challenges", ch.challengeId, { ...rec.challenge, state: "open", pendingUntil: null, consumedAt: null });
        return ch;
      });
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
    assertX402Durable();
    if (store) store.read((tx) => loadChallenges(tx));
    const out = challengeVerifyOrSettleInner(body, settle);
    if (settle && out && out.ok && store && out.challengeId) {
      store.transaction((tx) => {
        const row = tx.get("x402_challenges", out.challengeId);
        if (row && row.state !== "settled") {
          tx.put("x402_challenges", out.challengeId, { ...row, state: "settled", pendingUntil: null, consumedAt: nowSec() });
        }
        const nk = "challenge:" + out.challengeId;
        if (!tx.get("x402_nonces", nk)) {
          tx.put("x402_nonces", nk, { nonceKey: nk, expiresAt: (row?.expiresAt ?? nowSec()) + SETTLED_RETENTION_SECONDS, txHash: out.txRef ?? null, settledAt: nowSec() });
        }
      });
    }
    if (settle && out && typeof out === "object") {
      return { ...out, settlementMode: out.ok ? "simulated_preview" : "rejected", onchain: false };
    }
    return out;
  }

  function challengeVerifyOrSettleInner(body, settle) {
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
      settlementMode: "simulated_preview",
      note: "Preview only: the demo signs with an ephemeral test key and verifies locally. No USDC moves on-chain.",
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

  function launchPackList(authHeader) {
    loadLaunchPacks();
    const verified = optionalHeaderAuth(authHeader, "launch_pack.list");
    const all = launchPacks.list();
    const scoped = verified
      ? all.filter((a) => a.founder === verified.wallet)
      : [];
    return {
      authenticated: Boolean(verified),
      wallet: verified ? verified.wallet : null,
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
      auctions: scoped,
    };
  }

  function launchPackCreate(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["chainId", "kind", "brief", "founder", "maxBudgetMicroUsdc", "commitWindowSeconds", "revealWindowSeconds", "auth"]);
    const verified = requireAuth(body, "launch_pack.create");
    if (body.founder !== undefined && body.founder !== verified.wallet) {
      throw new Phase2Error("identity_mismatch", 403);
    }
    const clean = { ...body, founder: verified.wallet };
    delete clean.auth;
    return lpAtomic(() => {
      const a = lpWrap(() => launchPacks.create(clean, nowSec()));
      return lpWrap(() => launchPacks.view(a));
    });
  }

  function launchPackCommit(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["chainId", "auctionId", "agentId", "commitment", "auth"]);
    const verified = requireAuth(body, "launch_pack.commit");
    if (body.agentId !== undefined && body.agentId !== verified.wallet) {
      throw new Phase2Error("identity_mismatch", 403);
    }
    const clean = { ...body, agentId: verified.wallet };
    delete clean.auth;
    return lpAtomic(() => lpWrap(() => launchPacks.commit(clean, nowSec())));
  }

  function launchPackReveal(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["chainId", "auctionId", "agentId", "bidMicroUsdc", "salt", "auth"]);
    const verified = requireAuth(body, "launch_pack.reveal");
    if (body.agentId !== undefined && body.agentId !== verified.wallet) {
      throw new Phase2Error("identity_mismatch", 403);
    }
    const clean = { ...body, agentId: verified.wallet };
    delete clean.auth;
    return lpAtomic(() => {
      const r = lpWrap(() => launchPacks.reveal(clean, nowSec()));
      return { ...r, bidMicroUsdc: r.bidMicroUsdc.toString() };
    });
  }

  function launchPackSettle(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    requireAuth(body, "launch_pack.settle");
    const clean = { ...body };
    delete clean.auth;
    return lpAtomic(() => {
      const s = lpWrap(() => launchPacks.settle(clean, nowSec()));
      return serializeSettlement(s);
    });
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
      chainId, kind, brief: typeof b.brief === "string" ? b.brief.slice(0, 500) : "Launch pack demo brief",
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
      owner: rec.owner,
      expiresAt: rec.expiresAt,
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

  function scoutList(authHeader) {
    pruneExpiredScouts();
    const verified = optionalHeaderAuth(authHeader, "scout.list");
    const owned = verified
      ? [...scouts.values()].filter((rec) => rec.owner === verified.wallet).map(scoutView)
      : [];
    return {
      authenticated: Boolean(verified),
      wallet: verified ? verified.wallet : null,
      maxScoutsPerUser: MAX_SCOUTS_PER_USER,
      scoutTtlSeconds: SCOUT_TTL_SECONDS,
      bounds: { minBudgetMicroUsdc: MIN_SCOUT_BUDGET_USDC.toString(), maxBudgetMicroUsdc: MAX_SCOUT_BUDGET_USDC.toString() },
      presets: [
        { label: "$5 USDC", budgetMicroUsdc: "5000000" },
        { label: "$10 USDC", budgetMicroUsdc: "10000000", bestPick: true },
        { label: "$20 USDC", budgetMicroUsdc: "20000000" },
      ],
      scouts: owned,
    };
  }

  function scoutCreate(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["name", "network", "budgetMicroUsdc", "perCallCapMicroUsdc", "dailyCapMicroUsdc", "auth"]);
    const verified = requireAuth(body, "scout.create");
    pruneExpiredScouts();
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
    let userCount = 0;
    for (const r of scouts.values()) {
      if (r.owner === verified.wallet) userCount++;
    }
    if (userCount >= MAX_SCOUTS_PER_USER) {
      throw new Phase2Error("user_scout_limit_exceeded", 429);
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
    const rec = { id, owner: verified.wallet, agent, runs: [], createdAt: Date.now(), expiresAt: nowSec() + SCOUT_TTL_SECONDS };
    scouts.set(id, rec);
    persistScout(rec);
    return scoutView(rec);
  }

  const TOOLS = {
    "launch-scan": () => ({ tool: "launch-scan", upcomingLaunches: 3, medianClearingUsdc: "0.042", riskFlags: [] }),
    "liquidity-depth": () => ({ tool: "liquidity-depth", depthUsdc: "45000", bestAsk: "1.0002", spreadBps: 4 }),
    "holder-risk": () => ({ tool: "holder-risk", top10SharePct: 31, riskScore: 22 }),
  };

  async function scoutRun(body) {
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["scoutId", "costMicroUsdc", "tool", "network", "auth"]);
    const verified = requireAuth(body, "scout.run");
    pruneExpiredScouts();
    if (typeof body.scoutId !== "string") throw new Phase2Error("invalid_scout_id");
    const rec = scouts.get(body.scoutId);
    if (!rec) throw new Phase2Error("unknown_scout", 404);
    if (rec.owner !== verified.wallet) throw new Phase2Error("forbidden", 403);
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
      persistScout(rec);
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


  // ------------------------------------------------------------ on-chain settlement
  const ONCHAIN_NETWORKS = {
    "solana:devnet": 900,
    "stellar:testnet": 2001,
  };

  function base58ByteLength(str) {
    const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = 0n;
    for (const c of str) {
      const i = A.indexOf(c);
      if (i < 0) return -1;
      n = n * 58n + BigInt(i);
    }
    let bytes = 0;
    while (n > 0n) { bytes++; n >>= 8n; }
    let lead = 0;
    for (const c of str) { if (c === "1") lead++; else break; }
    return bytes + lead;
  }

  function txKey(chainId, hash) {
    return chainId + ":" + hash;
  }

  function releaseReservation(challengeId, key, token) {
    if (!store) return;
    store.transaction((tx) => {
      const row = tx.get("x402_challenges", challengeId);
      if (row && row.state === "pending" && row.pendingToken === token) {
        tx.put("x402_challenges", challengeId, { ...row, state: "open", pendingUntil: null, pendingToken: null });
      }
      const t = tx.get("x402_tx_hashes", key);
      if (t && t.status === "reserved" && t.token === token) tx.del("x402_tx_hashes", key);
    });
  }

  /**
   * Settle a challenge with a real on-chain testnet USDC transfer.
   * body: { mode: "onchain", challengeId | challenge, txHash | txSignature }
   */
  async function settleOnchain(body, consume = true) {
    assertX402Durable();
    if (!isPlainObject(body)) throw new Phase2Error("invalid_body");
    rejectUnknownKeys(body, ["mode", "challenge", "challengeId", "txHash", "txSignature", "network"]);
    if (body.mode !== undefined && body.mode !== "onchain") return { ok: false, reason: "unsupported_settlement_mode", settlementMode: "rejected" };
    const rawTx = body.txSignature ?? body.txHash;
    if (rawTx === undefined || rawTx === null || rawTx === "") {
      return { ok: false, reason: "missing_tx_hash", settlementMode: "rejected" };
    }
    if (typeof rawTx !== "string" || rawTx.length > 128) {
      return { ok: false, reason: "invalid_tx_hash", settlementMode: "rejected" };
    }
    if (body.txSignature !== undefined && body.txHash !== undefined && body.txSignature !== body.txHash) {
      return { ok: false, reason: "conflicting_tx_hash", settlementMode: "rejected" };
    }

    // ---- Phase A: validate challenge and atomically reserve challenge + tx hash.
    const token = randomBytes(12).toString("hex");
    const reserve = () => {
      let presented = body.challenge;
      if (presented === undefined && typeof body.challengeId === "string") {
        presented = challenges.lookup(body.challengeId);
        if (!presented) return { ok: false, reason: "unknown_challenge" };
      }
      if (presented === undefined) return { ok: false, reason: "missing_challenge" };
      const now = nowSec();
      // Expired pending reservations from crashed verifications are treated as open by check().
      const rec = presented && typeof presented === "object" && typeof presented.challengeId === "string"
        ? challenges.getRecord(presented.challengeId) : undefined;
      if (rec && rec.state === "pending" && (rec.pendingUntil ?? 0) <= now) challenges.releasePending(presented.challengeId);
      const chk = challenges.check(presented, now);
      if (!chk.ok) return { ok: false, reason: chk.reason };
      const ch = chk.challenge;
      if (body.network !== undefined && body.network !== ch.network) return { ok: false, reason: "network_mismatch" };
      if (!Object.prototype.hasOwnProperty.call(ONCHAIN_NETWORKS, ch.network)) {
        return { ok: false, reason: "onchain_verification_unsupported_network" };
      }
      const hash = ch.chainId === 2001 ? rawTx.toLowerCase() : rawTx;
      if (ch.chainId === 900 && (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(hash) || base58ByteLength(hash) !== 64)) return { ok: false, reason: "invalid_tx_signature" };
      if (ch.chainId === 2001 && !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: "invalid_tx_hash" };
      const key = txKey(ch.chainId, hash);
      if (store) {
        const existing = store; // readability
        void existing;
      }
      return { ok: true, ch, hash, key, now };
    };

    let reserved;
    if (store) {
      reserved = store.transaction((tx) => {
        pruneChallenges(tx, nowSec());
        loadChallenges(tx);
        const r = reserve();
        if (!r.ok) return r;
        const prior = tx.get("x402_tx_hashes", r.key);
        if (prior && (prior.status === "settled" || (prior.reservedUntil ?? 0) > r.now)) {
          return { ok: false, reason: prior.status === "settled" ? "tx_hash_already_used" : "tx_hash_in_progress" };
        }
        if (tx.count("x402_tx_hashes") >= MAX_STORED_TX_HASHES) return { ok: false, reason: "tx_hash_capacity_exceeded" };
        if (consume) {
          const row = tx.get("x402_challenges", r.ch.challengeId);
          if (!row) return { ok: false, reason: "unknown_challenge" };
          if (row.state === "settled") return { ok: false, reason: "challenge_replayed" };
          tx.put("x402_challenges", r.ch.challengeId, { ...row, state: "pending", pendingUntil: r.now + PENDING_TTL_SECONDS, pendingToken: token });
          challenges.markPending(r.ch.challengeId, r.now + PENDING_TTL_SECONDS);
        }
        tx.put("x402_tx_hashes", r.key, {
          chainId: r.ch.chainId,
          txHash: r.hash,
          challengeId: r.ch.challengeId,
          amountMicroUsdc: null,
          settledAt: null,
          status: "reserved",
          reservedUntil: r.now + PENDING_TTL_SECONDS,
          token,
        });
        return r;
      });
    } else {
      reserved = reserve();
    }
    if (!reserved.ok) return { ...reserved, settlementMode: "rejected" };
    const { ch, hash, key } = reserved;

    // If Upstash Redis is configured, atomically reserve the tx hash across all instances.
    let upstashClaimed = false;
    if (store && store.upstash) {
      try {
        const ok = await store.upstash.claimOnce("x402:tx:" + key, "reserved:" + token, PENDING_TTL_SECONDS);
        if (!ok) {
          releaseReservation(ch.challengeId, key, token);
          return { ok: false, reason: "tx_hash_already_used", settlementMode: "rejected" };
        }
        upstashClaimed = true;
      } catch {
        releaseReservation(ch.challengeId, key, token);
        throw new Phase2Error("durable_storage_unavailable", 503);
      }
    }

    // ---- Phase B: verify against the chain (no locks held).
    let verdict;
    try {
      const expected = {
        recipient: ch.recipient,
        requiredMicroUsdc: BigInt(ch.maxAmountMicroUsdc),
        issuedAt: ch.issuedAt,
        expectedMemo: ch.memo,
      };
      if (ch.chainId === 900) {
        verdict = await verifySolanaDevnetUsdcPayment(hash, expected, { rpcUrl: env.SOLANA_DEVNET_RPC_URL, fetchImpl });
      } else {
        verdict = await verifyStellarTestnetUsdcPayment(hash, expected, { horizonUrl: env.STELLAR_HORIZON_URL, fetchImpl });
      }
    } catch {
      verdict = { ok: false, reason: "rpc_unavailable" };
    }

    if (!verdict.ok) {
      if (store) releaseReservation(ch.challengeId, key, token);
      if (upstashClaimed && store?.upstash) { try { await store.upstash.del("x402:tx:" + key); } catch {} }
      return { ok: false, reason: verdict.reason, challengeId: ch.challengeId, network: ch.network, txHash: hash, settlementMode: "rejected" };
    }

    if (!consume) {
      if (store) releaseReservation(ch.challengeId, key, token);
      if (upstashClaimed && store?.upstash) { try { await store.upstash.del("x402:tx:" + key); } catch {} }
      return {
        ok: true,
        verified: true,
        consumed: false,
        challengeId: ch.challengeId,
        network: ch.network,
        txHash: hash,
        amountMicroUsdc: verdict.amountMicroUsdc.toString(),
        settlementMode: "onchain_verified",
        explorerUrl: explorerUrl(ch.chainId, hash),
      };
    }

    // ---- Phase C: atomically finalize (challenge consumed, tx hash recorded, nonce recorded).
    if (store && store.upstash) {
      try {
        const chClaimed = await store.upstash.claimOnce("x402:challenge:" + ch.challengeId, "settled:" + hash, Math.max(60, (ch.expiresAt - nowSec()) + SETTLED_RETENTION_SECONDS));
        if (!chClaimed) {
          releaseReservation(ch.challengeId, key, token);
          if (upstashClaimed) { try { await store.upstash.del("x402:tx:" + key); } catch {} }
          return { ok: false, reason: "challenge_replayed", settlementMode: "rejected" };
        }
        await store.upstash.set("x402:tx:" + key, "settled:" + ch.challengeId, 30 * 24 * 3600);
      } catch {
        releaseReservation(ch.challengeId, key, token);
        throw new Phase2Error("durable_storage_unavailable", 503);
      }
    }
    let finalized = { ok: true };
    if (store) {
      finalized = store.transaction((tx) => {
        const now = nowSec();
        const row = tx.get("x402_challenges", ch.challengeId);
        if (!row) return { ok: false, reason: "unknown_challenge" };
        if (row.state === "settled") return { ok: false, reason: "challenge_replayed" };
        if (row.state === "pending" && row.pendingToken !== token && (row.pendingUntil ?? 0) > now) {
          return { ok: false, reason: "settlement_in_progress" };
        }
        const t = tx.get("x402_tx_hashes", key);
        if (t && t.status === "settled") return { ok: false, reason: "tx_hash_already_used" };
        if (t && t.status === "reserved" && t.token !== token && (t.reservedUntil ?? 0) > now) {
          return { ok: false, reason: "tx_hash_in_progress" };
        }
        tx.put("x402_challenges", ch.challengeId, { ...row, state: "settled", pendingUntil: null, pendingToken: null, consumedAt: now });
        tx.put("x402_tx_hashes", key, {
          chainId: ch.chainId,
          txHash: hash,
          challengeId: ch.challengeId,
          amountMicroUsdc: verdict.amountMicroUsdc.toString(),
          settledAt: now,
          status: "settled",
          reservedUntil: null,
          token: null,
        });
        const nk = "challenge:" + ch.challengeId;
        tx.put("x402_nonces", nk, { nonceKey: nk, expiresAt: ch.expiresAt + SETTLED_RETENTION_SECONDS, txHash: hash, settledAt: now });
        const cn = "challenge-nonce:" + ch.network + ":" + ch.nonce;
        tx.put("x402_nonces", cn, { nonceKey: cn, expiresAt: ch.expiresAt + SETTLED_RETENTION_SECONDS, txHash: hash, settledAt: now });
        return { ok: true };
      });
    } else {
      if (!challenges.consume(ch.challengeId)) finalized = { ok: false, reason: "challenge_replayed" };
    }
    if (!finalized.ok) {
      if (store) releaseReservation(ch.challengeId, key, token);
      return { ...finalized, settlementMode: "rejected" };
    }
    challenges.consume(ch.challengeId);
    return {
      ok: true,
      settled: true,
      challengeId: ch.challengeId,
      network: ch.network,
      chainId: ch.chainId,
      txHash: hash,
      payer: verdict.payer,
      amountMicroUsdc: verdict.amountMicroUsdc.toString(),
      requiredMicroUsdc: ch.maxAmountMicroUsdc,
      settlementMode: "onchain_verified",
      explorerUrl: explorerUrl(ch.chainId, hash),
    };
  }

  return {
    assertX402Durable,
    x402Health,
    issueChallenge,
    challengeVerifyOrSettle,
    settleOnchain,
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
