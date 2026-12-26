import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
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
    env: { ...process.env, PORT: String(PORT), NODE_ENV: "production" },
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
  assert.deepEqual(h.chains, ["base-sepolia", "stellar-testnet"]);

  const dep = await request("GET", "/api/deployments");
  assert.equal(dep.status, 200);
  const d = JSON.parse(dep.body);
  assert.equal(d.stellarTestnet.contracts["ciphdocks-auction"].contractId, "CAMKZ2KCGEAS4TQAWSDDQ5RULXMT57IGV55EPVNF44U343DW5DEVKOKW");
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
    nonce: "0x" + "ab".repeat(32),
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
