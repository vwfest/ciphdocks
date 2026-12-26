import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openPhase2Store } from "./db.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const url = (p) => pathToFileURL(path.join(root, p)).href;
const config = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ciphdocks-vercel-test-"));
const children = new Set();

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.VERCEL;
  delete env.CIPHDOCKS_DB_PATH;
  delete env.CIPHDOCKS_SWAP_RECEIPT_SECRET;
  delete env.PORT;
  return { ...env, ...extra };
}

function request(port, method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    let data;
    if (body !== undefined) {
      data = typeof body === "string" ? body : JSON.stringify(body);
      if (!h["content-type"]) h["content-type"] = "application/json";
      h["content-length"] = String(Buffer.byteLength(data));
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.setTimeout(10_000, () => req.destroy(new Error("request timeout")));
    req.end(data);
  });
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function start(args, env) {
  const child = spawn(process.execPath, ["--experimental-strip-types", ...args], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  for (let i = 0; i < 150; i++) {
    const m = output.match(/TEST_PORT=(\d+)|ciphdocks listening on \S+:(\d+)/);
    if (m) return { child, port: Number(m[1] || m[2]) };
    if (child.exitCode !== null) throw new Error("process exited: " + output);
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("process did not start: " + output);
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
  children.delete(child);
}

const fixture = path.join(temp, "vercel-fixture.mjs");
fs.writeFileSync(fixture, `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";

// Simulate Vercel's read-only deployment filesystem.
for (const name of ["mkdirSync", "openSync", "writeFileSync", "appendFileSync", "unlinkSync", "rmSync", "renameSync", "truncateSync"]) {
  const original = fs[name];
  fs[name] = function(file, ...args) {
    if (typeof file === "string") {
      const resolved = path.resolve(file);
      const readOnlyOpen = name === "openSync" && (args[0] === undefined || args[0] === "r");
      if (!readOnlyOpen && !resolved.startsWith("/tmp/") && resolved !== "/tmp") {
        throw Object.assign(new Error("EROFS: read-only file system, " + name), { code: "EROFS" });
      }
    }
    return original.call(this, file, ...args);
  };
}
syncBuiltinESMExports();
globalThis.fetch = async () => { throw new Error("unexpected outbound request in Vercel test"); };

const { default: handler } = await import(process.env.TEST_ENTRY);
const server = http.createServer(async (req, res) => {
  // Reproduce Vercel's helper behavior: buffer the body and restore the stream.
  if (req.headers["content-type"] !== undefined && req.method !== "GET" && req.method !== "HEAD") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const restored = new PassThrough();
    const on = restored.on.bind(restored);
    const originalOn = req.on.bind(req);
    req.read = restored.read.bind(restored);
    req.on = req.addListener = (name, cb) => name === "data" || name === "end" ? on(name, cb) : originalOn(name, cb);
    restored.end(Buffer.concat(chunks));
  }
  await handler(req, res);
});
server.listen(0, "127.0.0.1", () => console.log("TEST_PORT=" + server.address().port));
`);

let vercel;
test.before(async () => {
  assert.ok(fs.existsSync(path.join(root, "server/vercel-bundle.mjs")), "run pnpm build first");
  vercel = await start([fixture], cleanEnv({ VERCEL: "1", ENABLE_MAINNET_SWAP: "true", TEST_ENTRY: url("api/index.mjs") }));
});
test.after(async () => {
  for (const child of [...children]) await stop(child);
  fs.rmSync(temp, { recursive: true, force: true });
});

function rewritten(route, mode = "destination") {
  const q = route.indexOf("?");
  const pathname = q < 0 ? route : route.slice(0, q);
  const query = q < 0 ? "" : "&" + route.slice(q + 1);
  const captured = pathname.slice("/api/".length);
  return (mode === "destination" ? "/api/index" : pathname) + "?__ciphdocks_route=" + captured + query;
}

function assertSecurity(res) {
  for (const { key, value } of config.headers[0].headers) {
    assert.equal(res.headers[key.toLowerCase()], value, key);
  }
}

test("Vercel handler serves health and preserves API paths and query strings", async () => {
  for (const mode of ["direct", "original", "destination"]) {
    const route = (p) => mode === "direct" ? p : rewritten(p, mode);
    const health = await request(vercel.port, "GET", route("/api/health"));
    assert.equal(health.status, 200, health.text);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.service, "ciphdocks");
    assert.equal(health.headers["cache-control"], "no-store");
    assertSecurity(health);

    const tokens = await request(vercel.port, "GET", route("/api/swap/tokens?chain=solana"));
    assert.equal(tokens.status, 200, tokens.text);
    assert.ok(JSON.stringify(tokens.json).includes("SOL"));
    const badTokens = await request(vercel.port, "GET", route("/api/swap/tokens?chain=invalid"));
    assert.equal(badTokens.status, 400, badTokens.text);

    const quote = await request(vercel.port, "GET", route("/api/swap/quote?chain=solana&chain=base"));
    assert.equal(quote.status, 400, quote.text);
    assert.equal(quote.json.error, "duplicate_parameter");

    const balances = await request(vercel.port, "GET", route("/api/swap/balances"));
    assert.equal(balances.status, 400, balances.text);

    for (const p of ["/api/deployments", "/api/x402/supported", "/api/x402/health", "/api/launch-packs", "/api/scouts"]) {
      const res = await request(vercel.port, "GET", route(p));
      assert.equal(res.status, 200, p + ": " + res.text);
    }
    const deployments = await request(vercel.port, "GET", route("/api/deployments"));
    assert.ok(deployments.json.stellarTestnet.contracts);
    assert.ok(deployments.json.solanaDevnet);
    assert.equal(deployments.json.baseSepolia.network, "eip155:84532");
  }
});

test("Vercel swap build validation retains size, origin, method, and input checks", async () => {
  const p = rewritten("/api/swap/build-tx");
  const cases = [
    ["POST", { body: {} }, 400],
    ["POST", { body: [] }, 400],
    ["POST", { body: "{" }, 400],
    ["POST", { body: "x".repeat(4097) }, 413],
    ["POST", { body: "{}", headers: { "content-type": "text/plain" } }, 415],
    ["POST", { body: {}, headers: { origin: "https://evil.example" } }, 403],
    ["POST", { body: {}, headers: { "sec-fetch-site": "cross-site" } }, 403],
    ["GET", {}, 405],
  ];
  for (const [method, opts, expected] of cases) {
    const res = await request(vercel.port, method, p, opts);
    assert.equal(res.status, expected, res.text);
    assertSecurity(res);
  }
  const broadcast = await request(vercel.port, "POST", rewritten("/api/swap/broadcast"), {
    body: { chain: "solana", network: "mainnet", signedTransaction: "", broadcastReceipt: "forged" },
  });
  assert.equal(broadcast.status, 400, broadcast.text);
});

test("Vercel uses /tmp storage on a read-only deployment and accepts JSON POST bodies", async () => {
  const health = await request(vercel.port, "GET", rewritten("/api/x402/health"));
  assert.equal(health.status, 200, health.text);
  assert.equal(health.json.storage.path, "/tmp/ciphdocks-state.wal.jsonl");
  assert.equal(health.json.storage.engine, "file-wal");
  assert.equal(health.json.storage.persistentAcrossRestarts, false);
  assert.equal(health.json.custody, "none");

  const challenge = await request(vercel.port, "POST", rewritten("/api/x402/challenge"), {
    body: { network: "eip155:84532", maxAmountMicroUsdc: "250000" },
  });
  assert.equal(challenge.status, 402, challenge.text);
  assert.ok(fs.existsSync("/tmp/ciphdocks-state.wal.jsonl.wal") || fs.existsSync("/tmp/ciphdocks-state.wal.jsonl"));

  // Production Vercel /tmp storage is non-durable: x402 settlement fails closed (503)
  assert.equal(health.json.durable, false);
  assert.equal(health.json.failClosed, true);
  assert.equal(health.json.ready, false);
  const demo = await request(vercel.port, "POST", rewritten("/api/x402/demo", "original"), {
    body: { network: "eip155:84532", maxAmountMicroUsdc: "250000" },
  });
  assert.equal(demo.status, 503, demo.text);
  assert.equal(demo.json.error, "durable_storage_unavailable");
});

test("database path selection respects explicit overrides and preserves Render defaults", () => {
  const explicit = path.join(temp, "explicit.wal");
  const a = openPhase2Store({ VERCEL: "1", CIPHDOCKS_DB_PATH: explicit });
  assert.equal(a.path, explicit);
  a.transaction((tx) => tx.put("meta", "vercel-test", "ok"));
  a.close();
  const b = openPhase2Store({ VERCEL: "1", CIPHDOCKS_DB_PATH: explicit });
  assert.equal(b.read((tx) => tx.get("meta", "vercel-test")), "ok");
  b.close();

  const memory = openPhase2Store({ VERCEL: "1", CIPHDOCKS_DB_PATH: ":memory:" });
  assert.equal(memory.engine, "memory");

  // Avoid changing the developer's default Render database: intercept only the
  // constructor's filesystem setup by checking the default path in a subprocess.
  const code = `
    import fs from "node:fs";
    const original = fs.mkdirSync;
    let selected;
    fs.mkdirSync = function(dir, ...args) {
      selected ??= dir;
      throw Object.assign(new Error("stop"), { code: "EROFS" });
    };
    const { openPhase2Store } = await import(${JSON.stringify(url("server/db.mjs"))});
    openPhase2Store({});
    fs.mkdirSync = original;
    console.log(selected);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: root, env: cleanEnv(), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), path.join(root, "data"));
});

test("Vercel adapter rejects unknown routes, traversal, and conflicting routing parameters", async () => {
  const cases = [
    ["/api/index?__ciphdocks_route=unknown", 404],
    ["/api/unknown", 404],
    ["/api/index?__ciphdocks_route=..%2Fpackage.json", 404],
    ["/api/index?__ciphdocks_route=health%3Fchain%3Dsolana", 404],
    ["/api/index?__ciphdocks_route=health&__ciphdocks_route=deployments", 400],
    ["/api/health?__ciphdocks_route=deployments", 400],
    ["/", 404],
    ["/api/health?x=" + "a".repeat(2048), 414],
    ["/api/health?x=" + "a".repeat(4096), 414],
  ];
  for (const [p, status] of cases) {
    const res = await request(vercel.port, "GET", p);
    assert.equal(res.status, status, p.slice(0, 100) + ": " + res.text);
    assertSecurity(res);
  }
  const head = await request(vercel.port, "HEAD", rewritten("/api/health"));
  assert.equal(head.status, 200);
  const post = await request(vercel.port, "POST", rewritten("/api/health"), { body: {} });
  assert.equal(post.status, 405);
});

test("Vercel rate limits use the platform client IP and ignore generic forwarded headers", async () => {
  const p = rewritten("/api/swap/build-tx");
  let last;
  for (let i = 0; i < 121; i++) {
    last = await request(vercel.port, "POST", p, {
      body: {},
      headers: { "x-vercel-forwarded-for": "192.0.2.10", "x-forwarded-for": "198.51.100." + (i % 200) },
    });
    if (i < 120) assert.equal(last.status, 400, last.text);
  }
  assert.equal(last.status, 429, last.text);
  const other = await request(vercel.port, "POST", p, {
    body: {}, headers: { "x-vercel-forwarded-for": "192.0.2.11" },
  });
  assert.equal(other.status, 400, other.text);
});

test("Vercel configuration builds the app and matches Render security headers", async () => {
  assert.equal(config.buildCommand, "pnpm build");
  assert.equal(config.outputDirectory, "packages/web/dist");
  assert.equal(config.framework, null);
  assert.deepEqual(config.rewrites[0], {
    source: "/api/:__ciphdocks_route(.*)",
    destination: "/api/index?__ciphdocks_route=:__ciphdocks_route",
  });
  assert.ok(fs.existsSync(path.join(root, "api/index.mjs")));
  assert.ok(config.functions["api/index.mjs"].includeFiles.includes("deployments/stellar-testnet.json"));
  const health = await request(vercel.port, "GET", "/api/health");
  assertSecurity(health);
  assert.equal(health.headers["referrer-policy"], "no-referrer");
  assert.equal(health.headers["content-security-policy"], "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' https://api.devnet.solana.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
});

test("importing the server does not listen, and Vercel does not auto-start it", () => {
  for (const entry of ["server/index.mjs", "server/bundle.mjs"]) {
    const code = `
      import http from "node:http";
      http.Server.prototype.listen = function() { throw new Error("unexpected listen"); };
      const m = await import(${JSON.stringify(url(entry))});
      if (typeof m.handleRequest !== "function" || typeof m.createApp !== "function") process.exit(2);
      const s = m.createApp();
      if (s.requestTimeout !== 15000 || s.headersTimeout !== 10000 || s.maxHeadersCount !== 50) process.exit(3);
    `;
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], {
      cwd: root, env: cleanEnv({ CIPHDOCKS_DB_PATH: ":memory:", PORT: "invalid" }), encoding: "utf8", timeout: 15000,
    });
    assert.equal(r.status, 0, entry + ": " + r.stderr);

    const v = spawnSync(process.execPath, ["--experimental-strip-types", entry], {
      cwd: root, env: cleanEnv({ VERCEL: "1", CIPHDOCKS_DB_PATH: ":memory:" }), encoding: "utf8", timeout: 15000,
    });
    assert.equal(v.status, 0, entry + ": " + v.stderr);
    assert.ok(!v.stdout.includes("ciphdocks listening"));
  }
});

test("Render source and bundled servers still start directly and serve web and API routes", async () => {
  for (const entry of ["server/index.mjs", "server/bundle.mjs"]) {
    const port = await freePort();
    const s = await start([entry], cleanEnv({ PORT: String(port), CIPHDOCKS_PERSISTENT_DB_PATH: path.join(temp, path.basename(entry) + ".wal") }));
    try {
      const health = await request(s.port, "GET", "/api/health");
      assert.equal(health.status, 200);
      assertSecurity(health);
      const page = await request(s.port, "GET", "/");
      assert.equal(page.status, 200);
      assert.match(page.text, /CiphDocks/);
      const storage = await request(s.port, "GET", "/api/x402/health");
      assert.equal(storage.json.storage.path, path.join(temp, path.basename(entry) + ".wal"));
      assert.equal(storage.json.storage.persistentAcrossRestarts, true);
    } finally {
      await stop(s.child);
    }
  }
});

test("Vercel rejects a weak shared swap receipt secret", async () => {
  const { createSwapExecution } = await import("./swap-execution.mjs");
  assert.throws(() => createSwapExecution({ env: { VERCEL: "1", CIPHDOCKS_SWAP_RECEIPT_SECRET: "weak" } }), /64 hexadecimal/);
  assert.doesNotThrow(() => createSwapExecution({ env: { VERCEL: "1", CIPHDOCKS_SWAP_RECEIPT_SECRET: "ab".repeat(32) } }));
  assert.doesNotThrow(() => createSwapExecution({ env: { CIPHDOCKS_SWAP_RECEIPT_SECRET: "weak" } }));
});
