import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import {
  NETWORKS,
  signBaseEip3009Payment,
} from "../packages/x402-facilitator/src/index.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 34567;

function request(method, urlPath, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: PORT,
      method,
      path: urlPath,
      headers: headers || {},
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await request("GET", "/api/health");
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
}

let child;

test.before(async () => {
  const dist = path.join(root, "packages/web/dist/index.html");
  if (!fs.existsSync(dist)) {
    throw new Error("packages/web/dist missing; build web first");
  }
  child = spawn(process.execPath, ["--experimental-strip-types", "server/index.mjs"], {
    cwd: root,
    env: { ...process.env, CIPHDOCKS_DB_PATH: path.join(root, "data", "test-" + PORT + ".sqlite"), PORT: String(PORT), NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => process.stderr.write(d));
  await waitForHealth();
});

test.after(() => {
  if (child && !child.killed) child.kill("SIGTERM");
});

test("root serves the CiphDocks app with security headers", async () => {
  const res = await request("GET", "/");
  assert.equal(res.status, 200);
  assert.match(res.body, /CiphDocks/);
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["x-frame-options"], "DENY");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
});

test("health and deployments and supported return 200", async () => {
  const health = await request("GET", "/api/health");
  assert.equal(health.status, 200);
  const h = JSON.parse(health.body);
  assert.equal(h.ok, true);
  assert.equal(h.service, "ciphdocks");
  assert.deepEqual(h.chains, ["base-sepolia", "stellar-testnet", "solana-devnet"]);

  const dep = await request("GET", "/api/deployments");
  assert.equal(dep.status, 200);
  const d = JSON.parse(dep.body);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-auction"].contractId, "CBCL5ABT564UTNO4U6WWORJCEY3XQ5XJ3NFGFUM5TZTN4UJYKOYLP75A");
  assert.equal(d.stellarTestnet.contracts["ciphdocks-mldsa-account"].contractId, "CCGVDDDDKBTNCN5MLBT27KISMUQSBPHYD4XBATHTK2SGMGCVEZMBNABX");
  assert.equal(JSON.stringify(d).includes("PRIVATE"), false);

  const sup = await request("GET", "/api/x402/supported");
  assert.equal(sup.status, 200);
  const s = JSON.parse(sup.body);
  const networks = s.kinds.map((k) => k.network);
  assert.ok(networks.includes("eip155:84532"));
  assert.ok(networks.includes("stellar:testnet"));
});

test("path traversal cannot read files outside the web dist", async () => {
  const attempts = [
    "/../package.json",
    "/../../package.json",
    "/assets/../../package.json",
    "/%2e%2e/package.json",
    "/%2e%2e/%2e%2e/package.json",
    "/..%2fpackage.json",
    "/%2e%2e%2f.env.testnet",
    "/..%2f.env.testnet",
    "/assets/%2e%2e/%2e%2e/.env.testnet",
  ];
  for (const p of attempts) {
    const res = await request("GET", p);
    assert.notEqual(res.status, 200, p + " status " + res.status);
    assert.equal(res.body.includes("\"packageManager\""), false, p);
    assert.equal(res.body.includes("BEGIN"), false, p);
    assert.equal(res.body.toLowerCase().includes("private_key"), false, p);
  }
});

test("oversized JSON body is rejected", async () => {
  const big = JSON.stringify({ payment: { pad: "a".repeat(40_000) }, requirements: {} });
  const res = await request("POST", "/api/x402/verify", {
    body: big,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(big)) },
  });
  assert.equal(res.status, 413);
  assert.equal(JSON.parse(res.body).error, "payload_too_large");
});

