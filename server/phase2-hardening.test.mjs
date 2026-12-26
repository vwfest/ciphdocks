// Phase 2 hardening: persistence across restarts + on-chain settlement adversarial tests.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openPhase2Store } from "./db.mjs";
import { createPhase2 } from "./phase2.mjs";
import { stellarAmountToMicroUsdc, SOLANA_DEVNET_USDC_MINT, STELLAR_TESTNET_USDC_ISSUER } from "../packages/x402-facilitator/src/onchain.ts";
import { launchPackCommitment, newSalt } from "../packages/agents/src/index.ts";
import { ethers } from "ethers";
import { buildAuthMessage, hashAuthPayload } from "./wallet-auth.mjs";

const hFounder = ethers.Wallet.createRandom();
const hAgent = ethers.Wallet.createRandom();
let hNonce = 1;
async function hSign(wallet, action, payload = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = "hnonce_" + String(hNonce++).padStart(8, "0");
  const walletId = "base:" + wallet.address.toLowerCase();
  const message = buildAuthMessage({ action, wallet: walletId, timestamp, nonce, bodySha256: hashAuthPayload(payload) });
  const signature = await wallet.signMessage(message);
  return { ...payload, auth: { chain: "base", address: wallet.address, signature, timestamp, nonce } };
}
async function hAuthHeader(wallet, action) {
  const s = await hSign(wallet, action, {});
  return { "x-ciphdocks-auth": JSON.stringify(s.auth) };
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ciphdocks-hardening-"));

function request(port, method, urlPath, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const headers = { ...(payload == null ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }), ...extraHeaders };
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}
const json = (r) => JSON.parse(r.body);

async function startServer(port, dbPath) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "server/index.mjs"], {
    cwd: root, env: { ...process.env, PORT: String(port), CIPHDOCKS_PERSISTENT_DB_PATH: dbPath }, stdio: ["ignore", "pipe", "pipe"],
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await request(port, "GET", "/api/health")).status === 200) return child; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill("SIGKILL");
  throw new Error("server did not start");
}
function stopServer(child) {
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL"); // hard crash: durability must not depend on graceful shutdown
  });
}

// ---------------------------------------------------------------- persistence
test("hardening: health reports persistent storage engine and on-chain verifiers", async () => {
  const db = path.join(tmp, "health.db");
  const child = await startServer(34701, db);
  try {
    const h = json(await request(34701, "GET", "/api/x402/health"));
    assert.equal(h.storage.engine, "file-wal");
    assert.equal(h.storage.persistentAcrossRestarts, true);
    assert.equal(h.storage.path, db);
    assert.equal(h.durable, true);
    assert.equal(h.failClosed, true);
    assert.equal(h.backend, "persistent-disk");
    assert.equal(h.onchainVerifiers["solana:devnet"].usdcMint, SOLANA_DEVNET_USDC_MINT);
    assert.equal(h.onchainVerifiers["stellar:testnet"].usdcIssuer, STELLAR_TESTNET_USDC_ISSUER);
    const demo = json(await request(34701, "POST", "/api/x402/demo", { network: "solana:devnet" }));
    assert.equal(demo.settlementMode, "simulated_preview");
    assert.equal(demo.settle.settlementMode, "simulated_preview");
  } finally {
    await stopServer(child);
  }
});

