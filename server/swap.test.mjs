// Adversarial exploit-regression tests for the multi-chain swap engine.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  registrySnapshot, listTokens, resolveToken, parseAmountToBaseUnits, parseSlippageBps, applySlippage,
  getSwapQuote, validateCustomToken, isStellarAccountId, isSolanaMint, formatBaseUnits, _clearQuoteCache, SwapError,
} from "./swap.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WSOL = "So11111111111111111111111111111111111111112";
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

async function rejects(fn, code) {
  await assert.rejects(fn, (e) => {
    assert.ok(e instanceof SwapError, "expected SwapError, got " + e);
    if (code) assert.equal(e.code, code);
    assert.equal(e.status >= 400 && e.status < 500, true);
    return true;
  });
}

test("registry integrity: formats, decimals, no duplicates, frozen", () => {
  const reg = registrySnapshot();
  assert.deepEqual(Object.keys(reg).sort(), ["base", "solana", "stellar"]);
  const expect = {
    solana: { SOL: 9, USDC: 6, "USDC-DEVNET": 6, USDT: 6, JUP: 6, BONK: 5, cbBTC: 8 },
    stellar: { XLM: 7, USDC: 7, "USDC-TESTNET": 7, EURC: 7, AQUA: 7 },
    base: { ETH: 18, USDC: 6, "USDC-SEPOLIA": 6, cbBTC: 8, AERO: 18, DAI: 18 },
  };
  const exact = {
    SOL: WSOL, "USDC-DEVNET": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  };
  for (const [chain, tokens] of Object.entries(reg)) {
    assert.ok(Object.isFrozen(tokens));
    const ids = new Set();
    const addrs = new Set();
    for (const t of tokens) {
      assert.ok(Object.isFrozen(t));
      assert.equal(t.verified, true);
      assert.equal(t.decimals, expect[chain][t.id], chain + " " + t.id);
      assert.ok(!ids.has(t.id), "dup id " + t.id);
      ids.add(t.id);
      const a = chain === "base" ? t.address.toLowerCase() : t.address;
      assert.ok(!addrs.has(a), "dup address " + a);
      addrs.add(a);
      if (chain === "solana") assert.ok(isSolanaMint(t.address), t.address);
      if (chain === "base") assert.match(t.address, /^0x[0-9a-fA-F]{40}$/);
      if (chain === "stellar" && t.address !== "native") assert.ok(isStellarAccountId(t.address.split(":")[1]), t.address);
      if (exact[t.id] && chain === "solana") assert.equal(t.address, exact[t.id]);
    }
    assert.equal(ids.size, Object.keys(expect[chain]).length);
  }
  assert.equal(reg.solana.find((t) => t.id === "USDC").address, USDC_SOL);
  assert.equal(reg.solana.find((t) => t.id === "cbBTC").address, "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij");
  assert.equal(reg.stellar.find((t) => t.id === "USDC").address, "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
  assert.equal(reg.stellar.find((t) => t.id === "USDC-TESTNET").address, "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
  assert.equal(reg.base.find((t) => t.id === "USDC-SEPOLIA").address, "0x036CbD53842c5426634e7929541eC2318f3dCF7e");
  assert.equal(listTokens().chains.length, 3);
  assert.throws(() => listTokens("ethereum"), (e) => e.code === "invalid_chain");
  assert.throws(() => listTokens("__proto__"), (e) => e.code === "invalid_chain");
});

test("same-token swaps rejected (symbol, id, address, case variants)", async () => {
  const noNet = async () => { throw new Error("should not fetch"); };
  for (const [chain, a, b] of [
    ["solana", "SOL", "SOL"],
    ["solana", "SOL", WSOL],
    ["solana", "usdc", USDC_SOL],
    ["base", "ETH", "WETH"],
    ["base", "USDC", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"],
    ["base", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913"],
    ["stellar", "XLM", "native"],
    ["stellar", "USDC", "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"],
  ]) {
    await rejects(() => getSwapQuote({ chain, fromToken: a, toToken: b, amount: "1" }, { fetchImpl: noNet }), "same_token");
  }
  // Same custom mint on both sides.
  const mint = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  await rejects(() => getSwapQuote({ chain: "solana", fromToken: mint, toToken: "BONK", amount: "1" }, { fetchImpl: noNet }), "same_token");
});

test("amount parsing: zero, negative, NaN, exponent, overflow, dust, non-strings rejected", async () => {
  const bad = ["0", "0.0", "0.000000", "-1", "+1", "NaN", "Infinity", "1e3", "1E3", ".5", "5.", "01", "1,000", " 1", "1 ", "0x10", "", "1.0000001", "1.0000000001", "18446744073709.551616", "99999999999999999999999999999999999999999"];
  for (const amount of bad) {
    assert.throws(() => parseAmountToBaseUnits(amount, 6), (e) => e instanceof SwapError, "amount " + JSON.stringify(amount));
  }
  for (const amount of [1, 1.5, -1, NaN, Infinity, null, {}, [], true]) {
    assert.throws(() => parseAmountToBaseUnits(amount, 6), (e) => e instanceof SwapError);
  }
  assert.equal(parseAmountToBaseUnits("1", 9), 1_000_000_000n);
  assert.equal(parseAmountToBaseUnits("0.000001", 6), 1n);
  assert.equal(parseAmountToBaseUnits("123.456", 6), 123_456_000n);
  assert.equal(parseAmountToBaseUnits("18446744073709.551615", 6), (1n << 64n) - 1n);
  assert.equal(formatBaseUnits(1n, 6), "0.000001");
  assert.equal(formatBaseUnits(123_456_000n, 6), "123.456");
  // Through the quote path as well.
  const noNet = async () => { throw new Error("offline"); };
  for (const amount of ["0", "-5", "1e2", 0.1]) {
    await rejects(() => getSwapQuote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount }, { fetchImpl: noNet }));
  }
});

test("slippage bounds: <5 bps, >5000 bps, non-integer, junk rejected; default 50", () => {
  assert.equal(parseSlippageBps(undefined), 50);
  assert.equal(parseSlippageBps(""), 50);
  assert.equal(parseSlippageBps("5"), 5);
  assert.equal(parseSlippageBps(5000), 5000);
  for (const v of [0, 1, 4, 5001, 10000, -50, 50.5, "4", "5001", "50.0", "5e1", "abc", " 50", "+50", "-1", "0x32", NaN, Infinity, true, {}, [50]]) {
    assert.throws(() => parseSlippageBps(v), (e) => e instanceof SwapError && e.status === 400, "slippage " + JSON.stringify(v));
  }
});

test("minOutAmount uses exact BigInt floor math", () => {
  assert.equal(applySlippage(1_000_000n, 50), 995_000n);
  assert.equal(applySlippage(999n, 50), 994n); // floor
  assert.equal(applySlippage(1n, 5000), 0n);
  assert.equal(applySlippage(123_456_789_123_456_789n, 5), (123_456_789_123_456_789n * 9995n) / 10000n);
});

test("malformed / SSRF / injection custom token addresses rejected on all chains", async () => {
  const noNet = async () => { throw new Error("must not reach network for malformed input"); };
  const solBad = [
    "http://169.254.169.254/latest/meta-data/", "https://evil.example/", "file:///etc/passwd",
    "../../etc/passwd", "So11111111111111111111111111111111111111112\n", "So1111111111111111111111111111111111111111\u0000",
    "0OIl" + "1".repeat(30), "1".repeat(31), "1".repeat(45), "", "abc", "<script>alert(1)<\/script>",
    WSOL + "?x=1", "So11111111111111111111111111111111111111112%00", "１２３",
  ];
  for (const address of solBad) {
    await rejects(() => validateCustomToken({ chain: "solana", address }, { fetchImpl: noNet }), "invalid_token_address");
  }
  for (const address of ["0x123", "0x" + "g".repeat(40), "0x4200000000000000000000000000000000000006 ", "http://localhost:8545", "0x4200000000000000000000000000000000000006/../", "javascript:alert(1)"]) {
    await rejects(() => validateCustomToken({ chain: "base", address }, { fetchImpl: noNet }), "invalid_token_address");
  }
  for (const address of [
    "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA4", // bad checksum
    "USDC:http://horizon.stellar.org", "USDC", "USDC:", ":GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    "USDC:MA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", "TOOLONGASSETCODE1:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN:extra",
  ]) {
    await rejects(() => validateCustomToken({ chain: "stellar", address }, { fetchImpl: noNet }), "invalid_token_address");
  }
  for (const address of [null, 42, {}, ["x"]]) {
    await rejects(() => validateCustomToken({ chain: "solana", address }, { fetchImpl: noNet }));
  }
  await rejects(() => validateCustomToken({ chain: "constructor", address: WSOL }, { fetchImpl: noNet }), "invalid_chain");
  // Valid checksum passes.
  const ok = await validateCustomToken({ chain: "stellar", address: "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" }, { fetchImpl: noNet });
  assert.equal(ok.verified, true);
});

test("custom Solana mint with active freeze authority surfaces warnings; spoofed non-mint rejected", async () => {
  const custom = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN".replace("JUP", "JUP"); // placeholder replaced below
  void custom;
  const mint = "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So"; // arbitrary valid-format base58 (32 bytes)
  assert.ok(isSolanaMint(mint));
  const rpc = (info, owner = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", type = "mint") => async (url, init) => {
    assert.match(url, /^https:\/\/api\.(mainnet-beta|devnet)\.solana\.com\/?$/);
    const body = JSON.parse(init.body);
    assert.equal(body.method, "getAccountInfo");
    assert.equal(body.params[0], mint);
    assert.ok(init.signal, "timeout signal required");
    return jsonResponse({ result: { value: info === null ? null : { owner, data: { parsed: { type, info } } } } });
  };
  const frozen = await validateCustomToken({ chain: "solana", address: mint }, { fetchImpl: rpc({ decimals: 9, freezeAuthority: "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar", mintAuthority: null }) });
  assert.equal(frozen.verified, false);
  assert.equal(frozen.decimals, 9);
  assert.ok(frozen.warnings.includes("unverified_custom_token"));
  assert.ok(frozen.warnings.includes("freeze_authority_active"));
  assert.ok(!frozen.warnings.includes("mint_authority_active"));

  const t22 = await validateCustomToken({ chain: "solana", address: mint }, { fetchImpl: rpc({ decimals: 6, freezeAuthority: null, mintAuthority: "abc", extensions: [{ extension: "transferFeeConfig" }] }, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") });
  assert.ok(t22.warnings.includes("fee_on_transfer_possible"));
  assert.ok(t22.warnings.includes("mint_authority_active"));

  const wallet = await validateCustomToken({ chain: "solana", address: mint }, { fetchImpl: rpc({}, "11111111111111111111111111111111", "account") });
  assert.equal(wallet.valid, false);
  assert.ok(wallet.warnings.includes("not_a_token_mint"));

  const missing = await validateCustomToken({ chain: "solana", address: mint }, { fetchImpl: rpc(null) });
  assert.equal(missing.valid, false);
  assert.ok(missing.warnings.includes("mint_not_found"));

  const down = await validateCustomToken({ chain: "solana", address: mint }, { fetchImpl: async () => { throw new Error("timeout"); } });
  assert.equal(down.onchain.checked, false);
  assert.ok(down.warnings.includes("unverified_custom_token"));
});

test("mocked Jupiter live quote: exact parsing, BigInt minOut, route labels", async () => {
  _clearQuoteCache();
  let seen;
  const fetchImpl = async (url, init) => {
    seen = new URL(url);
    assert.ok(init.signal);
    assert.equal(init.redirect, "error");
    return jsonResponse({
      inputMint: WSOL, outputMint: USDC_SOL, outAmount: "60206851", priceImpactPct: "0.0001",
      routePlan: [{ swapInfo: { label: "Meteora DLMM" } }, { swapInfo: { label: "Orca" } }],
    });
  };
  const q = await getSwapQuote({ chain: "solana", fromToken: "SOL", toToken: "USDC", amount: "1", slippageBps: 100 }, { fetchImpl });
  assert.equal(seen.hostname, "lite-api.jup.ag");
  assert.equal(seen.searchParams.get("amount"), "1000000000");
  assert.equal(seen.searchParams.get("inputMint"), WSOL);
  assert.equal(q.quoteSource, "jupiter_live");
  assert.equal(q.live, true);
  assert.equal(q.outAmount, "60206851");
  assert.equal(q.minOutAmount, ((60206851n * 9900n) / 10000n).toString());
  assert.deepEqual(q.routeLabels, ["Meteora DLMM", "Orca"]);
  _clearQuoteCache();
});

test("Jupiter spoofed mint echo, bad amounts, errors, timeouts => honest indicative_fallback", async () => {
  const cases = [
    async () => jsonResponse({ inputMint: USDC_SOL, outputMint: WSOL, outAmount: "1" }), // mismatched mints
    async () => jsonResponse({ inputMint: WSOL, outputMint: USDC_SOL, outAmount: "-5" }),
    async () => jsonResponse({ inputMint: WSOL, outputMint: USDC_SOL, outAmount: "1e9" }),
    async () => jsonResponse({ inputMint: WSOL, outputMint: USDC_SOL, outAmount: 1.5 }),
    async () => jsonResponse({ inputMint: WSOL, outputMint: USDC_SOL, outAmount: "0" }),
    async () => jsonResponse({ error: "rate limited" }, 429),
    async () => new Response("<html>not json</html>", { status: 200 }),
    async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; },
    async () => { throw new Error("ECONNREFUSED"); },
  ];
  for (const fetchImpl of cases) {
    _clearQuoteCache();
    const q = await getSwapQuote({ chain: "solana", fromToken: "SOL", toToken: "USDC", amount: "1" }, { fetchImpl });
    assert.equal(q.quoteSource, "indicative_fallback");
    assert.equal(q.live, false);
    assert.ok(q.note.includes("fallback"));
  }
  _clearQuoteCache();
});

test("mocked Stellar Horizon strict-send: best path, exact 7-decimal math, fallback labeling", async () => {
  _clearQuoteCache();
  const issuer = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
  let seen;
  const fetchImpl = async (url) => {
    seen = new URL(url);
    return jsonResponse({ _embedded: { records: [
      { destination_asset_type: "credit_alphanum4", destination_asset_code: "USDC", destination_asset_issuer: issuer, destination_amount: "11.5742831", path: [] },
      { destination_asset_type: "credit_alphanum4", destination_asset_code: "USDC", destination_asset_issuer: issuer, destination_amount: "11.6000000", path: [{ asset_type: "native" }] },
      { destination_asset_type: "credit_alphanum4", destination_asset_code: "USDC", destination_asset_issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", destination_asset_code_spoof: true, destination_amount: "99999.0000000", path: [] },
    ] } });
  };
  const q = await getSwapQuote({ chain: "stellar", fromToken: "XLM", toToken: "USDC", amount: "100", slippageBps: "50" }, { fetchImpl });
  assert.equal(seen.hostname, "horizon.stellar.org");
  assert.equal(seen.pathname, "/paths/strict-send");
  assert.equal(seen.searchParams.get("source_asset_type"), "native");
  assert.equal(seen.searchParams.get("source_amount"), "100");
  assert.equal(q.quoteSource, "stellar_horizon_live");
  assert.equal(q.outAmount, "116000000"); // best valid record; spoofed issuer ignored
  assert.equal(q.minOutAmount, "115420000");
  assert.deepEqual(q.routeLabels, ["XLM", "XLM", "USDC"]);

  _clearQuoteCache();
  const t = await getSwapQuote({ chain: "stellar", fromToken: "XLM", toToken: "USDC-TESTNET", amount: "100" }, { fetchImpl: async (url) => { assert.equal(new URL(url).hostname, "horizon-testnet.stellar.org"); throw new Error("down"); } });
  assert.equal(t.quoteSource, "indicative_fallback");
  assert.equal(t.live, false);

  await rejects(() => getSwapQuote({ chain: "stellar", fromToken: "USDC", toToken: "USDC-TESTNET", amount: "1" }, { fetchImpl }), "cross_network_pair");
  _clearQuoteCache();
});

test("Base quotes are labeled curated indicative and never claim live", async () => {
  const q = await getSwapQuote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount: "0.5" }, { fetchImpl: async () => { throw new Error("no network"); } });
  assert.equal(q.quoteSource, "base_curated_indicative");
  assert.equal(q.live, false);
  assert.equal(q.amountIn, "500000000000000000");
  const out = BigInt(q.outAmount);
  assert.equal(BigInt(q.minOutAmount), (out * 9950n) / 10000n);
  await rejects(() => getSwapQuote({ chain: "base", fromToken: "ETH", toToken: "0x" + "1".repeat(40), amount: "1" }), "custom_token_quote_unsupported_on_base");
});

test("custom token resolution cannot be confused with curated symbols via prototype keys", () => {
  for (const ref of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    assert.throws(() => resolveToken("solana", ref), (e) => e instanceof SwapError);
  }
});

// ---------------- HTTP-level checks ----------------

const PORT = 34791;
function request(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const h = payload == null ? { ...headers } : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)), ...headers };
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

let child;
test.before(async () => {
  child = spawn(process.execPath, ["--experimental-strip-types", "server/index.mjs"], {
    cwd: root, env: { ...process.env, ENABLE_MAINNET_SWAP: "true", PORT: String(PORT), CIPHDOCKS_DB_PATH: path.join(root, "data", "test-swap-" + PORT + ".wal") }, stdio: ["ignore", "pipe", "pipe"],
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await request("GET", "/api/health")).status === 200) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
test.after(() => { if (child) child.kill("SIGKILL"); });

test("HTTP: tokens endpoint lists all three chains; bad chain 400", async () => {
  const r = await request("GET", "/api/swap/tokens");
  assert.equal(r.status, 200);
  const d = JSON.parse(r.body);
  assert.deepEqual(d.chains.map((c) => c.chain), ["solana", "stellar", "base"]);
  const s = await request("GET", "/api/swap/tokens?chain=stellar");
  assert.equal(JSON.parse(s.body).tokens.length, 5);
  assert.equal((await request("GET", "/api/swap/tokens?chain=../../etc")).status, 400);
  assert.equal((await request("POST", "/api/swap/tokens")).status, 405);
});

test("HTTP: quote validation errors return 400 with codes", async () => {
  const post = (b) => request("POST", "/api/swap/quote", b);
  let r = await post({ chain: "solana", fromToken: "SOL", toToken: "SOL", amount: "1" });
  assert.equal(r.status, 400); assert.equal(JSON.parse(r.body).error, "same_token");
  r = await post({ chain: "solana", fromToken: "SOL", toToken: "USDC", amount: "-1" });
  assert.equal(r.status, 400);
  r = await post({ chain: "solana", fromToken: "SOL", toToken: "USDC", amount: "1", slippageBps: 3 });
  assert.equal(JSON.parse(r.body).error, "slippage_out_of_range");
  r = await post({ chain: "solana", fromToken: "SOL", toToken: "USDC", amount: "1", slippageBps: 5001 });
  assert.equal(r.status, 400);
  r = await post([{ chain: "solana" }]);
  assert.equal(r.status, 400);
  r = await request("POST", "/api/swap/quote", "{bad json");
  assert.equal(r.status, 400);
  r = await request("POST", "/api/swap/quote", "chain=solana", { "content-type": "text/plain" });
  assert.equal(r.status, 415);
  r = await request("POST", "/api/swap/quote", { chain: "base", fromToken: "ETH", toToken: "USDC", amount: "x".repeat(5000) });
  assert.equal(r.status, 413);
  r = await request("GET", "/api/swap/quote?chain=base&fromToken=ETH&toToken=USDC&amount=1&amount=2");
  assert.equal(r.status, 400);
  r = await request("GET", "/api/swap/quote?chain=base&fromToken=ETH&toToken=DAI&amount=1");
  assert.equal(r.status, 200);
  const baseQuote = JSON.parse(r.body);
  assert.ok(["kyberswap_live", "base_curated_indicative"].includes(baseQuote.quoteSource));
  assert.equal(baseQuote.live, baseQuote.quoteSource === "kyberswap_live");
  assert.equal(baseQuote.platformFeeBps, 0);
  assert.equal((await request("DELETE", "/api/swap/quote")).status, 405);
});

test("HTTP: validate-token rejects spoofed/malformed addresses with 400", async () => {
  for (const b of [
    { chain: "solana", address: "http://169.254.169.254/" },
    { chain: "base", address: "0x1234" },
    { chain: "stellar", address: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA4" },
    { chain: "solana", address: WSOL + "\u0000" },
  ]) {
    const r = await request("POST", "/api/swap/validate-token", b);
    assert.equal(r.status, 400, JSON.stringify(b));
  }
  assert.equal((await request("GET", "/api/swap/validate-token")).status, 405);
});

test("HTTP: plain / has zero Live Tour text", async () => {
  const r = await request("GET", "/");
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.body, /Live Tour/i);
});

test("chain-specific amount limits: Base accepts 18-decimal amounts above u64; Solana rejects u64 overflow", async () => {
  let calls = 0;
  const noNet = async () => { calls++; throw new Error("offline"); };
  for (const amount of ["0.01", "20", "25"]) {
    const q = await getSwapQuote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount }, { fetchImpl: noNet });
    assert.equal(q.amountIn, parseAmountToBaseUnits(amount, 18, "base").toString());
    assert.equal(q.amountInFormatted, amount);
    assert.ok(BigInt(q.outAmount) > 0n);
  }
  const q25 = await getSwapQuote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount: "25" }, { fetchImpl: noNet });
  assert.equal(q25.amountIn, "25000000000000000000");
  assert.equal(q25.outAmountFormatted, "79760");

  for (const fromToken of ["DAI", "AERO"]) {
    const q = await getSwapQuote({ chain: "base", fromToken, toToken: "USDC", amount: "100" }, { fetchImpl: noNet });
    assert.equal(q.amountIn, (100n * 10n ** 18n).toString());
  }

  assert.equal(parseAmountToBaseUnits("1000000000000", 18, "base"), 10n ** 30n);
  await rejects(() => getSwapQuote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount: "1000000000000.000000000000000001" }, { fetchImpl: noNet }), "amount_overflow");
  await rejects(() => getSwapQuote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount: "0.0000000000000000001" }, { fetchImpl: noNet }), "amount_precision_exceeds_decimals");
  assert.equal(calls, 0);

  assert.equal(parseAmountToBaseUnits("18446744073.709551615", 9, "solana"), (1n << 64n) - 1n);
  for (const amount of ["18446744073.709551616", "18446744074", "999999999999999999999999999999"]) {
    await assert.rejects(
      () => getSwapQuote({ chain: "solana", fromToken: "SOL", toToken: "USDC", amount }, { fetchImpl: noNet }),
      (e) => e instanceof SwapError && e.status === 400 && e.code === "amount_overflow",
    );
  }
  assert.equal(calls, 0, "invalid Solana amounts must be rejected before contacting upstream");
  await rejects(() => getSwapQuote({ chain: "stellar", fromToken: "XLM", toToken: "USDC", amount: "1844674407370.9551616" }, { fetchImpl: noNet }), "amount_overflow");
});