test("verify and settle use facilitator logic and reject replay", async () => {
  const payer = new ethers.Wallet("0x" + "22".repeat(32));
  const recipient = new ethers.Wallet("0x" + "44".repeat(32)).address;
  const now = Math.floor(Date.now() / 1000);
  const payment = await signBaseEip3009Payment(payer, "eip155:84532", {
    from: payer.address,
    to: recipient,
    value: "1000000",
    validAfter: now - 30,
    validBefore: now + 300,
    nonce: "0x" + randomBytes(32).toString("hex"),
  });
  const requirements = {
    scheme: "exact",
    network: "eip155:84532",
    asset: NETWORKS["eip155:84532"].usdcAsset,
    payTo: recipient,
    maxAmountRequired: "1000000",
    resource: "/api/scout/launch-scan",
  };
  const payload = JSON.stringify({ paymentPayload: payment, paymentRequirements: requirements });
  const headers = { "content-type": "application/json" };

  const verified = await request("POST", "/api/x402/verify", { body: payload, headers });
  assert.equal(verified.status, 200);
  assert.equal(JSON.parse(verified.body).valid, true);

  const settled = await request("POST", "/api/x402/settle", { body: payload, headers });
  assert.equal(settled.status, 200);
  const s = JSON.parse(settled.body);
  assert.equal(s.settled, true);
  assert.equal(typeof s.amount, "string");

  const replay = await request("POST", "/api/x402/settle", { body: payload, headers });
  assert.equal(replay.status, 200);
  assert.equal(JSON.parse(replay.body).settled, false);
  assert.equal(JSON.parse(replay.body).reason, "nonce_replayed");
});

test("errors do not leak stack traces", async () => {
  const res = await request("POST", "/api/x402/verify", {
    body: "{",
    headers: { "content-type": "application/json" },
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.includes("at "), false);
  assert.equal(res.body.includes("stack"), false);
});

// ---------------------------------------------------------------------------
// POST /api/commit
// ---------------------------------------------------------------------------
import { computeCommitment } from "../packages/prover/src/index.ts";
import { stellarAddressBinding } from "./commit.mjs";

const STELLAR_ESCROW = "CBCL5ABT564UTNO4U6WWORJCEY3XQ5XJ3NFGFUM5TZTN4UJYKOYLP75A";
const STELLAR_USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const STELLAR_BIDDER = "GAEJS2HNZSTCZO6EKZB7SW2XBHXYYCBRJRHTFIGLCUWM7OZQYUINSNL7";
const EVM_BIDDER = "0x4C29d58Ab6f62aE5F8037EF820a2557A8B130123";
const SALT = "123456789012345678901234567890";

function commit(body, headers = { "content-type": "application/json" }) {
  return request("POST", "/api/commit", {
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });
}

const stellarReq = {
  chainId: 2001,
  auctionId: "1",
  bidder: STELLAR_BIDDER,
  bidAmount: "250000000",
  maxBudget: "10000000000",
  salt: SALT,
};

test("deployments expose the Circle USDC SAC-wired Stellar escrow", async () => {
  const dep = await request("GET", "/api/deployments");
  const d = JSON.parse(dep.body);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-auction"].contractId, STELLAR_ESCROW);
  assert.equal(d.stellarTestnet.usdcSac, STELLAR_USDC_SAC);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-auction"].constructor.usdc, STELLAR_USDC_SAC);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-mldsa-account"].contractId, "CCGVDDDDKBTNCN5MLBT27KISMUQSBPHYD4XBATHTK2SGMGCVEZMBNABX");
});