test("hardening: settled challenge, nonce, Launch Pack and Scout survive a hard restart; replays rejected", async () => {
  const db = path.join(tmp, "restart.db");
  const port = 34702;
  let child = await startServer(port, db);
  const demo = json(await request(port, "POST", "/api/x402/demo", { network: "stellar:testnet" }));
  assert.equal(demo.settle.settled, true);
  const settledChallenge = demo.challenge;
  const open = json(await request(port, "POST", "/api/x402/challenge", { network: "solana:devnet" })).challenge;

  const lp = json(await request(port, "POST", "/api/launch-packs", await hSign(hFounder, "launch_pack.create", { chainId: 900, kind: "audit", maxBudgetMicroUsdc: "150000000", commitWindowSeconds: 60, revealWindowSeconds: 600 })));
  const salt = newSalt();
  const agentWalletId = "base:" + hAgent.address.toLowerCase();
  const commitment = launchPackCommitment(900, lp.auctionId, agentWalletId, 100000000n, salt);
  assert.equal((await request(port, "POST", "/api/launch-packs/commit", await hSign(hAgent, "launch_pack.commit", { chainId: 900, auctionId: lp.auctionId, commitment }))).status, 200);

  const scout = json(await request(port, "POST", "/api/scouts/create", await hSign(hFounder, "scout.create", { budgetMicroUsdc: "10000000", perCallCapMicroUsdc: "1000000", dailyCapMicroUsdc: "2000000" })));
  assert.equal((await request(port, "POST", "/api/scouts/run", await hSign(hFounder, "scout.run", { scoutId: scout.scoutId, costMicroUsdc: "1000000" }))).status, 200);
  await stopServer(child);

  // Fresh process on the same DB file.
  child = await startServer(port, db);
  try {
    const replay = json(await request(port, "POST", "/api/x402/settle", { challenge: settledChallenge, payment: { x402Version: 2 } }));
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, "challenge_replayed", JSON.stringify(replay));
    const replayById = json(await request(port, "POST", "/api/x402/verify", { challengeId: settledChallenge.challengeId, payment: { x402Version: 2 } }));
    assert.equal(replayById.reason, "challenge_replayed");

    // HMAC key persisted: an untampered open challenge issued before restart is still recognized (not "challenge_tampered").
    const stillOpen = json(await request(port, "POST", "/api/x402/verify", { challenge: open, payment: { x402Version: 2 } }));
    assert.notEqual(stillOpen.reason, "unknown_challenge");
    assert.notEqual(stillOpen.reason, "challenge_tampered");

    const packs = json(await request(port, "GET", "/api/launch-packs", undefined, await hAuthHeader(hFounder, "launch_pack.list"))).auctions;
    const found = packs.find((a) => a.auctionId === lp.auctionId);
    assert.ok(found, "launch pack persisted");
    assert.equal(found.commits, 1);
    assert.equal(found.maxBudgetMicroUsdc, "150000000");
    const dup = json(await request(port, "POST", "/api/launch-packs/commit", await hSign(hAgent, "launch_pack.commit", { chainId: 900, auctionId: lp.auctionId, commitment })));
    assert.equal(dup.error, "duplicate_commit");

    const scouts = json(await request(port, "GET", "/api/scouts", undefined, await hAuthHeader(hFounder, "scout.list"))).scouts;
    const s = scouts.find((x) => x.scoutId === scout.scoutId);
    assert.ok(s, "scout persisted");
    assert.equal(s.spentMicroUsdc, "1000000");
    assert.equal(s.runs, 1);
    assert.equal(s.remainingMicroUsdc, "9000000");
    // Daily cap (2 USDC) state persisted: one more 1 USDC run ok, next rejected.
    assert.equal((await request(port, "POST", "/api/scouts/run", await hSign(hFounder, "scout.run", { scoutId: scout.scoutId, costMicroUsdc: "1000000" }))).status, 200);
    const over = json(await request(port, "POST", "/api/scouts/run", await hSign(hFounder, "scout.run", { scoutId: scout.scoutId, costMicroUsdc: "1000000" })));
    assert.equal(over.error, "daily_cap_exceeded");
  } finally {
    await stopServer(child);
  }
});

