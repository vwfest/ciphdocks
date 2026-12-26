// Read-only wallet balance detection. Upstream endpoints are fixed; callers cannot supply RPC URLs.
import {
  SwapError, registrySnapshot, isSolanaMint, isBaseAddress, isStellarAccountId,
  formatBaseUnits, parseStellarAmount,
} from "./swap.mjs";

export const BALANCE_TIMEOUT_MS = 5500;
export const MAX_BALANCE_BYTES = 2 * 1024 * 1024;
const MAX_RETURNED_UNVERIFIED = 200;
const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPL2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const U64 = (1n << 64n) - 1n;

const NETWORKS = {
  solana: {
    mainnet: { network: "mainnet", url: "https://api.mainnet-beta.solana.com" },
    devnet: { network: "devnet", url: "https://api.devnet.solana.com" },
  },
  stellar: {
    mainnet: { network: "mainnet", url: "https://horizon.stellar.org" },
    testnet: { network: "testnet", url: "https://horizon-testnet.stellar.org" },
  },
  base: {
    mainnet: { network: "mainnet", url: "https://mainnet.base.org" },
    testnet: { network: "sepolia", url: "https://sepolia.base.org" },
    sepolia: { network: "sepolia", url: "https://sepolia.base.org" },
  },
};
const ALLOWED_ORIGINS = new Set(Object.values(NETWORKS).flatMap((n) => Object.values(n).map((x) => x.url)));
const own = (o, k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);
const obj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const bad = () => { throw new Error("upstream_bad_response"); };

export function validateBalanceInput(input) {
  if (!obj(input)) throw new SwapError(400, "invalid_request");
  for (const k of Object.keys(input)) {
    if (!["chain", "address", "network", "includeUnverified"].includes(k)) throw new SwapError(400, "unsupported_parameter");
  }
  const { chain, address } = input;
  if (!own(NETWORKS, chain)) throw new SwapError(400, "invalid_chain");
  const requested = input.network === undefined ? "mainnet" : input.network;
  if (!own(NETWORKS[chain], requested)) throw new SwapError(400, "invalid_network");
  const valid = chain === "solana" ? isSolanaMint(address) : chain === "stellar" ? isStellarAccountId(address) : isBaseAddress(address);
  if (!valid) throw new SwapError(400, "invalid_address");
  const inc = input.includeUnverified === undefined ? "false" : input.includeUnverified;
  if (inc !== "true" && inc !== "false") throw new SwapError(400, "invalid_include_unverified");
  return { chain, address: chain === "base" ? address.toLowerCase() : address, ...NETWORKS[chain][requested], includeUnverified: inc === "true" };
}

export function balanceInputFromSearch(sp) {
  const input = {};
  for (const [k, v] of sp) {
    if (!["chain", "address", "network", "includeUnverified"].includes(k)) throw new SwapError(400, "unsupported_parameter");
    if (own(input, k)) throw new SwapError(400, "duplicate_parameter");
    input[k] = v;
  }
  return input;
}

function cancel(body) {
  try { Promise.resolve(body?.cancel?.()).catch(() => {}); } catch {}
}

async function fetchBounded(url, init, ctx, allow404 = false) {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username || u.password || u.port || !ALLOWED_ORIGINS.has(u.origin)) throw new Error("upstream_not_allowed");
  if (ctx.controller.signal.aborted) throw new Error("upstream_timeout");

  let reader;
  let timer;
  let expired = false;
  const controller = new AbortController();
  let fail;
  const timeout = new Promise((_, reject) => {
    fail = () => {
      expired = true;
      controller.abort();
      if (reader) cancel(reader);
      const e = new Error("upstream_timeout");
      e.name = "TimeoutError";
      reject(e);
    };
    timer = setTimeout(fail, Math.max(0, ctx.deadline - Date.now()));
    ctx.controller.signal.addEventListener("abort", fail, { once: true });
  });

  const work = (async () => {
    const res = await ctx.fetchImpl(u.toString(), {
      ...init,
      redirect: "error",
      signal: controller.signal,
      headers: { accept: "application/json", ...(init.headers || {}) },
    });
    if (expired) { cancel(res.body); throw new Error("upstream_timeout"); }
    if (allow404 && res.status === 404) { cancel(res.body); return null; }
    if (!res.ok) { cancel(res.body); throw new Error("upstream_unavailable"); }
    const declared = res.headers?.get?.("content-length");
    if (declared && Number(declared) > MAX_BALANCE_BYTES) { cancel(res.body); throw new Error("upstream_too_large"); }
    if (!res.body) throw new Error("upstream_bad_response");
    reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (expired) throw new Error("upstream_timeout");
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BALANCE_BYTES) { cancel(reader); throw new Error("upstream_too_large"); }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"), (_key, value, context) => {
      if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value) && context && typeof context.source === "string" && /^[0-9]+$/.test(context.source)) {
        return context.source;
      }
      return value;
    });
  })();

  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    ctx.controller.signal.removeEventListener("abort", fail);
  }
}

