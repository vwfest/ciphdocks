import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  SOLANA_DEVNET_RPC,
  SOLANA_DEVNET_DEPLOYER,
  SOLANA_DEVNET_USDC_MINT,
  SOLANA_DEVNET_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  clearDevnetRpcCache,
  devnetRpc,
  fetchDevnetProgramState,
  fetchLiveConfigPda,
  fetchSplMintAndBalance,
  fetchSplMints,
  getLatestDevnetBlockhash,
} from "../packages/web/src/solana/devnet.ts";
import { DEVNET_RPC_CACHE_TTL_MS } from "../packages/web/src/solana/devnet-rpc.ts";

const originalFetch = globalThis.fetch;
const originalTimeout = globalThis.setTimeout;
const originalNow = Date.now;
let delays;
let calls;
let now;

const ok = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
  status: 200,
  headers: { "content-type": "application/json" },
});
const http = (status, headers = {}) => new Response("", { status, headers });

function mockFetch(handler) {
  globalThis.fetch = async (url, init) => {
    const call = { url, ...JSON.parse(init.body) };
    calls.push(call);
    return handler(call, calls.length);
  };
}

beforeEach(() => {
  clearDevnetRpcCache();
  delays = [];
  calls = [];
  now = originalNow();
  Date.now = () => now;
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return originalTimeout(fn, 0, ...args);
  };
  mockFetch(() => { throw new Error("Unexpected fetch in Devnet RPC test"); });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalTimeout;
  Date.now = originalNow;
  clearDevnetRpcCache();
});

function mintAccount(decimals = 6) {
  const data = Buffer.alloc(82);
  data[44] = decimals;
  data[45] = 1;
  return { owner: SPL_TOKEN_PROGRAM_ID, data: [data.toString("base64"), "base64"] };
}

test("Devnet RPC retries HTTP 429 with backoff and returns the subsequent success", async () => {
  mockFetch((_, n) => n === 1 ? http(429) : ok([]));
  const state = await fetchDevnetProgramState();
  assert.deepEqual(state.auctions, []);
  assert.equal(calls.length, 2);
  assert.equal(delays.length, 1);
  assert.ok(delays[0] >= 500 && delays[0] < 750);
  assert.ok(calls.every((c) => c.url === SOLANA_DEVNET_RPC));
});

test("Devnet RPC stops after bounded retries and surfaces a friendly 429 error", async () => {
  mockFetch(() => http(429));
  await assert.rejects(fetchDevnetProgramState(), {
    message: "Solana Devnet RPC is temporarily busy (HTTP 429). Tap Refresh Devnet in a few seconds.",
    status: 429,
  });
  assert.equal(calls.length, 4);
  assert.equal(delays.length, 3);
  [500, 1200, 2500].forEach((base, i) => {
    assert.ok(delays[i] >= base && delays[i] < base + 250);
  });

  // Failures are not cached.
  mockFetch(() => ok([]));
  await fetchDevnetProgramState();
  assert.equal(calls.length, 5);
});

test("Devnet RPC honors and caps Retry-After seconds and dates", async () => {
  mockFetch((_, n) => {
    if (n === 1) return http(429, { "Retry-After": "2" });
    if (n === 2) return http(429, { "Retry-After": "120" });
    if (n === 3) return http(503, { "Retry-After": new Date(now + 3000).toUTCString() });
    return ok({ value: null });
  });
  await devnetRpc("getAccountInfo", [SOLANA_DEVNET_USDC_MINT]);
  assert.equal(calls.length, 4);
  assert.equal(delays[0], 2000);
  assert.equal(delays[1], 5000);
  assert.ok(delays[2] >= 2500 && delays[2] <= 3000);
});

test("Devnet RPC retries transient server and network errors but not permanent errors", async () => {
  mockFetch((_, n) => {
    if (n === 1) return http(503);
    if (n === 2) throw new TypeError("Failed to fetch");
    return ok([]);
  });
  await fetchDevnetProgramState();
  assert.equal(calls.length, 3);

  clearDevnetRpcCache();
  calls = [];
  delays = [];
  mockFetch(() => http(400));
  await assert.rejects(fetchDevnetProgramState(), /HTTP 400/);
  assert.equal(calls.length, 1);

  mockFetch(() => new Response(JSON.stringify({ error: { code: -32602, message: "Invalid params" } })));
  await assert.rejects(fetchDevnetProgramState(), /Invalid params/);
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, []);
});