test("hardening: store recovers committed records after torn WAL tail and rejects path-like injection keys safely", () => {
  const db = path.join(tmp, "torn.db");
  const st = openPhase2Store({ CIPHDOCKS_DB_PATH: db });
  st.transaction((tx) => tx.put("x402_nonces", "k1", { expiresAt: 9999999999 }));
  st.transaction((tx) => tx.put("x402_tx_hashes", "900:abc", { status: "settled", settledAt: 1 }));
  // Simulate a crash mid-append: garbage partial record.
  fs.appendFileSync(db + ".wal", "CIPHDOCKS-WAL-1 500 00\n{\"seq\":99");
  const st2 = openPhase2Store({ CIPHDOCKS_DB_PATH: db });
  st2.read((tx) => {
    assert.ok(tx.get("x402_nonces", "k1"));
    assert.equal(tx.get("x402_tx_hashes", "900:abc").status, "settled");
  });
  const evil = "x'); DROP TABLE x402_nonces; --";
  st2.transaction((tx) => tx.put("x402_nonces", evil, { expiresAt: 9999999999 }));
  const st3 = openPhase2Store({ CIPHDOCKS_DB_PATH: db });
  st3.read((tx) => {
    assert.ok(tx.get("x402_nonces", "k1"), "existing rows intact");
    assert.ok(tx.get("x402_nonces", evil), "injection-like key stored literally");
    assert.throws(() => tx.get("unknown_table", "k1"));
  });
  // Aborted transaction writes nothing.
  assert.throws(() => st3.transaction((tx) => { tx.put("x402_nonces", "rolled", { expiresAt: 1 }); throw new Error("boom"); }));
  openPhase2Store({ CIPHDOCKS_DB_PATH: db }).read((tx) => assert.equal(tx.get("x402_nonces", "rolled"), undefined));
});

// ---------------------------------------------------------------- on-chain verifier (mocked RPC)
const SOL_RECIPIENT = SOLANA_DEVNET_USDC_MINT; // valid 32-byte base58 address used as recipient owner
const SOL_OTHER = "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function solSig(seed) {
  // 64-byte signature -> base58 (real Solana signatures decode to exactly 64 bytes).
  const bytes = Buffer.alloc(64);
  for (let i = 0; i < 64; i++) bytes[i] = (seed * 31 + i * 17 + 1) % 256;
  let n = BigInt("0x" + bytes.toString("hex"));
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return out;
}
let lastIssuedMemo = null;
function solTx({ err = null, blockTime, mint = SOLANA_DEVNET_USDC_MINT, owner = SOL_RECIPIENT, pre = "0", post = "100000", decimals = 6, hadPre = true, memo = lastIssuedMemo }) {
  return {
    blockTime,
    meta: {
      err,
      preTokenBalances: hadPre ? [{ accountIndex: 1, mint, owner, uiTokenAmount: { amount: pre, decimals } }] : [],
      postTokenBalances: [{ accountIndex: 1, mint, owner, uiTokenAmount: { amount: post, decimals } }],
    },
    transaction: {
      message: {
        accountKeys: [{ pubkey: SOL_OTHER }, { pubkey: "TokenAcct111" }],
        instructions: memo ? [{ program: "spl-memo", programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", parsed: memo }] : [],
      },
    },
  };
}
const STELLAR_RECIPIENT = "G" + "A".repeat(55);
const STELLAR_OTHER = "G" + "B".repeat(55);
function stellarMock({ successful = true, createdAt, to = STELLAR_RECIPIENT, amount = "0.1000000", code = "USDC", issuer = STELLAR_TESTNET_USDC_ISSUER, type = "payment", assetType = "credit_alphanum4", memo = lastIssuedMemo }) {
  return {
    tx: { successful, created_at: new Date(createdAt * 1000).toISOString(), source_account: STELLAR_OTHER, ...(memo ? { memo_type: "text", memo } : {}) },
    ops: [{ type, to, from: STELLAR_OTHER, amount, asset_type: assetType, asset_code: code, asset_issuer: issuer, transaction_successful: successful }],
  };
}

function mockFetch(routes) {
  return async (url, init) => {
    const u = String(url);
    if (init && init.method === "POST") {
      const body = JSON.parse(init.body);
      const r = routes.solana ? routes.solana(body.params[0]) : null;
      return { status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: r }) };
    }
    if (/\/operations/.test(u)) {
      const h = u.split("/transactions/")[1].split("/")[0];
      const r = routes.stellar ? routes.stellar(h) : null;
      if (!r) return { status: 404, text: async () => "{}" };
      return { status: 200, text: async () => JSON.stringify({ _embedded: { records: r.ops } }) };
    }
    const h = u.split("/transactions/")[1];
    const r = routes.stellar ? routes.stellar(h) : null;
    if (!r) return { status: 404, text: async () => "{}" };
    return { status: 200, text: async () => JSON.stringify({ ...r.tx, hash: h }) };
  };
}

