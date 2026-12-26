// Unit and adversarial regression tests for read-only multi-chain balance detection.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getWalletBalances, MAX_BALANCE_BYTES, _clearBalanceCache } from "./balances.mjs";
import { registrySnapshot, SwapError } from "./swap.mjs";
import { balanceAmount, validWalletAddress } from "../packages/web/src/dex/balances.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOL = "11111111111111111111111111111112";
const XLM = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const ETH = "0x4C29d58Ab6f62aE5F8037EF820a2557A8B130123";
const ADDR = { solana: SOL, stellar: XLM, base: ETH };
const reg = registrySnapshot();
const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPL2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SPAM = "SysvarRent111111111111111111111111111111111";
const json = (v, status = 200, headers = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });
const rpc = (result) => json({ jsonrpc: "2.0", id: 1, result });
const word = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");

function solAccount(mint, amount, decimals = 6, program = SPL, pubkey = mint, owner = SOL) {
  return { pubkey, account: { owner: program, data: { parsed: { type: "account", info: { mint, owner, state: "initialized", tokenAmount: { amount: String(amount), decimals } } } } } };
}

function mock({ calls = [], mode = "ok" } = {}) {
  return async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, init, body });
    if (mode === "fail") throw new Error("secret upstream detail https://internal.example/key");
    if (mode === "hang") return new Promise(() => {});
    if (url.includes("horizon")) {
      if (mode === "unfunded") return json({ status: 404 }, 404);
      const testnet = url.includes("testnet");
      const usdc = reg.stellar.find((t) => t.id === (testnet ? "USDC-TESTNET" : "USDC")).address.split(":");
      return json({
        account_id: XLM, subentry_count: 3, num_sponsoring: 0, num_sponsored: 0,
        balances: [
          { asset_type: "native", balance: "10.0000000", selling_liabilities: "1.0000000" },
          { asset_type: "credit_alphanum4", asset_code: usdc[0], asset_issuer: usdc[1], balance: "12.3456789", selling_liabilities: "0.0000000" },
          { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5".replace(/^G/, "G"), balance: "0.0000000" },
          { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2", balance: "3.0000000" },
        ],
      });
    }
    if (Array.isArray(body)) {
      return json(body.map((c) => ({
        jsonrpc: "2.0", id: c.id,
        result: c.method === "eth_getBalance" ? "0xde0b6b3a764aa7e" : c.id === 1 ? word(1234567) : word(0),
      })).reverse());
    }
    if (body.method === "getBalance") return rpc({ value: 1_500_000_000 });
    if (body.method === "getTokenAccountsByOwner") {
      const program = body.params[1].programId;
      if (mode === "partial" && program === SPL2022) return json({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "failed" } });
      const usdc = reg.solana.find((t) => t.id === (url.includes("devnet") ? "USDC-DEVNET" : "USDC"));
      if (program === SPL) {
        return rpc({ value: [
          solAccount(usdc.address, 1_000_001),
          solAccount(usdc.address, 2_000_000, 6, SPL, "G5r1egaWzjiQgr1ADigrsqih7LVoZ6mE9V3Xd8PZH3X9"),
          solAccount(reg.solana.find((t) => t.id === "BONK").address, 0, 5),
        ] });
      }
      return rpc({ value: [solAccount(SPAM, 42, 6, SPL2022)] });
    }
    throw new Error("unexpected call");
  };
}

const status = (code) => (e) => {
  assert.ok(e instanceof SwapError, String(e));
  if (Array.isArray(code)) assert.ok(code.includes(e.status), "status " + e.status);
  else assert.equal(e.status, code);
  return true;
};

test("Solana aggregates SPL and Token-2022, hides zero and unverified balances", async () => {
  const calls = [];
  const d = await getWalletBalances({ chain: "solana", address: SOL }, { fetchImpl: mock({ calls }) });
  assert.equal(d.chain, "solana");
  assert.equal(d.network, "mainnet");
  assert.equal(d.funded, true);
  assert.equal(d.partial, false);
  assert.deepEqual(d.balances.map((b) => [b.symbol, b.formattedBalance, b.verified]), [["SOL", "1.5", true], ["USDC", "3.000001", true]]);
  assert.equal(d.unverifiedCount, 1);
  assert.ok(!Number.isNaN(Date.parse(d.fetchedAt)));
  assert.deepEqual(calls.filter((c) => c.body.method === "getTokenAccountsByOwner").map((c) => c.body.params[1].programId), [SPL, SPL2022]);
  for (const c of calls) {
    assert.equal(c.url, "https://api.mainnet-beta.solana.com/");
    assert.equal(c.init.redirect, "error");
    assert.ok(c.init.signal);
  }
  const all = await getWalletBalances({ chain: "solana", address: SOL, includeUnverified: "true" }, { fetchImpl: mock() });
  const spam = all.balances.find((b) => b.address === SPAM);
  assert.equal(spam.verified, false);
  assert.equal(spam.symbol, "UNVERIFIED");
});