test("swap defaults and amount presets use honest token units", async () => {
  const { DEFAULT_PAIR, DEFAULT_AMOUNT, amountPresets } = await import("../packages/web/src/dex/amounts.ts");
  assert.deepEqual(DEFAULT_AMOUNT, { base: "0.01", solana: "0.1", stellar: "10" });
  const noNet = async () => { throw new Error("offline"); };
  for (const chain of ["base", "solana", "stellar"]) {
    const [fromToken, toToken] = DEFAULT_PAIR[chain];
    const q = await getSwapQuote({ chain, fromToken, toToken, amount: DEFAULT_AMOUNT[chain] }, { fetchImpl: noNet });
    assert.equal(q.amountInFormatted, DEFAULT_AMOUNT[chain]);

    for (const t of registrySnapshot()[chain]) {
      const presets = amountPresets(chain, t.id, t.symbol);
      assert.equal(presets.length, 3);
      const usd = ["USDC", "USDT", "DAI"].includes(t.symbol);
      for (const p of presets) {
        assert.equal(p.label, usd ? "$" + p.value : p.value + " " + t.symbol);
        assert.ok(parseAmountToBaseUnits(p.value, t.decimals, chain) > 0n);
      }
    }
    assert.deepEqual(amountPresets(chain, "__custom__", "USDC"), []);
  }
  assert.deepEqual(amountPresets("base", "ETH", "ETH").map((p) => p.label), ["0.01 ETH", "0.05 ETH", "0.1 ETH"]);
  assert.deepEqual(amountPresets("solana", "SOL", "SOL").map((p) => p.label), ["0.1 SOL", "0.5 SOL", "1 SOL"]);
});

test("testnet contract deployment notice is excluded from the mainnet Swap tab", async () => {
  const fs = await import("node:fs");
  const app = fs.readFileSync(path.join(root, "packages/web/src/App.tsx"), "utf8");
  const uses = app.split("\n").filter((line) => line.includes("<DeploymentBanner"));
  assert.equal(uses.length, 1);
  assert.match(uses[0], /\(tab === "launches" \|\| tab === "agents"\) && <DeploymentBanner/);
});