function makePhase2(name, fetchImpl) {
  const store = openPhase2Store({ CIPHDOCKS_DB_PATH: path.join(tmp, name + ".db") });
  const facilitator = { verify: () => ({ valid: false }), settle: () => ({ settled: false }) };
  return { p2: createPhase2({ facilitator, store, fetchImpl, env: {} }), store };
}

async function issue(p2, network, recipient, amount = "100000") {
  const ch = p2.issueChallenge({ network, recipient, maxAmountMicroUsdc: amount, ttlSeconds: 600 });
  lastIssuedMemo = ch.memo;
  return ch;
}

test("hardening: Solana Devnet on-chain verifier accepts a valid Circle USDC transfer and rejects replay", async () => {
  const now = Math.floor(Date.now() / 1000);
  const sig = solSig(1);
  const { p2 } = makePhase2("sol-valid", mockFetch({ solana: (s) => (s === sig ? solTx({ blockTime: now }) : null) }));
  const ch = await issue(p2, "solana:devnet", SOL_RECIPIENT);
  const r = await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txSignature: sig });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.settlementMode, "onchain_verified");
  assert.equal(r.amountMicroUsdc, "100000");
  assert.equal(r.explorerUrl, "https://explorer.solana.com/tx/" + sig + "?cluster=devnet");
  const again = await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txSignature: sig });
  assert.equal(again.ok, false);
  assert.equal(again.reason, "challenge_replayed");
  // Same signature cannot settle a second challenge.
  const ch2 = await issue(p2, "solana:devnet", SOL_RECIPIENT);
  const reuse = await p2.settleOnchain({ mode: "onchain", challengeId: ch2.challengeId, txSignature: sig });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.reason, "tx_hash_already_used");
});

test("hardening: Solana Devnet rejects failed, wrong mint, wrong recipient, underpaid, old, unconfirmed, bad decimals", async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases = {
    failed: { tx: (n) => solTx({ err: { InstructionError: [0, "Custom"] }, blockTime: n }), reason: "tx_failed" },
    wrongMint: { tx: (n) => solTx({ mint: SOL_OTHER, blockTime: n }), reason: "wrong_mint" },
    wrongRecipient: { tx: (n) => solTx({ owner: SOL_OTHER, blockTime: n }), reason: "recipient_not_credited" },
    underpaid: { tx: (n) => solTx({ post: "99999", blockTime: n }), reason: "underpaid" },
    old: { tx: (n) => solTx({ blockTime: n - 3600 }), reason: "tx_too_old" },
    missing: { tx: () => null, reason: "tx_not_found_or_unconfirmed" },
    decimals: { tx: (n) => solTx({ blockTime: n, decimals: 9 }), reason: "decimals_mismatch" },
    noCredit: { tx: (n) => solTx({ blockTime: n, pre: "100000", post: "100000" }), reason: "recipient_not_credited" },
  };
  let i = 10;
  for (const [name, c] of Object.entries(cases)) {
    const sig = solSig(i++);
    const { p2 } = makePhase2("sol-" + name, mockFetch({ solana: () => c.tx(now) }));
    const ch = await issue(p2, "solana:devnet", SOL_RECIPIENT);
    const r = await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txSignature: sig });
    assert.equal(r.ok, false, name);
    assert.equal(r.reason, c.reason, name + " " + JSON.stringify(r));
    assert.equal(r.settlementMode, "rejected");
    // A rejected attempt must release the challenge so a valid payment can still settle it.
    const v = p2.challengeVerifyOrSettle({ challengeId: ch.challengeId, payment: { x: 1 } }, false);
    assert.notEqual(v.reason, "settlement_in_progress", name);
    assert.notEqual(v.reason, "challenge_replayed", name);
  }
});