test("network-specific registries do not verify tokens from another network", async () => {
  const dev = await getWalletBalances({ chain: "solana", address: SOL, network: "devnet" }, { fetchImpl: mock() });
  assert.equal(dev.network, "devnet");
  assert.equal(dev.balances.find((b) => b.symbol === "USDC").tokenId, "USDC-DEVNET");
  const wrong = mock();
  const d = await getWalletBalances({ chain: "solana", address: SOL, network: "devnet", includeUnverified: "true" }, {
    fetchImpl: async (url, init) => {
      const b = JSON.parse(init.body);
      if (b.method === "getTokenAccountsByOwner" && b.params[1].programId === SPL) return rpc({ value: [solAccount(reg.solana[1].address, 5)] });
      return wrong(url, init);
    },
  });
  assert.equal(d.balances.find((b) => b.address === reg.solana[1].address).verified, false);
});

test("Stellar reads trustlines, filters impersonating assets, and accounts for reserves", async () => {
  const d = await getWalletBalances({ chain: "stellar", address: XLM }, { fetchImpl: mock() });
  assert.deepEqual(d.balances.map((b) => b.symbol), ["XLM", "USDC"]);
  assert.equal(d.balances[0].gasReserveSuggested, "3.51");
  assert.equal(d.balances[1].rawBalance, "123456789");
  assert.equal(d.unverifiedCount, 1);
  const all = await getWalletBalances({ chain: "stellar", address: XLM, network: "testnet", includeUnverified: "true" }, { fetchImpl: mock() });
  assert.equal(all.network, "testnet");
  assert.equal(all.balances.find((b) => b.verified && b.symbol === "USDC").tokenId, "USDC-TESTNET");
  assert.equal(all.balances.filter((b) => !b.verified).length, 1);
});

test("unfunded Stellar account returns funded false and empty balances", async () => {
  const d = await getWalletBalances({ chain: "stellar", address: XLM }, { fetchImpl: mock({ mode: "unfunded" }) });
  assert.equal(d.funded, false);
  assert.deepEqual(d.balances, []);
});

