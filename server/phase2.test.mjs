import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 34568;


import { ethers } from "ethers";
import { buildAuthMessage, hashAuthPayload } from "./wallet-auth.mjs";

const founderWallet = ethers.Wallet.createRandom();
const agent1Wallet = ethers.Wallet.createRandom();
const agent2Wallet = ethers.Wallet.createRandom();
let authNonceSeq = 1;

async function signBody(wallet, action, payload = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = "testnonce_" + String(authNonceSeq++).padStart(8, "0");
  const walletId = "base:" + wallet.address.toLowerCase();
  const bodySha256 = hashAuthPayload(payload);
  const message = buildAuthMessage({ action, wallet: walletId, timestamp, nonce, bodySha256 });
  const signature = await wallet.signMessage(message);
  return { ...payload, auth: { chain: "base", address: wallet.address, signature, timestamp, nonce } };
}

async function authHeaderFor(wallet, action) {
  const signed = await signBody(wallet, action, {});
  return { "x-ciphdocks-auth": JSON.stringify(signed.auth) };
}

function request(method, urlPath, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const headers = { ...(payload == null ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }), ...extraHeaders };
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path: urlPath, headers }, (res) => {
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

let child;
test.before(async () => {
  child = spawn(process.execPath, ["--experimental-strip-types", "server/index.mjs"], {
    cwd: root, env: { ...process.env, CIPHDOCKS_DB_PATH: path.join(root, "data", "test-" + PORT + ".sqlite"), PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await request("GET", "/api/health")).status === 200) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
test.after(() => { if (child && !child.killed) child.kill("SIGTERM"); });

test("phase2: GET endpoints and root UI load", async () => {
  const h = await request("GET", "/api/x402/health");
  assert.equal(h.status, 200);
  const nets = json(h).networks.map((n) => n.network);
  assert.deepEqual(nets, ["eip155:84532", "stellar:testnet", "solana:devnet"]);
  assert.equal(json(h).networks.find((n) => n.network === "solana:devnet").programId, "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm");
  assert.equal(json(h).adminWithdrawal, false);
  assert.equal((await request("GET", "/api/launch-packs")).status, 200);
  assert.equal((await request("GET", "/api/scouts")).status, 200);
  assert.equal((await request("POST", "/api/launch-packs/commit", {})).status >= 400, true);
  assert.equal((await request("GET", "/api/scouts/run")).status, 405);
  const rootRes = await request("GET", "/");
  assert.equal(rootRes.status, 200);
});

test("phase2: 402 challenge issue, verify, settle, replay and tamper rejection", async () => {
  for (const network of ["eip155:84532", "stellar:testnet", "solana:devnet"]) {
    const c = await request("POST", "/api/x402/challenge", { network, maxAmountMicroUsdc: "250000" });
    assert.equal(c.status, 402, network);
    assert.equal(json(c).challenge.network, network);
    const d = json(await request("POST", "/api/x402/demo", { network }));
    assert.equal(d.verify.valid, true, network);
    assert.equal(d.settle.settled, true, network);
    assert.equal(d.replayRejected.rejected, true, network);
    assert.equal(d.tamperedChallengeRejected.rejected, true, network);
  }
  assert.equal((await request("POST", "/api/x402/challenge", { network: "eip155:1" })).status, 400);
  assert.equal(json(await request("POST", "/api/x402/challenge", { maxAmountMicroUsdc: "-1" })).error, "invalid_amount");
  assert.equal(json(await request("POST", "/api/x402/challenge", { maxAmountMicroUsdc: "0" })).error, "invalid_amount");
});

test("phase2: challenge-bound verify/settle via /api/x402/verify and /settle", async () => {
  const ch = json(await request("POST", "/api/x402/challenge", { network: "stellar:testnet" })).challenge;
  const unknown = await request("POST", "/api/x402/settle", { challengeId: "0x" + "00".repeat(16), payment: { x: 1 } });
  assert.equal(json(unknown).reason, "unknown_challenge");
  const tampered = await request("POST", "/api/x402/verify", { challenge: { ...ch, maxAmountMicroUsdc: "1" }, payment: { x: 1 } });
  assert.equal(json(tampered).reason, "challenge_tampered");
  const badPay = await request("POST", "/api/x402/settle", { challenge: ch, payment: { x402Version: 2 } });
  assert.equal(json(badPay).ok, false);
});

test("phase2: launch pack API lifecycle and adversarial rejections", async () => {
  // Unauthenticated creation must be rejected with 401
  const unauth = await request("POST", "/api/launch-packs", { chainId: 900, kind: "audit", maxBudgetMicroUsdc: "150000000" });
  assert.equal(unauth.status, 401);
  assert.equal(json(unauth).error, "wallet_auth_required");
  const ag1Id = "base:" + agent1Wallet.address.toLowerCase();

  const created = await request("POST", "/api/launch-packs", await signBody(founderWallet, "launch_pack.create", { chainId: 900, kind: "audit", maxBudgetMicroUsdc: "150000000", commitWindowSeconds: 1, revealWindowSeconds: 1 }));
  assert.equal(created.status, 200);
  const a = json(created);
  assert.match(a.auctionId, /^lp_[0-9a-f]{16}$/);
  const commit = await request("POST", "/api/launch-packs/commit", await signBody(agent1Wallet, "launch_pack.commit", { chainId: 900, auctionId: a.auctionId, commitment: "0x" + "ab".repeat(32) }));
  assert.equal(commit.status, 200);
  const wrongChain = await request("POST", "/api/launch-packs/commit", await signBody(agent2Wallet, "launch_pack.commit", { chainId: 2001, auctionId: a.auctionId, commitment: "0x" + "ac".repeat(32) }));
  assert.equal(json(wrongChain).error, "chain_mismatch");
  const dup = await request("POST", "/api/launch-packs/commit", await signBody(agent1Wallet, "launch_pack.commit", { chainId: 900, auctionId: a.auctionId, commitment: "0x" + "ad".repeat(32) }));
  assert.equal(json(dup).error, "duplicate_commit");
  const early = await request("POST", "/api/launch-packs/settle", await signBody(founderWallet, "launch_pack.settle", { chainId: 900, auctionId: a.auctionId }));
  assert.equal(json(early).error, "reveal_window_open");
  const admin = await request("POST", "/api/launch-packs/settle", await signBody(founderWallet, "launch_pack.settle", { chainId: 900, auctionId: a.auctionId, winnerAgentId: ag1Id }));
  assert.equal(admin.status, 403);
  await new Promise((r) => setTimeout(r, 2300));
  const late = await request("POST", "/api/launch-packs/reveal", await signBody(agent1Wallet, "launch_pack.reveal", { chainId: 900, auctionId: a.auctionId, bidMicroUsdc: "1", salt: "salt-aaaaaaaaaaaaaaaa" }));
  assert.equal(json(late).error, "reveal_window_closed");
  const s = json(await request("POST", "/api/launch-packs/settle", await signBody(founderWallet, "launch_pack.settle", { chainId: 900, auctionId: a.auctionId })));
  assert.equal(s.winnerAgentId, null);
  assert.equal(s.refunds[0].amountMicroUsdc, "150000000");
  const again = await request("POST", "/api/launch-packs/settle", await signBody(founderWallet, "launch_pack.settle", { chainId: 900, auctionId: a.auctionId }));
  assert.equal(json(again).error, "already_settled");
  const bad = await request("POST", "/api/launch-packs", await signBody(founderWallet, "launch_pack.create", { chainId: 900, kind: "audit", maxBudgetMicroUsdc: "-150000000" }));
  assert.equal(json(bad).error, "invalid_budget");
  const unknown = await request("POST", "/api/launch-packs", await signBody(founderWallet, "launch_pack.create", { chainId: 900, kind: "audit", maxBudgetMicroUsdc: "5", admin: true }));
  assert.equal(json(unknown).error, "unknown_field");
  const list = json(await request("GET", "/api/launch-packs", undefined, await authHeaderFor(founderWallet, "launch_pack.list")));
  assert.ok(list.auctions.some((x) => x.auctionId === a.auctionId));

  const demo = json(await request("POST", "/api/launch-packs/demo", { kind: "full-launch", maxBudgetMicroUsdc: "500000000" }));
  assert.equal(demo.settlement.winnerAgentId, "agent-bravo");
  assert.equal(demo.adminOverrideRejected.rejected, true);
  assert.equal(demo.doubleSettleRejected.rejected, true);
});

test("phase2: scout API enforces bounds, caps, and x402 runs", async () => {
  for (const b of ["4990000", "20010000", "-5000000", "0"]) {
    const r = await request("POST", "/api/scouts/create", await signBody(founderWallet, "scout.create", { budgetMicroUsdc: b }));
    assert.equal(r.status, 400, b);
  }
  assert.equal(json(await request("POST", "/api/scouts/create", await signBody(founderWallet, "scout.create", { budgetMicroUsdc: "10000000", dailyCapMicroUsdc: "10000001" }))).error, "invalid_cap");
  assert.equal(json(await request("POST", "/api/scouts/create", await signBody(founderWallet, "scout.create", { budgetMicroUsdc: "10000000", perCallCapMicroUsdc: "6000000" }))).error, "invalid_cap");
  for (const network of ["eip155:84532", "stellar:testnet", "solana:devnet"]) {
    const s = json(await request("POST", "/api/scouts/create", await signBody(founderWallet, "scout.create", { budgetMicroUsdc: "10000000", perCallCapMicroUsdc: "1000000", dailyCapMicroUsdc: "2000000", network })));
    assert.ok(s.scoutId, network);
    const run = await request("POST", "/api/scouts/run", await signBody(founderWallet, "scout.run", { scoutId: s.scoutId, costMicroUsdc: "1000000" }));
    assert.equal(run.status, 200, network + run.body);
    assert.equal(json(run).scout.spentMicroUsdc, "1000000");
    // Another wallet cannot run this owner's scout
    const hijack = await request("POST", "/api/scouts/run", await signBody(agent1Wallet, "scout.run", { scoutId: s.scoutId, costMicroUsdc: "1000000" }));
    assert.equal(hijack.status, 403);
    const over = await request("POST", "/api/scouts/run", await signBody(founderWallet, "scout.run", { scoutId: s.scoutId, costMicroUsdc: "1000001" }));
    assert.equal(json(over).error, "per_call_cap_exceeded");
    for (const bad of ["-5", "0", "1.5"]) {
      assert.equal(json(await request("POST", "/api/scouts/run", await signBody(founderWallet, "scout.run", { scoutId: s.scoutId, costMicroUsdc: bad }))).error, "invalid_cost", bad);
    }
    // concurrent runs: daily cap 2 USDC, 1 already spent -> at most 1 more succeeds
    const signedBatch = await Promise.all(Array.from({ length: 6 }, () => signBody(founderWallet, "scout.run", { scoutId: s.scoutId, costMicroUsdc: "1000000" })));
    const rs = await Promise.all(signedBatch.map((b) => request("POST", "/api/scouts/run", b)));
    assert.equal(rs.filter((r) => r.status === 200).length, 1, network);
    const list = json(await request("GET", "/api/scouts", undefined, await authHeaderFor(founderWallet, "scout.list"))).scouts.find((x) => x.scoutId === s.scoutId);
    assert.equal(list.spentMicroUsdc, "2000000");
    // Unauthenticated GET /api/scouts does not leak private scouts
    assert.equal(json(await request("GET", "/api/scouts")).scouts.length, 0);
    const exhausted = await request("POST", "/api/scouts/run", await signBody(founderWallet, "scout.run", { scoutId: s.scoutId, costMicroUsdc: "1000000" }));
    assert.equal(json(exhausted).error, "daily_cap_exceeded");
  }
  assert.equal((await request("POST", "/api/scouts/run", await signBody(founderWallet, "scout.run", { scoutId: "sc_0000000000000000" }))).status, 404);
});

test("phase2: responses never leak secrets or stack traces", async () => {
  const r = await request("POST", "/api/scouts/create", "{bad");
  assert.equal(r.status, 400);
  assert.equal(r.body.includes("at "), false);
  const all = (await request("GET", "/api/scouts")).body + (await request("GET", "/api/x402/health")).body;
  assert.equal(/privateKey|PRIVATE KEY/.test(all), false);
});