test("hardening: Solana net credit counts pre-existing balance and accepts newly created recipient ATA", async () => {
  const now = Math.floor(Date.now() / 1000);
  const sig = solSig(40);
  const { p2 } = makePhase2("sol-net", mockFetch({ solana: () => solTx({ blockTime: now, hadPre: false, post: "100000" }) }));
  const ch = await issue(p2, "solana:devnet", SOL_RECIPIENT);
  const r = await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txSignature: sig });
  assert.equal(r.ok, true, JSON.stringify(r));
  const sig2 = solSig(41);
  const { p2: p3 } = makePhase2("sol-pre", mockFetch({ solana: () => solTx({ blockTime: now, pre: "5000000", post: "5099999" }) }));
  const ch2 = await issue(p3, "solana:devnet", SOL_RECIPIENT);
  const r2 = await p3.settleOnchain({ mode: "onchain", challengeId: ch2.challengeId, txSignature: sig2 });
  assert.equal(r2.reason, "underpaid", "pre-existing balance must not count as payment");
});

test("hardening: Stellar Testnet verifier accepts exact Circle USDC payment with 7-decimal stroop math", async () => {
  const now = Math.floor(Date.now() / 1000);
  const hash = "ab".repeat(32);
  assert.equal(stellarAmountToMicroUsdc("0.1000000"), 100000n);
  assert.equal(stellarAmountToMicroUsdc("123.4567890"), 123456789n);
  assert.equal(stellarAmountToMicroUsdc("0.0000001"), null);
  const { p2 } = makePhase2("st-valid", mockFetch({ stellar: (h) => (h === hash ? stellarMock({ createdAt: now }) : null) }));
  const ch = await issue(p2, "stellar:testnet", STELLAR_RECIPIENT);
  const r = await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txHash: hash.toUpperCase() });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.settlementMode, "onchain_verified");
  assert.equal(r.txHash, hash);
  assert.equal(r.explorerUrl, "https://stellar.expert/explorer/testnet/tx/" + hash);
  const ch2 = await issue(p2, "stellar:testnet", STELLAR_RECIPIENT);
  const reuse = await p2.settleOnchain({ mode: "onchain", challengeId: ch2.challengeId, txHash: hash });
  assert.equal(reuse.reason, "tx_hash_already_used");
});

test("hardening: Stellar Testnet rejects failed, spoofed issuer, wrong recipient, underpaid by 1 micro, old, missing", async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases = {
    failed: { m: (n) => stellarMock({ successful: false, createdAt: n }), reason: "tx_failed" },
    spoofedIssuer: { m: (n) => stellarMock({ createdAt: n, issuer: "G" + "C".repeat(55) }), reason: "wrong_asset" },
    wrongRecipient: { m: (n) => stellarMock({ createdAt: n, to: STELLAR_OTHER }), reason: "wrong_recipient" },
    underpaid: { m: (n) => stellarMock({ createdAt: n, amount: "0.0999990" }), reason: "underpaid" },
    overpaid: { m: (n) => stellarMock({ createdAt: n, amount: "0.1000010" }), reason: "amount_mismatch" },
    dust: { m: (n) => stellarMock({ createdAt: n, amount: "0.1000001" }), reason: "sub_micro_dust_amount" },
    native: { m: (n) => stellarMock({ createdAt: n, assetType: "native" }), reason: "wrong_asset" },
    old: { m: (n) => stellarMock({ createdAt: n - 7200 }), reason: "tx_too_old" },
    missing: { m: () => null, reason: "tx_not_found_or_unconfirmed" },
  };
  let i = 0;
  for (const [name, c] of Object.entries(cases)) {
    const hash = (i++).toString(16).padStart(2, "0").repeat(32);
    const { p2 } = makePhase2("st-" + name, mockFetch({ stellar: () => c.m(now) }));
    const ch = await issue(p2, "stellar:testnet", STELLAR_RECIPIENT);
    const r = await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txHash: hash });
    assert.equal(r.ok, false, name);
    assert.equal(r.reason, c.reason, name + " " + JSON.stringify(r));
  }
});