function post(body) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function rpc(url, method, params, ctx) {
  const data = await fetchBounded(url, post({ jsonrpc: "2.0", id: 1, method, params }), ctx);
  if (!obj(data) || data.jsonrpc !== "2.0" || data.id !== 1 || data.error || !Object.prototype.hasOwnProperty.call(data, "result")) bad();
  return data.result;
}

function uint(v, max = U64) {
  let n;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) n = BigInt(v);
  else if (typeof v === "string" && /^[0-9]{1,78}$/.test(v)) n = BigInt(v);
  else return bad();
  if (n > max) return bad();
  return n;
}

function hexUint(v, token = false) {
  if (typeof v !== "string") return bad();
  if (token ? !/^0x[0-9a-fA-F]{64}$/.test(v) : !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(v)) return bad();
  return BigInt(v);
}

function entry(t, amount, extra = {}) {
  const spendable = extra.spendable ?? amount;
  return {
    symbol: t.symbol,
    name: t.name,
    address: t.address,
    decimals: t.decimals,
    rawBalance: amount.toString(),
    formattedBalance: formatBaseUnits(amount, t.decimals),
    verified: t.verified === true,
    isNative: extra.isNative === true,
    gasReserveSuggested: extra.reserve === undefined ? "0" : formatBaseUnits(extra.reserve, t.decimals),
    tokenId: t.id ?? null,
    spendableRawBalance: spendable.toString(),
    ...(extra.frozen ? { frozen: true } : {}),
  };
}

function curatedFor(chain, network) {
  return registrySnapshot()[chain].filter((t) => t.native || t.network === network);
}

function nativeEntry(chain, amount, reserve) {
  const t = registrySnapshot()[chain].find((x) => x.native);
  const names = { solana: "Solana", stellar: "Stellar Lumens", base: "Ether" };
  return entry({ ...t, name: names[chain], address: "native" }, amount, { isNative: true, reserve });
}

async function scanSolana(p, ctx) {
  const programs = [SPL, SPL2022];
  const results = await Promise.allSettled([
    rpc(p.url, "getBalance", [p.address, { commitment: "confirmed" }], ctx),
    ...programs.map((programId) => rpc(p.url, "getTokenAccountsByOwner", [p.address, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }], ctx)),
  ]);
  const balances = [];
  const failed = [];
  let successes = 0;
  try {
    if (results[0].status !== "fulfilled") throw results[0].reason;
    const v = results[0].value;
    if (!obj(v)) bad();
    balances.push(nativeEntry("solana", uint(v.value), 5_000_000n));
    successes++;
  } catch { failed.push("native"); }

  const registry = curatedFor("solana", p.network);
  const aggregated = new Map();
  for (let i = 0; i < programs.length; i++) {
    const program = programs[i];
    const label = i === 0 ? "spl-token" : "token-2022";
    try {
      const r = results[i + 1];
      if (r.status !== "fulfilled") throw r.reason;
      if (!obj(r.value) || !Array.isArray(r.value.value)) bad();
      const local = new Map();
      const seen = new Set();
      for (const a of r.value.value) {
        if (!obj(a) || !obj(a.account) || a.account.owner !== program) bad();
        if (typeof a.pubkey !== "string" || !isSolanaMint(a.pubkey) || seen.has(a.pubkey)) bad();
        seen.add(a.pubkey);
        const parsed = a.account.data?.parsed;
        if (!obj(parsed) || parsed.type !== "account" || !obj(parsed.info)) bad();
        const info = parsed.info;
        if (info.owner !== p.address || !isSolanaMint(info.mint) || !obj(info.tokenAmount)) bad();
        const decimals = info.tokenAmount.decimals;
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) bad();
        if (typeof info.tokenAmount.amount !== "string") bad();
        const amount = uint(info.tokenAmount.amount);
        if (amount === 0n) continue;
        const prev = local.get(info.mint);
        const frozen = info.state === "frozen";
        if (prev) {
          if (prev.decimals !== decimals) bad();
          prev.amount += amount;
          if (!frozen) prev.spendable += amount;
          prev.frozen ||= frozen;
        } else {
          local.set(info.mint, { amount, decimals, spendable: frozen ? 0n : amount, frozen });
        }
      }
      for (const [mint, value] of local) {
        if (aggregated.has(mint)) { failed.push(label); continue; }
        aggregated.set(mint, value);
      }
      successes++;
    } catch { failed.push(label); }
  }

  for (const [mint, v] of aggregated) {
    const known = registry.find((t) => t.address === mint && t.decimals === v.decimals);
    let t;
    if (known?.native) {
      t = { ...known, id: null, symbol: "WSOL", name: "Wrapped SOL" };
    } else if (known) {
      t = known;
    } else {
      t = { symbol: "UNVERIFIED", name: "Unverified token", address: mint, decimals: v.decimals, verified: false, id: null };
    }
    balances.push(entry(t, v.amount, { spendable: v.spendable, frozen: v.frozen }));
  }
  return { balances, failed, successes };
}