test("commit returns the real Poseidon commitment bound to the live Stellar escrow", async () => {
  const res = await commit(stellarReq);
  assert.equal(res.status, 200, res.body);
  const j = JSON.parse(res.body);
  const expected = await computeCommitment(
    {
      chainId: 2001n,
      contractId: stellarAddressBinding(STELLAR_ESCROW),
      auctionId: 1n,
      maxBudget: 10000000000n,
      bidderHash: stellarAddressBinding(STELLAR_BIDDER),
    },
    { bidAmount: 250000000n, salt: BigInt(SALT) },
  );
  assert.equal(j.commitment, expected.toString());
  assert.equal(j.verified, true);
  assert.equal(j.chainId, 2001);
  assert.equal(j.auctionContract, STELLAR_ESCROW);
  assert.equal(j.usdcSac, STELLAR_USDC_SAC);
  assert.equal(j.publicSignals.length, 6);
  assert.equal(j.publicSignals[0], j.commitment);
  assert.equal(j.publicSignals[2], stellarAddressBinding(STELLAR_ESCROW).toString());
  assert.match(j.nullifier, /^[0-9]+$/);
  assert.notEqual(j.nullifier, j.commitment);
  // Never echo the salt or the secret bid amount.
  assert.equal(res.body.includes(SALT), false);
  assert.equal(Object.prototype.hasOwnProperty.call(j, "salt"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(j, "bidAmount"), false);
  assert.equal(res.headers["cache-control"], "no-store");
});

test("commit is deterministic and nullifier hides the bid amount", async () => {
  const a = JSON.parse((await commit(stellarReq)).body);
  const b = JSON.parse((await commit(stellarReq)).body);
  assert.equal(a.commitment, b.commitment);
  assert.equal(a.nullifier, b.nullifier);
  const c = JSON.parse((await commit({ ...stellarReq, bidAmount: "260000000" })).body);
  assert.notEqual(a.commitment, c.commitment);
  assert.equal(a.nullifier, c.nullifier);
});

test("cross-chain replay: same bid on Base Sepolia yields a different commitment", async () => {
  const s = JSON.parse((await commit(stellarReq)).body);
  const evmRes = await commit({ ...stellarReq, chainId: 84532, bidder: EVM_BIDDER });
  assert.equal(evmRes.status, 200, evmRes.body);
  const e = JSON.parse(evmRes.body);
  assert.notEqual(s.commitment, e.commitment);
  assert.notEqual(s.nullifier, e.nullifier);
  assert.equal(e.chainId, 84532);
  assert.equal(e.publicSignals[1], "84532");
  assert.equal(e.publicSignals[5], BigInt(EVM_BIDDER).toString());
  // Address family must match the chain.
  assert.equal((await commit({ ...stellarReq, bidder: EVM_BIDDER })).status, 400);
  assert.equal((await commit({ ...stellarReq, chainId: 84532 })).status, 400);
});

test("commit rejects invalid bid ranges", async () => {
  const cases = [
    [{ bidAmount: "10000000001" }, "bid_exceeds_max_budget"],
    [{ bidAmount: "0" }, "bid_amount_not_positive"],
    [{ bidAmount: 0 }, "bid_amount_not_positive"],
    [{ bidAmount: "-5" }, "invalid_bid_amount"],
    [{ maxBudget: "0", bidAmount: "0" }, "bid_amount_not_positive"],
    [{ bidAmount: "18446744073709551616" }, "invalid_bid_amount"],
    [{ bidAmount: "1e3" }, "invalid_bid_amount"],
    [{ bidAmount: "01" }, "invalid_bid_amount"],
    [{ bidAmount: 1.5 }, "invalid_bid_amount"],
    [{ bidAmount: "0x10" }, "invalid_bid_amount"],
    [{ salt: "0" }, "weak_salt"],
    [{ salt: (1n << 248n).toString() }, "invalid_salt"],
    [{ auctionId: "0" }, "invalid_auction_id"],
    [{ chainId: 1 }, "unsupported_chain"],
    [{ chainId: "2001 " }, "invalid_chain_id"],
  ];
  for (const [patch, code] of cases) {
    const res = await commit({ ...stellarReq, ...patch });
    assert.equal(res.status, 400, JSON.stringify(patch) + " " + res.body);
    assert.equal(JSON.parse(res.body).error, code, JSON.stringify(patch));
  }
});

test("commit rejects malformed types, unknown fields and prototype keys", async () => {
  const bad = [
    [{ ...stellarReq, bidAmount: null }, "invalid_bid_amount"],
    [{ ...stellarReq, bidAmount: ["5"] }, "invalid_bid_amount"],
    [{ ...stellarReq, bidAmount: { valueOf: 5 } }, "invalid_bid_amount"],
    [{ ...stellarReq, bidAmount: true }, "invalid_bid_amount"],
    [{ ...stellarReq, bidder: 123 }, "invalid_bidder"],
    [{ ...stellarReq, chainId: null }, "invalid_chain_id"],
    [{ ...stellarReq, extra: 1 }, "unknown_field"],
  ];
  for (const [body, code] of bad) {
    const res = await commit(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(JSON.parse(res.body).error, code);
  }
  for (const raw of ["[]", "null", "\"str\"", "5", "{", '{"__proto__": {"polluted": true}, "chainId": 2001}']) {
    const res = await commit(raw);
    assert.equal(res.status, 400, raw + " " + res.body);
  }
  const proto = await commit('{"__proto__": {"polluted": true}, "chainId": 2001}');
  assert.equal(JSON.parse(proto.body).error, "unknown_field");
  assert.equal({}.polluted, undefined);
  const missing = { ...stellarReq };
  delete missing.salt;
  assert.equal(JSON.parse((await commit(missing)).body).error, "missing_salt");
});

test("commit rejects XSS / injection strings without reflecting them", async () => {
  const payloads = [
    "<script>alert(1)</script>",
    "\"><img src=x onerror=alert(1)>",
    "javascript:alert(1)",
    "' OR '1'='1",
    "${7*7}",
    "GAEJS2HNZSTCZO6EKZB7SW2XBHXYYCBRJRHTFIGLCUWM7OZQYUINSNL7\u0000",
  ];
  for (const p of payloads) {
    for (const field of ["bidder", "bidAmount", "salt", "auctionId"]) {
      const res = await commit({ ...stellarReq, [field]: p });
      assert.equal(res.status, 400, field + " " + p);
      assert.equal(res.body.includes("<"), false);
      assert.equal(res.body.includes(p), false);
      assert.match(res.headers["content-type"], /application\/json/);
    }
  }
  // Bad Stellar checksum.
  const badChecksum = STELLAR_BIDDER.slice(0, 55) + (STELLAR_BIDDER[55] === "A" ? "B" : "A");
  assert.equal(JSON.parse((await commit({ ...stellarReq, bidder: badChecksum })).body).error, "invalid_bidder");
});

test("commit enforces body size, content type and method", async () => {
  const big = JSON.stringify({ ...stellarReq, pad: "a".repeat(5000) });
  const tooBig = await request("POST", "/api/commit", {
    body: big,
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(big)) },
  });
  assert.equal(tooBig.status, 413);

  const chunked = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, method: "POST", path: "/api/commit", headers: { "content-type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", () => resolve({ status: 413, body: "" }));
    req.write(JSON.stringify({ ...stellarReq, pad: "b".repeat(3000) }));
    req.write(" ".repeat(3000));
    req.end();
  });
  assert.equal(chunked.status, 413);

  const wrongType = await commit(stellarReq, { "content-type": "text/plain" });
  assert.equal(wrongType.status, 415);

  const get = await request("GET", "/api/commit");
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");
});