test("hardening: on-chain settle requires tx hash, rejects malformed hashes, unsupported networks and tampered challenges", async () => {
  const { p2 } = makePhase2("misc", mockFetch({}));
  const ch = await issue(p2, "solana:devnet", SOL_RECIPIENT);
  assert.equal((await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId })).reason, "missing_tx_hash");
  assert.equal((await p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txSignature: "not-base58-0OIl" })).reason, "invalid_tx_signature");
  assert.equal((await p2.settleOnchain({ mode: "onchain", challenge: { ...ch, recipient: SOL_OTHER }, txSignature: solSig(77) })).reason, "challenge_tampered");
  assert.equal((await p2.settleOnchain({ mode: "onchain", challengeId: "0x" + "00".repeat(16), txSignature: solSig(77) })).reason, "unknown_challenge");
  const base = await issue(p2, "eip155:84532", "0xC1d0c5FaC1117a70000000000000000000000000");
  assert.equal((await p2.settleOnchain({ mode: "onchain", challengeId: base.challengeId, txHash: "0x" + "11".repeat(32) })).reason, "onchain_verification_unsupported_network");
  const st = await issue(p2, "stellar:testnet", STELLAR_RECIPIENT);
  assert.equal((await p2.settleOnchain({ mode: "onchain", challengeId: st.challengeId, txHash: "zz" + "11".repeat(31) })).reason, "invalid_tx_hash");
  const demoRecipient = await issue(p2, "solana:devnet", "CiphDocksX402DemoProviderSo1anaDevnet1111");
  assert.equal((await p2.settleOnchain({ mode: "onchain", challengeId: demoRecipient.challengeId, txSignature: solSig(78) })).reason, "recipient_not_onchain_address");
});

test("hardening: concurrent on-chain settlements of one challenge and one tx hash across two challenges settle exactly once", async () => {
  const now = Math.floor(Date.now() / 1000);
  const sig = solSig(90);
  let calls = 0;
  const slow = mockFetch({ solana: () => solTx({ blockTime: now }) });
  const fetchImpl = async (u, init) => { calls++; await new Promise((r) => setTimeout(r, 30)); return slow(u, init); };
  const { p2 } = makePhase2("race", fetchImpl);
  const ch = await issue(p2, "solana:devnet", SOL_RECIPIENT);
  const rs = await Promise.all(Array.from({ length: 6 }, () => p2.settleOnchain({ mode: "onchain", challengeId: ch.challengeId, txSignature: sig })));
  assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs));

  const sig2 = solSig(91);
  const { p2: q } = makePhase2("race2", fetchImpl);
  const a = await issue(q, "solana:devnet", SOL_RECIPIENT);
  const b = await issue(q, "solana:devnet", SOL_RECIPIENT);
  // Bind the mocked tx memo to challenge a so a settles and b cannot reuse sig2
  lastIssuedMemo = a.memo;
  const both = await Promise.all([
    q.settleOnchain({ mode: "onchain", challengeId: a.challengeId, txSignature: sig2 }),
    q.settleOnchain({ mode: "onchain", challengeId: b.challengeId, txSignature: sig2 }),
  ]);
  assert.equal(both.filter((r) => r.ok).length, 1, JSON.stringify(both));
  assert.ok(calls > 0);
});