async function scanStellar(p, ctx) {
  const data = await fetchBounded(p.url + "/accounts/" + encodeURIComponent(p.address), { method: "GET" }, ctx, true);
  if (data === null) return { balances: [], failed: [], successes: 1, unfunded: true };
  if (!obj(data) || (data.account_id ?? data.id) !== p.address || !Array.isArray(data.balances)) bad();

  const count = (v) => v === undefined ? 0 : Number(uint(v, 1_000_000n));
  const reserveUnits = Math.max(0, 2 + count(data.subentry_count) + count(data.num_sponsoring) - count(data.num_sponsored));
  const baseReserve = BigInt(reserveUnits) * 5_000_000n + 100_000n; // 0.01 XLM fee buffer
  const registry = curatedFor("stellar", p.network);
  const balances = [];
  const failed = [];
  let nativeSeen = false;
  const seen = new Set();

  for (const b of data.balances) {
    try {
      if (!obj(b)) bad();
      const amount = parseStellarAmount(b.balance);
      const liabilities = b.selling_liabilities === undefined ? 0n : parseStellarAmount(b.selling_liabilities);
      if (b.asset_type === "native") {
        if (nativeSeen) bad();
        nativeSeen = true;
        balances.push(nativeEntry("stellar", amount, baseReserve + liabilities));
        continue;
      }
      let address;
      let t;
      if (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") {
        const max = b.asset_type === "credit_alphanum4" ? 4 : 12;
        if (typeof b.asset_code !== "string" || !/^[A-Za-z0-9]+$/.test(b.asset_code) || b.asset_code.length > max || !isStellarAccountId(b.asset_issuer)) bad();
        address = b.asset_code + ":" + b.asset_issuer;
        t = registry.find((x) => !x.native && x.address === address);
        // Do not display attacker-chosen symbols that could impersonate curated tokens.
        if (!t) t = { symbol: "UNVERIFIED", name: "Unverified token", address, decimals: 7, verified: false, id: null };
      } else if (b.asset_type === "liquidity_pool_shares") {
        if (typeof b.liquidity_pool_id !== "string" || !/^[0-9a-fA-F]{64}$/.test(b.liquidity_pool_id)) bad();
        address = "liquidity_pool:" + b.liquidity_pool_id;
        t = { symbol: "LP", name: "Unverified liquidity pool shares", address, decimals: 7, verified: false, id: null };
      } else bad();
      if (seen.has(address)) bad();
      seen.add(address);
      const unauthorized = b.is_authorized === false;
      balances.push(entry(t, amount, {
        spendable: unauthorized ? 0n : amount > liabilities ? amount - liabilities : 0n,
        frozen: unauthorized,
      }));
    } catch {
      if (!failed.includes("stellar-balances")) failed.push("stellar-balances");
    }
  }
  if (!nativeSeen && !failed.includes("native")) failed.push("native");
  return { balances, failed, successes: 1, accountExists: true };
}