// ---------------------------------------------------------------------------
// Solana Devnet (chainId 900)
// ---------------------------------------------------------------------------
import { decodeSolanaPubkey, solanaBinding } from "./commit.mjs";
import { buildPoseidon as buildPoseidonForSolana } from "circomlibjs";

const SOLANA_BIDDER = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SOLANA_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const solanaReq = {
  chainId: 900,
  auctionId: "1",
  bidder: SOLANA_BIDDER,
  bidAmount: "25000000",
  maxBudget: "100000000",
  salt: SALT,
};

test("deployments expose the Solana Devnet record and Circle Devnet USDC mint", async () => {
  const dep = await request("GET", "/api/deployments");
  assert.equal(dep.status, 200);
  const d = JSON.parse(dep.body);
  assert.equal(d.solanaDevnet.chainId, 900);
  assert.equal(d.solanaDevnet.usdcMint, SOLANA_USDC_MINT);
  assert.ok(["deployed", "local-verified-ready-for-devnet"].includes(d.solanaDevnet.status));
});

test("Solana Devnet record is deployed with the live program ID and explorer link", async () => {
  const dep = await request("GET", "/api/deployments");
  const d = JSON.parse(dep.body).solanaDevnet;
  assert.equal(d.status, "deployed");
  assert.equal(d.programId, "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm");
  assert.ok(decodeSolanaPubkey(d.programId));
  assert.equal(d.explorer, "https://explorer.solana.com/address/8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm?cluster=devnet");
  assert.equal(d.artifact.sha256, d.onchainVerification.onchainSha256);
  const c = JSON.parse((await commit(solanaReq)).body);
  assert.equal(c.contractDeployed, true);
  assert.equal(c.auctionContract, d.programId);
  const binding = solanaBinding("ciphdocks-solana-program-v1", decodeSolanaPubkey(d.programId));
  assert.notEqual(binding, 0n);
  assert.equal(c.publicSignals[2], binding.toString());
});