test("hardening: on-chain settlement and tx-hash replay protection survive restart", async () => {
  const db = path.join(tmp, "onchain-restart.db");
  const port = 34703;
  // Use a local mock RPC server for Solana.
  const now = Math.floor(Date.now() / 1000);
  const sig = solSig(95);
  const rpc = http.createServer((req, res) => {
    let d = "";
    req.on("data", (c) => (d += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: solTx({ blockTime: now }) }));
    });
  });
  await new Promise((r) => rpc.listen(0, "127.0.0.1", r));
  const rpcPort = rpc.address().port;
  const start = async () => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "server/index.mjs"], {
      cwd: root, env: { ...process.env, PORT: String(port), CIPHDOCKS_PERSISTENT_DB_PATH: db, SOLANA_DEVNET_RPC_URL: "http://127.0.0.1:" + rpcPort }, stdio: "ignore",
    });
    for (let i = 0; i < 80; i++) {
      try { if ((await request(port, "GET", "/api/health")).status === 200) return child; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("no start");
  };
  let child = await start();
  try {
    const ch = json(await request(port, "POST", "/api/x402/challenge", { network: "solana:devnet", recipient: SOL_RECIPIENT, ttlSeconds: 600 })).challenge;
    lastIssuedMemo = ch.memo;
    const ok = json(await request(port, "POST", "/api/x402/settle", { mode: "onchain", challengeId: ch.challengeId, txSignature: sig }));
    assert.equal(ok.settlementMode, "onchain_verified", JSON.stringify(ok));
    await stopServer(child);
    child = await start();
    const replay = json(await request(port, "POST", "/api/x402/settle", { mode: "onchain", challenge: ch, txSignature: sig }));
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, "challenge_replayed");
    const ch2 = json(await request(port, "POST", "/api/x402/challenge", { network: "solana:devnet", recipient: SOL_RECIPIENT, ttlSeconds: 600 })).challenge;
    const reuse = json(await request(port, "POST", "/api/x402/settle", { mode: "onchain", challengeId: ch2.challengeId, txSignature: sig }));
    assert.equal(reuse.reason, "tx_hash_already_used");
    const fake = json(await request(port, "POST", "/api/x402/settle", { mode: "onchain", challengeId: ch2.challengeId, txSignature: "!!!" }));
    assert.equal(fake.reason, "invalid_tx_signature");
  } finally {
    await stopServer(child);
    rpc.close();
  }
});

test("hardening: pruning drops expired unsettled challenges but keeps settled replay records; capacity stays bounded", () => {
  const db = path.join(tmp, "prune.db");
  const store = openPhase2Store({ CIPHDOCKS_DB_PATH: db });
  const facilitator = { verify: () => ({ valid: false }), settle: () => ({ settled: false }) };
  const p2 = createPhase2({ facilitator, store, env: {} });
  const now = Math.floor(Date.now() / 1000);
  store.transaction((tx) => {
    tx.put("x402_challenges", "0x" + "aa".repeat(16), { challengeId: "0x" + "aa".repeat(16), expiresAt: now - 1000, state: "open" });
    tx.put("x402_challenges", "0x" + "bb".repeat(16), { challengeId: "0x" + "bb".repeat(16), expiresAt: now - 1000, state: "settled" });
    tx.put("x402_challenges", "0x" + "cc".repeat(16), { challengeId: "0x" + "cc".repeat(16), expiresAt: now - 30 * 24 * 3600, state: "settled" });
  });
  p2.issueChallenge({ network: "solana:devnet" }, );
  store.read((tx) => {
    assert.equal(tx.get("x402_challenges", "0x" + "aa".repeat(16)), undefined, "expired open pruned");
    assert.ok(tx.get("x402_challenges", "0x" + "bb".repeat(16)), "recently settled kept for replay protection");
    assert.equal(tx.get("x402_challenges", "0x" + "cc".repeat(16)), undefined, "settled beyond retention pruned");
  });
});
