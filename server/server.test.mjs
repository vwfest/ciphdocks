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
    env: { ...process.env, CIPHDOCKS_PERSISTENT_DB_PATH: path.join(root, "data", "test-" + PORT + ".sqlite"), PORT: String(PORT), NODE_ENV: "production" },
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
// POST /api/commit (public-only verification) + browser-side commitment tests
// ---------------------------------------------------------------------------
import { computeCommitment } from "../packages/prover/src/index.ts";
import { stellarAddressBinding, decodeSolanaPubkey, solanaBinding } from "./commit.mjs";
import { buildBrowserCommitment, BrowserCommitError } from "../packages/web/src/zk/commitment.ts";

const STELLAR_ESCROW = "CBCL5ABT564UTNO4U6WWORJCEY3XQ5XJ3NFGFUM5TZTN4UJYKOYLP75A";
const STELLAR_USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const STELLAR_BIDDER = "GAEJS2HNZSTCZO6EKZB7SW2XBHXYYCBRJRHTFIGLCUWM7OZQYUINSNL7";
const EVM_BIDDER = "0x4C29d58Ab6f62aE5F8037EF820a2557A8B130123";
const SOLANA_BIDDER = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SALT = "123456789012345678901234567890";

const DEPLOYMENTS = {
  stellarTestnet: JSON.parse(fs.readFileSync(path.join(root, "deployments/stellar-testnet.json"), "utf8")),
  baseSepolia: JSON.parse(fs.readFileSync(path.join(root, "packages/web/src/deployments/base-sepolia.json"), "utf8")),
  solanaDevnet: JSON.parse(fs.readFileSync(path.join(root, "deployments/solana-devnet.json"), "utf8")),
};

function commit(body, headers = { "content-type": "application/json" }) {
  return request("POST", "/api/commit", {
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });
}

test("deployments expose the Circle USDC SAC-wired Stellar escrow and Solana Devnet record", async () => {
  const dep = await request("GET", "/api/deployments");
  const d = JSON.parse(dep.body);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-auction"].contractId, STELLAR_ESCROW);
  assert.equal(d.stellarTestnet.usdcSac, STELLAR_USDC_SAC);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-auction"].constructor.usdc, STELLAR_USDC_SAC);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-mldsa-account"].contractId, "CCGVDDDDKBTNCN5MLBT27KISMUQSBPHYD4XBATHTK2SGMGCVEZMBNABX");
  assert.equal(d.solanaDevnet.usdcMint, "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
  assert.equal(d.solanaDevnet.status, "deployed");
  assert.ok(decodeSolanaPubkey(d.solanaDevnet.programId));
});

test("POST /api/commit rejects plaintext bidAmount and secret salt", async () => {
  const res = await commit({
    chainId: 2001,
    auctionId: "1",
    bidder: STELLAR_BIDDER,
    bidAmount: "250000000",
    maxBudget: "10000000000",
    salt: SALT,
  });
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).error, "plaintext_bid_not_allowed");
  assert.equal(res.body.includes(SALT), false);
});

test("browser commitment builder computes exact BN254 Poseidon commitment locally for Stellar, Base, and Solana", async () => {
  const stellar = await buildBrowserCommitment({
    chainId: 2001,
    auctionId: "1",
    bidder: STELLAR_BIDDER,
    bidAmount: "250000000",
    maxBudget: "10000000000",
    salt: SALT,
    deployments: DEPLOYMENTS,
  });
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
  assert.equal(stellar.commitment, expected.toString());
  assert.equal(stellar.verified, true);
  assert.equal(stellar.computedLocally, true);
  assert.equal(stellar.testnetOnly, true);
  assert.equal(stellar.auctionContract, STELLAR_ESCROW);
  assert.equal(stellar.usdcSac, STELLAR_USDC_SAC);

  // Nullifier hides bidAmount (same salt + different bid => same nullifier, different commitment)
  const stellar2 = await buildBrowserCommitment({
    chainId: 2001,
    auctionId: "1",
    bidder: STELLAR_BIDDER,
    bidAmount: "260000000",
    maxBudget: "10000000000",
    salt: SALT,
    deployments: DEPLOYMENTS,
  });
  assert.notEqual(stellar.commitment, stellar2.commitment);
  assert.equal(stellar.nullifier, stellar2.nullifier);

  // Cross-chain replay: Base Sepolia & Solana Devnet yield distinct commitments
  const base = await buildBrowserCommitment({
    chainId: 84532,
    auctionId: "1",
    bidder: EVM_BIDDER,
    bidAmount: "250000000",
    maxBudget: "10000000000",
    salt: SALT,
    deployments: DEPLOYMENTS,
  });
  const solana = await buildBrowserCommitment({
    chainId: 900,
    auctionId: "1",
    bidder: SOLANA_BIDDER,
    bidAmount: "250000000",
    maxBudget: "10000000000",
    salt: SALT,
    deployments: DEPLOYMENTS,
  });
  assert.notEqual(base.commitment, stellar.commitment);
  assert.notEqual(solana.commitment, stellar.commitment);
  assert.notEqual(solana.commitment, base.commitment);
  assert.equal(solana.publicSignals[2], solanaBinding("ciphdocks-solana-program-v1", decodeSolanaPubkey(DEPLOYMENTS.solanaDevnet.programId)).toString());

  // Server POST /api/commit accepts public-only commitment verification without secrets
  const pubRes = await commit({
    chainId: 2001,
    auctionId: "1",
    bidder: STELLAR_BIDDER,
    maxBudget: "10000000000",
    commitment: stellar.commitment,
    nullifier: stellar.nullifier,
  });
  assert.equal(pubRes.status, 200, pubRes.body);
  const pubJson = JSON.parse(pubRes.body);
  assert.equal(pubJson.verified, true);
  assert.equal(pubJson.testnetOnly, true);
  assert.equal(pubJson.serverReceivedSecrets, false);
  assert.deepEqual(pubJson.publicSignals, stellar.publicSignals);
  assert.equal(pubRes.headers["cache-control"], "no-store");
});

test("ZK auctions strictly reject mainnet chain IDs on both browser and server", async () => {
  for (const mainnetId of [1, 8453, 101, 2000]) {
    await assert.rejects(
      () => buildBrowserCommitment({
        chainId: mainnetId,
        auctionId: "1",
        bidder: EVM_BIDDER,
        bidAmount: "1000",
        maxBudget: "10000",
        salt: SALT,
      }),
      (e) => e instanceof BrowserCommitError && e.code === "mainnet_zk_disabled",
    );
    const res = await commit({
      chainId: mainnetId,
      auctionId: "1",
      bidder: EVM_BIDDER,
      maxBudget: "10000",
      commitment: "123456",
      nullifier: "654321",
    });
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.body).error, "mainnet_zk_disabled");
  }
});

test("commit enforces body size, content type, method, and rejects XSS without reflection", async () => {
  const get = await request("GET", "/api/commit");
  assert.equal(get.status, 405);
  const wrongType = await commit("{}", { "content-type": "text/plain" });
  assert.equal(wrongType.status, 415);
  const bigPayload = JSON.stringify({ pad: "a".repeat(8192) });
  const big = await commit(bigPayload, { "content-type": "application/json", "content-length": String(Buffer.byteLength(bigPayload)) });
  assert.equal(big.status, 413);
  const xss = await commit({
    chainId: 2001,
    auctionId: "1",
    bidder: "<script>alert(1)</script>",
    maxBudget: "10000",
    commitment: "123456",
    nullifier: "654321",
  });
  assert.equal(xss.status, 400);
  assert.equal(xss.body.includes("<script>"), false);
});