test("Devnet read cache reuses fresh data, expires, and supports explicit clearing", async () => {
  mockFetch(() => ok([]));
  await fetchDevnetProgramState();
  await fetchDevnetProgramState();
  assert.equal(calls.length, 1);

  clearDevnetRpcCache();
  await fetchDevnetProgramState();
  assert.equal(calls.length, 2);

  now += DEVNET_RPC_CACHE_TTL_MS - 1;
  await fetchDevnetProgramState();
  assert.equal(calls.length, 2);

  now += 1;
  await fetchDevnetProgramState();
  assert.equal(calls.length, 3);

  await fetchDevnetProgramState(SOLANA_DEVNET_DEPLOYER);
  await fetchDevnetProgramState(SOLANA_DEVNET_PROGRAM_ID, "http://127.0.0.1:8899");
  assert.equal(calls.length, 5);
});

test("concurrent identical Devnet reads share one underlying fetch", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockFetch(async () => {
    await gate;
    return ok([]);
  });
  const first = fetchDevnetProgramState();
  const second = fetchDevnetProgramState();
  assert.equal(calls.length, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 1);
});

test("writes invalidate cached reads and are never automatically retried", async () => {
  mockFetch((call) => call.method === "sendTransaction" ? ok("signature") : ok([]));
  await fetchDevnetProgramState();
  assert.equal(await devnetRpc("sendTransaction", ["signed"]), "signature");
  await fetchDevnetProgramState();
  assert.deepEqual(calls.map((c) => c.method), ["getProgramAccounts", "sendTransaction", "getProgramAccounts"]);

  calls = [];
  mockFetch(() => http(429));
  await assert.rejects(devnetRpc("sendTransaction", ["signed"]), /HTTP 429/);
  await assert.rejects(devnetRpc("requestAirdrop", [SOLANA_DEVNET_DEPLOYER, 1]), /HTTP 429/);
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, []);
});

test("a read started before cache invalidation cannot repopulate stale data", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mockFetch(async (_, n) => {
    if (n === 1) {
      await gate;
      return ok({ version: "old" });
    }
    return ok({ version: "new" });
  });
  const old = devnetRpc("getAccountInfo", ["account"], SOLANA_DEVNET_RPC, { cache: true });
  clearDevnetRpcCache();
  const fresh = await devnetRpc("getAccountInfo", ["account"], SOLANA_DEVNET_RPC, { cache: true });
  release();
  assert.deepEqual(await old, { version: "old" });
  assert.deepEqual(fresh, { version: "new" });
  assert.deepEqual(
    await devnetRpc("getAccountInfo", ["account"], SOLANA_DEVNET_RPC, { cache: true }),
    { version: "new" },
  );
  assert.equal(calls.length, 2);
});

test("transaction preflight reads and blockhashes always fetch fresh data", async () => {
  mockFetch((call) => {
    if (call.method === "getLatestBlockhash") return ok({ value: { blockhash: "blockhash" } });
    return ok({ value: null });
  });
  await fetchLiveConfigPda();
  await fetchLiveConfigPda();
  await getLatestDevnetBlockhash();
  await getLatestDevnetBlockhash();
  assert.equal(calls.length, 4);
});

test("launch mints are fetched in batches of at most 100 accounts", async () => {
  mockFetch((call) => {
    assert.equal(call.method, "getMultipleAccounts");
    return ok({ value: call.params[0].map((address) => address === "missing" ? null : mintAccount()) });
  });
  assert.deepEqual(await fetchSplMints([]), []);
  assert.equal(calls.length, 0);

  const addresses = Array.from({ length: 101 }, (_, i) => "mint-" + i);
  const mints = await fetchSplMints([...addresses, addresses[0], "missing"]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.params[0].length), [100, 2]);
  assert.equal(mints.length, 101);
  assert.equal(mints[0].decimals, 6);

  await fetchSplMints(addresses.slice(0, 100));
  assert.equal(calls.length, 2);
});

test("wallet mint inspection fetches the mint and token balance in one fresh request", async () => {
  const ata = await associatedTokenAddress(SOLANA_DEVNET_DEPLOYER, SOLANA_DEVNET_USDC_MINT);
  const token = Buffer.alloc(165);
  token.writeBigUInt64LE(123n, 64);
  token[108] = 1;
  mockFetch(() => ok({
    value: [
      mintAccount(),
      { owner: SPL_TOKEN_PROGRAM_ID, data: [token.toString("base64"), "base64"] },
    ],
  }));
  const result = await fetchSplMintAndBalance(SOLANA_DEVNET_USDC_MINT, SOLANA_DEVNET_DEPLOYER);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "getMultipleAccounts");
  assert.deepEqual(calls[0].params[0], [SOLANA_DEVNET_USDC_MINT, ata]);
  assert.equal(result.ownerAta, ata);
  assert.equal(result.ownerBalance, 123n);

  await fetchSplMintAndBalance(SOLANA_DEVNET_USDC_MINT, SOLANA_DEVNET_DEPLOYER);
  assert.equal(calls.length, 2);
});