test("commit returns the domain-bound Poseidon commitment for Solana Devnet", async () => {
  const res = await commit(solanaReq);
  assert.equal(res.status, 200, res.body);
  const j = JSON.parse(res.body);
  assert.equal(j.chainId, 900);
  assert.equal(j.network, "solana:devnet");
  assert.equal(j.usdcMint, SOLANA_USDC_MINT);
  assert.equal(j.verified, true);
  assert.equal(j.proofGenerated, false);
  assert.equal(j.publicSignals[1], "900");
  const bidderHash = solanaBinding("ciphdocks-solana-bidder-v1", decodeSolanaPubkey(SOLANA_BIDDER));
  assert.equal(j.publicSignals[5], bidderHash.toString());
  const poseidon = await buildPoseidonForSolana();
  const expected = BigInt(poseidon.F.toString(poseidon([
    900n,
    BigInt(j.publicSignals[2]),
    1n,
    bidderHash,
    25000000n,
    BigInt(SALT),
  ])));
  assert.equal(j.commitment, expected.toString());
  assert.equal(res.body.includes(SALT), false);
  const again = JSON.parse((await commit(solanaReq)).body);
  assert.equal(again.commitment, j.commitment);
});

test("commit rejects invalid Solana Base58 / length pubkeys", async () => {
  const bad = [
    "0OIl" + SOLANA_BIDDER.slice(4), // characters outside the Base58 alphabet
    SOLANA_BIDDER.slice(0, 31), // too short
    SOLANA_BIDDER + "1", // decodes to more than 32 bytes
    "1" + SOLANA_BIDDER, // leading zero byte -> 33 bytes
    "11111111111111111111111111111111", // all-zero system program id
    "0x4C29d58Ab6f62aE5F8037EF820a2557A8B130123",
    STELLAR_BIDDER,
    " " + SOLANA_BIDDER,
    "<script>alert(1)</script>",
  ];
  for (const bidder of bad) {
    const res = await commit({ ...solanaReq, bidder });
    assert.equal(res.status, 400, bidder + " " + res.body);
    assert.equal(JSON.parse(res.body).error, "invalid_bidder", bidder);
    assert.equal(res.body.includes("<script>"), false);
  }
  for (const bidder of [123, null, {}, [SOLANA_BIDDER]]) {
    const res = await commit({ ...solanaReq, bidder });
    assert.equal(res.status, 400);
  }
});

test("cross-chain replay: Solana commitment differs from Stellar and Base for the same bid", async () => {
  const sol = JSON.parse((await commit(solanaReq)).body);
  const stel = JSON.parse((await commit({ ...solanaReq, chainId: 2001, bidder: STELLAR_BIDDER })).body);
  const base = JSON.parse((await commit({ ...solanaReq, chainId: 84532, bidder: EVM_BIDDER })).body);
  assert.notEqual(sol.commitment, stel.commitment);
  assert.notEqual(sol.commitment, base.commitment);
  assert.notEqual(sol.nullifier, stel.nullifier);
  assert.notEqual(sol.nullifier, base.nullifier);
  // Solana bidder cannot be replayed onto other chains and vice versa.
  assert.equal((await commit({ ...solanaReq, chainId: 2001 })).status, 400);
  assert.equal((await commit({ ...solanaReq, chainId: 84532 })).status, 400);
  assert.equal((await commit({ ...solanaReq, bidder: STELLAR_BIDDER })).status, 400);
  assert.equal((await commit({ ...solanaReq, bidder: EVM_BIDDER })).status, 400);
  // Different auction id changes the commitment.
  const other = JSON.parse((await commit({ ...solanaReq, auctionId: "2" })).body);
  assert.notEqual(sol.commitment, other.commitment);
});

test("Solana commit rejects bid > maxBudget and other invalid ranges", async () => {
  const cases = [
    [{ bidAmount: "100000001" }, "bid_exceeds_max_budget"],
    [{ bidAmount: "0" }, "bid_amount_not_positive"],
    [{ bidAmount: "-1" }, "invalid_bid_amount"],
    [{ maxBudget: "0" }, "invalid_max_budget"],
    [{ salt: "0" }, "weak_salt"],
    [{ auctionId: "0" }, "invalid_auction_id"],
  ];
  for (const [patch, code] of cases) {
    const res = await commit({ ...solanaReq, ...patch });
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.equal(JSON.parse(res.body).error, code, JSON.stringify(patch));
  }
  const ok = await commit({ ...solanaReq, bidAmount: "100000000" });
  assert.equal(ok.status, 200);
});