test("Base reads native ETH and curated ERC-20s on mainnet and Sepolia", async () => {
  for (const network of ["mainnet", "testnet", "sepolia"]) {
    const calls = [];
    const d = await getWalletBalances({ chain: "base", address: ETH, network }, { fetchImpl: mock({ calls }) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, network === "mainnet" ? "https://mainnet.base.org/" : "https://sepolia.base.org/");
    assert.equal(d.balances[0].symbol, "ETH");
    assert.equal(d.balances[0].rawBalance, BigInt("0xde0b6b3a764aa7e").toString());
    assert.equal(d.balances[1].formattedBalance, "1.234567");
    assert.equal(d.balances.length, 2);
    const call = calls[0].body[1];
    assert.equal(call.method, "eth_call");
    assert.equal(call.params[0].data, "0x70a08231" + "0".repeat(24) + ETH.slice(2).toLowerCase());
    if (network !== "mainnet") assert.equal(d.balances[1].tokenId, "USDC-SEPOLIA");
  }
});

test("zero balances are hidden on every chain", async () => {
  for (const chain of Object.keys(ADDR)) {
    const d = await getWalletBalances({ chain, address: ADDR[chain] }, {
      fetchImpl: async (_url, init) => {
        if (chain === "stellar") return json({ account_id: XLM, balances: [{ asset_type: "native", balance: "0.0000000" }] });
        const b = JSON.parse(init.body);
        if (chain === "base") return json(b.map((c) => ({ jsonrpc: "2.0", id: c.id, result: c.id === 0 ? "0x0" : word(0) })));
        return rpc({ value: b.method === "getBalance" ? 0 : [] });
      },
    });
    assert.deepEqual(d.balances, []);
    assert.equal(d.unverifiedCount, 0);
  }
});

test("upstream failures return sanitized errors without fabricated balances", async () => {
  for (const chain of Object.keys(ADDR)) {
    await assert.rejects(getWalletBalances({ chain, address: ADDR[chain] }, { fetchImpl: mock({ mode: "fail" }) }), (e) => {
      status([502, 503])(e);
      assert.doesNotMatch(String(e.message) + e.code, /secret|internal.example/);
      return true;
    });
    for (const response of [
      () => json({ error: "no" }, 500),
      () => json({ error: "rate" }, 429),
      () => new Response("<html>bad gateway</html>"),
      () => json({ unexpected: true }),
    ]) {
      await assert.rejects(getWalletBalances({ chain, address: ADDR[chain] }, { fetchImpl: async () => response() }), status([502, 503]));
    }
  }
  await assert.rejects(getWalletBalances({ chain: "solana", address: SOL }, { fetchImpl: async () => json({}, 404) }), status(502));
});

test("timeouts stop hanging requests and stalled response bodies", async () => {
  for (const chain of Object.keys(ADDR)) {
    const start = Date.now();
    await assert.rejects(getWalletBalances({ chain, address: ADDR[chain] }, { fetchImpl: mock({ mode: "hang" }), timeoutMs: 40 }), status(503));
    assert.ok(Date.now() - start < 1000);
  }
  let cancelled = false;
  const stalled = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  await assert.rejects(getWalletBalances({ chain: "stellar", address: XLM }, { fetchImpl: stalled, timeoutMs: 40 }), status(503));
  assert.equal(cancelled, true);
});

test("oversized declared and streamed upstream responses are rejected", async () => {
  await assert.rejects(getWalletBalances({ chain: "stellar", address: XLM }, {
    fetchImpl: async () => json({}, 200, { "content-length": String(MAX_BALANCE_BYTES + 1) }),
  }), status(502));
  let cancelled = false;
  await assert.rejects(getWalletBalances({ chain: "stellar", address: XLM }, {
    fetchImpl: async () => new Response(new ReadableStream({
      pull(c) { c.enqueue(new Uint8Array(512 * 1024)); },
      cancel() { cancelled = true; },
    })),
  }), status(502));
  assert.equal(cancelled, true);
});

test("partial upstream failures are explicitly marked", async () => {
  const d = await getWalletBalances({ chain: "solana", address: SOL }, { fetchImpl: mock({ mode: "partial" }) });
  assert.equal(d.partial, true);
  assert.deepEqual(d.failedComponents, ["token-2022"]);
  assert.equal(d.balances[0].symbol, "SOL");

  const base = mock();
  const b = await getWalletBalances({ chain: "base", address: ETH }, {
    fetchImpl: async (url, init) => {
      const rows = await (await base(url, init)).json();
      rows.find((r) => r.id === 1).result = "0x";
      return json(rows);
    },
  });
  assert.equal(b.partial, true);
  assert.deepEqual(b.failedComponents, ["USDC"]);
  assert.deepEqual(b.balances.map((x) => x.symbol), ["ETH"]);
});

test("mismatched owners, decimal spoofing, frozen tokens, and malformed amounts", async () => {
  const usdc = reg.solana[1];
  const run = (accounts) => getWalletBalances({ chain: "solana", address: SOL, includeUnverified: "true" }, {
    fetchImpl: async (_u, init) => {
      const b = JSON.parse(init.body);
      if (b.method === "getBalance") return rpc({ value: 1 });
      return rpc({ value: b.params[1].programId === SPL ? accounts : [] });
    },
  });
  const foreign = await run([solAccount(usdc.address, 100, 6, SPL, usdc.address, SPAM)]);
  assert.equal(foreign.partial, true);
  assert.deepEqual(foreign.balances.map((b) => b.symbol), ["SOL"]);

  const decimals = await run([solAccount(usdc.address, 100, 9)]);
  assert.equal(decimals.balances[1].verified, false);

  const frozen = solAccount(usdc.address, 100);
  frozen.account.data.parsed.info.state = "frozen";
  const f = await run([frozen]);
  assert.equal(f.balances[1].frozen, true);
  assert.equal(balanceAmount(f.balances[1], 100).amount, "0");

  for (const amount of ["-1", "1e9", "18446744073709551616", null]) {
    const a = solAccount(usdc.address, 1);
    a.account.data.parsed.info.tokenAmount.amount = amount;
    const d = await run([a]);
    assert.equal(d.partial, true);
    assert.equal(d.balances.length, 1);
  }
  await assert.rejects(getWalletBalances({ chain: "stellar", address: XLM }, {
    fetchImpl: async () => json({ account_id: "other", balances: [] }),
  }), status(502));
  await assert.rejects(getWalletBalances({ chain: "base", address: ETH }, {
    fetchImpl: async () => json([{ jsonrpc: "2.0", id: 0, result: "0x1" }, { jsonrpc: "2.0", id: 0, result: "0x2" }]),
  }), status(502));
});

test("large Solana integer balances preserve exact precision", async () => {
  const d = await getWalletBalances({ chain: "solana", address: SOL }, {
    fetchImpl: async (_u, init) => {
      const b = JSON.parse(init.body);
      if (b.method === "getBalance") return new Response('{"jsonrpc":"2.0","id":1,"result":{"value":9007199254740993}}');
      return rpc({ value: [] });
    },
  });
  assert.equal(d.balances[0].rawBalance, "9007199254740993");
});

test("cache deduplicates concurrent scans and applies filtering per request", async () => {
  _clearBalanceCache();
  const calls = [];
  const opts = { fetchImpl: mock({ calls }), cache: true };
  const [a, b] = await Promise.all([
    getWalletBalances({ chain: "solana", address: SOL }, opts),
    getWalletBalances({ chain: "solana", address: SOL, includeUnverified: "true" }, opts),
  ]);
  assert.equal(calls.length, 3);
  assert.equal(a.balances.length, 2);
  assert.equal(b.balances.length, 3);
  const c = await getWalletBalances({ chain: "solana", address: SOL }, opts);
  assert.equal(c.balances.length, 2);
  _clearBalanceCache();
});

test("amount presets reserve native gas and never return negative amounts", () => {
  for (const [symbol, decimals, reserve] of [["SOL", 9, 5_000_000n], ["XLM", 7, 10_100_000n], ["ETH", 18, 500_000_000_000_000n]]) {
    const unit = 10n ** BigInt(decimals);
    const make = (raw) => ({
      symbol, name: symbol, address: "native", decimals, rawBalance: raw.toString(), formattedBalance: "",
      verified: true, isNative: true, gasReserveSuggested: "0", tokenId: symbol,
    });
    for (const raw of [0n, 1n, reserve - 1n, reserve]) {
      for (const p of [25, 50, 100]) {
        const r = balanceAmount(make(raw), p);
        assert.equal(r.amount, "0");
        assert.match(r.note, /reserved/);
      }
    }
    assert.equal(balanceAmount(make(unit * 2n + reserve), 100).amount, "2");
    assert.equal(balanceAmount(make(unit * 2n + reserve), 50).amount, "1");
    assert.equal(balanceAmount(make(unit * 2n + reserve), 25).amount, "0.5");
  }
  const token = { symbol: "USDC", name: "USDC", address: "x", decimals: 6, rawBalance: "1000001", formattedBalance: "1.000001", verified: true, isNative: false, gasReserveSuggested: "0", tokenId: "USDC" };
  assert.equal(balanceAmount(token, 100).amount, "1.000001");
  assert.equal(balanceAmount(token, 25).amount, "0.25");
  assert.equal(balanceAmount({ ...token, rawBalance: "-5" }, 100).amount, "0");
  const stellar = { ...token, symbol: "XLM", decimals: 7, isNative: true, rawBalance: "100000000", gasReserveSuggested: "4.5" };
  assert.equal(balanceAmount(stellar, 100).amount, "5.5");
});

test("frontend address validation matches each chain", () => {
  for (const chain of Object.keys(ADDR)) {
    assert.equal(validWalletAddress(chain, ADDR[chain]), true);
    for (const other of Object.keys(ADDR)) if (other !== chain) assert.equal(validWalletAddress(chain, ADDR[other]), false);
  }
  assert.equal(validWalletAddress("stellar", XLM.slice(0, -1) + "A"), false);
});

// HTTP integration tests use a preloaded upstream mock; no public network is needed.
const PORT = 34817;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ciphdocks-balances-"));
let child;
test.before(async () => {
  const preload = path.join(temp, "mock.mjs");
  fs.writeFileSync(preload, `
    globalThis.fetch = async (url, init) => {
      fsAppend(url);
      if (String(url).includes("horizon")) {
        if (String(url).includes("GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5")) return new Response("{}", {status:404});
        return new Response("upstream secret", {status:500});
      }
      if (String(url).includes("base.org")) return new Promise(() => {});
      const b = JSON.parse(init.body);
      return new Response(JSON.stringify({jsonrpc:"2.0",id:1,result:{value:b.method === "getBalance" ? 2500000000 : []}}));
    };
    import fs from "node:fs";
    function fsAppend(url) { fs.appendFileSync(${JSON.stringify(path.join(temp, "calls"))}, String(url) + String.fromCharCode(10)); }
  `);
  child = spawn(process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(preload).href, "server/index.mjs"], {
    cwd: root,
    env: { ...process.env, ENABLE_MAINNET_SWAP: "true", PORT: String(PORT), CIPHDOCKS_DB_PATH: path.join(temp, "db.wal") },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch("http://127.0.0.1:" + PORT + "/api/health")).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
test.after(() => {
  if (child) child.kill("SIGKILL");
  fs.rmSync(temp, { recursive: true, force: true });
});

async function get(params, method = "GET") {
  const q = typeof params === "string" ? params : new URLSearchParams(params).toString();
  const r = await fetch("http://127.0.0.1:" + PORT + "/api/swap/balances?" + q, { method });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
}
function upstreamCalls() {
  const f = path.join(temp, "calls");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean) : [];
}

test("HTTP rejects invalid addresses on every chain before contacting upstream", async () => {
  const common = ["", "<script>alert(1)</script>", "https://evil.example", "http://169.254.169.254/latest/meta-data", "' OR 1=1 --", "../../etc/passwd", "A".repeat(200)];
  const specific = {
    solana: [SOL.slice(0, 31), "z".repeat(44), "0".repeat(32), "1".repeat(33), SOL + "\n", XLM, ETH],
    stellar: [XLM.slice(0, -1), XLM.slice(0, -1) + "A", "S" + XLM.slice(1), "C" + XLM.slice(1), XLM.toLowerCase(), SOL],
    base: ["0x1234", ETH + "0", "0x" + "g".repeat(40), "1x" + ETH.slice(2), ETH.slice(2), SOL],
  };
  const before = upstreamCalls().length;
  for (const chain of Object.keys(ADDR)) {
    for (const address of [...common, ...specific[chain]]) {
      const r = await get({ chain, address });
      assert.equal(r.status, 400, chain + " " + JSON.stringify(address));
    }
    assert.equal((await get({ chain })).status, 400);
  }
  assert.equal(upstreamCalls().length, before);
});

test("HTTP rejects unknown chains, networks, duplicate parameters, and RPC injection", async () => {
  const before = upstreamCalls().length;
  for (const chain of ["", "ethereum", "__proto__", "constructor", "toString"]) {
    assert.equal((await get({ chain, address: SOL })).status, 400);
  }
  for (const [chain, network] of [["solana", "sepolia"], ["solana", "testnet"], ["stellar", "devnet"], ["base", "devnet"], ["base", ""], ["base", "__proto__"], ["solana", "https://evil.example"]]) {
    assert.equal((await get({ chain, address: ADDR[chain], network })).status, 400);
  }
  for (const extra of ["rpc=https://evil.example", "url=http://127.0.0.1", "includeUnverified=yes", "chain=base", "__proto__=x"]) {
    const r = await get(new URLSearchParams({ chain: "solana", address: SOL }).toString() + "&" + extra);
    assert.equal(r.status, 400, extra);
  }
  assert.equal((await get({ chain: "solana", address: SOL }, "POST")).status, 405);
  assert.equal(upstreamCalls().length, before);
});

test("HTTP returns success, unfunded Stellar, and sanitized upstream errors", async () => {
  const ok = await get({ chain: "solana", address: SOL });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.balances[0].formattedBalance, "2.5");
  assert.equal(ok.headers.get("cache-control"), "no-store");

  const unfunded = await get({ chain: "stellar", address: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", network: "testnet" });
  assert.equal(unfunded.status, 200);
  assert.equal(unfunded.body.funded, false);
  assert.deepEqual(unfunded.body.balances, []);

  const failed = await get({ chain: "stellar", address: XLM });
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.body, { error: "balance_upstream_unavailable" });

  const start = Date.now();
  const timeout = await get({ chain: "base", address: ETH });
  assert.equal(timeout.status, 503);
  assert.deepEqual(timeout.body, { error: "upstream_timeout" });
  assert.ok(Date.now() - start < 8000);
});