async function scanBase(p, ctx) {
  const registry = curatedFor("base", p.network);
  const native = registry.find((t) => t.native);
  const tokens = registry.filter((t) => !t.native);
  if (p.network === "mainnet" && native) {
    tokens.push({ ...native, id: null, symbol: "WETH", name: "Wrapped Ether" });
  }
  const data = "0x70a08231" + p.address.slice(2).padStart(64, "0");
  const calls = [
    { jsonrpc: "2.0", id: 0, method: "eth_getBalance", params: [p.address, "latest"] },
    ...tokens.map((t, i) => ({ jsonrpc: "2.0", id: i + 1, method: "eth_call", params: [{ to: t.address, data }, "latest"] })),
  ];
  const response = await fetchBounded(p.url, post(calls), ctx);
  if (!Array.isArray(response) || response.length > calls.length) bad();
  const byId = new Map();
  for (const r of response) {
    if (!obj(r) || r.jsonrpc !== "2.0" || !Number.isInteger(r.id) || r.id < 0 || r.id >= calls.length || byId.has(r.id)) bad();
    byId.set(r.id, r);
  }
  const balances = [];
  const failed = [];
  let successes = 0;
  for (let i = 0; i < calls.length; i++) {
    try {
      const r = byId.get(i);
      if (!r || r.error) bad();
      const amount = hexUint(r.result, i !== 0);
      balances.push(i === 0 ? nativeEntry("base", amount, 500_000_000_000_000n) : entry(tokens[i - 1], amount));
      successes++;
    } catch {
      failed.push(i === 0 ? "native" : tokens[i - 1].symbol);
    }
  }
  return { balances, failed, successes };
}

const cache = new Map();
const inflight = new Map();
const CACHE_TTL = 10_000;
const CACHE_MAX = 200;
const MAX_INFLIGHT = 40;

export function _clearBalanceCache() {
  cache.clear();
}

async function scan(p, options) {
  const timeoutMs = options.timeoutMs ?? BALANCE_TIMEOUT_MS;
  const ctx = {
    fetchImpl: options.fetchImpl ?? fetch,
    controller: new AbortController(),
    deadline: Date.now() + timeoutMs,
  };
  let result;
  try {
    result = p.chain === "solana" ? await scanSolana(p, ctx) : p.chain === "stellar" ? await scanStellar(p, ctx) : await scanBase(p, ctx);
  } catch (e) {
    throw new SwapError(e?.name === "TimeoutError" ? 503 : 502, e?.name === "TimeoutError" ? "upstream_timeout" : "balance_upstream_unavailable");
  } finally {
    ctx.controller.abort();
  }
  if (!result.successes) {
    const timedOut = Date.now() >= ctx.deadline;
    throw new SwapError(timedOut ? 503 : 502, timedOut ? "upstream_timeout" : "balance_upstream_unavailable");
  }
  const balances = result.balances.filter((b) => BigInt(b.rawBalance) > 0n);
  balances.sort((a, b) => Number(b.isNative) - Number(a.isNative) || Number(b.verified) - Number(a.verified));
  return {
    chain: p.chain,
    network: p.network,
    address: p.address,
    source: p.chain === "stellar" ? "stellar_horizon" : p.chain === "solana" ? "solana_rpc" : "base_rpc",
    funded: !result.unfunded && (result.accountExists === true || balances.length > 0),
    balances,
    partial: result.failed.length > 0,
    failedComponents: [...new Set(result.failed)],
    fetchedAt: new Date().toISOString(),
    readOnly: true,
  };
}

export async function getWalletBalances(input, options = {}) {
  const p = validateBalanceInput(input);
  const key = [p.chain, p.network, p.address].join(":");
  const useCache = options.cache ?? !options.fetchImpl;
  let result;
  if (useCache) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL) result = hit.value;
    else {
      cache.delete(key);
      if (!inflight.has(key)) {
        if (inflight.size >= MAX_INFLIGHT) throw new SwapError(503, "balance_capacity_exceeded");
        const promise = scan(p, options).then((value) => {
          if (!value.partial) {
            if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
            cache.set(key, { at: Date.now(), value });
          }
          return value;
        }).finally(() => inflight.delete(key));
        inflight.set(key, promise);
      }
      result = await inflight.get(key);
    }
  } else {
    result = await scan(p, options);
  }
  const unverified = result.balances.filter((b) => !b.verified);
  const balances = p.includeUnverified
    ? [...result.balances.filter((b) => b.verified), ...unverified.slice(0, MAX_RETURNED_UNVERIFIED)]
    : result.balances.filter((b) => b.verified);
  return {
    ...structuredClone(result),
    balances: structuredClone(balances),
    unverifiedCount: unverified.length,
    ...(p.includeUnverified && unverified.length > MAX_RETURNED_UNVERIFIED ? { truncated: true } : {}),
  };
}
