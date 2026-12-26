// Non-custodial swap transaction builder and signed-transaction relay.
// The server only builds unsigned transactions. Users sign in their own wallets.
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  SwapError, normalizeChain, resolveToken, parseAmountToBaseUnits, formatBaseUnits,
  applySlippage, parseStellarAmount, isSolanaMint, isStellarAccountId, isBaseAddress,
  isStellarAsset, base58Decode,
} from "./swap.mjs";
import {
  WSOL, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, ATA_PROGRAM, JUPITER_PROGRAM, SYSTEM_PROGRAM,
  COMPUTE_BUDGET_PROGRAM, base58Encode, deriveAssociatedTokenAccount, parseSolanaTransaction,
  encodeStellarSwap, parseStellarSwap, stellarTransactionHash, verifyEd25519, STELLAR_PASSPHRASES,
} from "./swap-codecs.mjs";

export const DEFAULT_SOLANA_FEE_WALLET = null;
export const BASE_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const BASE_EXECUTOR = "0x8f10b468b06c6fd214b65f87778827f7d113f996";
const BASE_NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const SOL_RPC = "https://api.mainnet-beta.solana.com";
const BASE_RPC = "https://mainnet.base.org";
const HORIZON = { mainnet: "https://horizon.stellar.org", testnet: "https://horizon-testnet.stellar.org" };
const JUP = "https://lite-api.jup.ag/swap/v1";
const KYBER = "https://aggregator-api.kyberswap.com/base/api/v1";
const HOSTS = new Set([
  "api.mainnet-beta.solana.com", "mainnet.base.org", "horizon.stellar.org",
  "horizon-testnet.stellar.org", "lite-api.jup.ag", "aggregator-api.kyberswap.com",
]);
const U64 = (1n << 64n) - 1n;
const I64 = (1n << 63n) - 1n;
export const MISSING_FEE_NOTE = "Fee account not yet initialized for this output token; 0% platform fee applied";
export const BASE_UNAVAILABLE = "Base on-chain swap execution is unavailable for this network or configuration. It requires a Base DEX router/aggregator API key or a live Base Sepolia router deployment.";

const obj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = (status, code, message) => { throw new SwapError(status, code, message); };
const bad = (code = "upstream_bad_response") => fail(502, code);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const lower = (s) => typeof s === "string" ? s.toLowerCase() : "";

function uint(v, max = U64, code = "upstream_bad_amount") {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) v = String(v);
  if (typeof v !== "string" || !/^[0-9]{1,78}$/.test(v)) bad(code);
  const n = BigInt(v);
  if (n > max) bad(code);
  return n;
}
const post = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const UNSUPPORTED_FEE_NOTE = "0% platform fee on Token-2022 / unsupported fee routes";
const unsupportedFee = () => ({ platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null, feeNote: UNSUPPORTED_FEE_NOTE });

export const JUPITER_ERROR_MESSAGES = Object.freeze({
  insufficient_liquidity: "There is not enough liquidity for this swap. Try a smaller amount or a different token pair.",
  swap_route_expired: "The swap route expired or the price moved. Refresh the quote and try again.",
  token_2022_restriction: "Jupiter rejected this swap because of a Token-2022 restriction. Try a different token pair.",
  insufficient_balance: "Insufficient balance for this swap and its network fees.",
  token_not_tradable: "Jupiter cannot trade one of the selected tokens right now.",
  swap_amount_too_small: "The swap amount is too small.",
  rate_limited: "The swap service is receiving too many requests. Please wait a moment and try again.",
  jupiter_swap_rejected: "Jupiter rejected this swap request. Refresh the quote or try a different amount or token pair.",
});

function jupiterFailure(status, data) {
  const text = obj(data)
    ? [data.errorCode, data.error, data.message].filter((v) => typeof v === "string").join(" ").slice(0, 2000).toLowerCase()
    : "";
  let code = null;
  if (status === 429) code = "rate_limited";
  else if (status >= 400 && status < 500) {
    if (/insufficient[_ ]?(funds|balance|lamports)|not enough (sol|funds|balance)|no record of a prior credit/.test(text)) code = "insufficient_balance";
    else if (/token[_ -]?2022|transfer[_ ]?hook|transfer[_ ]?fee|non[_ -]?transferable/.test(text)) code = "token_2022_restriction";
    else if (/expir|blockhash|slippage|price (moved|changed)|stale/.test(text)) code = "swap_route_expired";
    else if (/liquidity|no routes|could_not_find_any_route|could not find any route|no_routes|route.*not found/.test(text)) code = "insufficient_liquidity";
    else if (/not[_ ]tradable|token_not_supported|unsupported token|invalid mint/.test(text)) code = "token_not_tradable";
    else if (/too small|amount.*zero|dust/.test(text)) code = "swap_amount_too_small";
    else code = "jupiter_swap_rejected";
  }
  const e = code
    ? new SwapError(status === 429 ? 429 : 422, code, JUPITER_ERROR_MESSAGES[code])
    : new SwapError(502, "swap_upstream_unavailable");
  e.upstreamStatus = status;
  e.jupiter = true;
  if (code) e.details = { message: JUPITER_ERROR_MESSAGES[code] };
  return e;
}

function canFallbackFee(e) {
  return e instanceof SwapError && e.jupiter === true &&
    [400, 404, 409, 410, 422].includes(e.upstreamStatus) &&
    e.code !== "insufficient_balance";
}

async function request(fetchImpl, url, init = {}, options = {}) {
  try {
    return await requestOnce(fetchImpl, url, init, options);
  } catch (e) {
    // Only unsigned swap preparation and read-only Solana calls opt into retries.
    if (!options.retry || !(e instanceof SwapError)) throw e;
    const transient = [429, 502, 503, 504].includes(e.upstreamStatus) ||
      (e.upstreamStatus === undefined && e.code === "swap_upstream_unavailable");
    if (!transient || e.retryDelay > 2000) throw e;
    await new Promise((resolve) => setTimeout(resolve, e.retryDelay ?? 400));
    return requestOnce(fetchImpl, url, init, options);
  }
}

async function requestOnce(fetchImpl, url, init = {}, { allowError = false, timeout = 8000, jupiter = false } = {}) {
  const u = new URL(url);
  if (u.protocol !== "https:" || !HOSTS.has(u.hostname) || u.username || u.password || u.port) throw new Error("upstream_not_allowed");
  let res;
  try {
    res = await fetchImpl(u.toString(), {
      ...init, redirect: "error", signal: AbortSignal.timeout(timeout),
      headers: { accept: "application/json", ...(init.headers || {}) },
    });
    const jupiterError = jupiter && !res.ok;
    if (!res.ok && !allowError && !jupiterError) {
      await res.body?.cancel?.().catch(() => {});
      const e = new SwapError(res.status === 404 ? 404 : 502, res.status === 404 ? "upstream_not_found" : "swap_upstream_unavailable");
      e.upstreamStatus = res.status;
      throw e;
    }
    const limit = 1024 * 1024;
    if (Number(res.headers?.get?.("content-length") || 0) > limit) bad("upstream_too_large");
    let text = "";
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel().catch(() => {}); bad("upstream_too_large"); }
        chunks.push(Buffer.from(value));
      }
      text = Buffer.concat(chunks).toString("utf8");
    } else {
      text = await res.text();
      if (text.length > limit) bad("upstream_too_large");
    }
    if (jupiterError) {
      let data = null;
      try { data = JSON.parse(text); } catch {}
      const e = jupiterFailure(res.status, data);
      const retryAfter = res.headers?.get?.("retry-after");
      if (retryAfter && /^[0-9]{1,6}$/.test(retryAfter)) e.retryDelay = Number(retryAfter) * 1000;
      throw e;
    }
    let data;
    try { data = JSON.parse(text); } catch { bad(); }
    return allowError ? { ok: res.ok, status: res.status, data } : data;
  } catch (e) {
    if (e instanceof SwapError) {
      if (res && !res.ok && e.upstreamStatus === undefined) e.upstreamStatus = res.status;
      throw e;
    }
    if (e?.name === "TimeoutError" || e?.name === "AbortError") fail(504, "upstream_timeout");
    fail(502, "swap_upstream_unavailable");
  }
}

async function rpc(fetchImpl, url, method, params) {
  const readOnlySolana = url === SOL_RPC && ["getAccountInfo", "getMultipleAccounts", "getBalance", "getTokenAccountsByOwner"].includes(method);
  const d = await request(fetchImpl, url, post({ jsonrpc: "2.0", id: 1, method, params }), { retry: readOnlySolana });
  if (!obj(d) || d.error || !Object.prototype.hasOwnProperty.call(d, "result")) {
    if (obj(d?.error)) {
      const text = JSON.stringify(d.error).toLowerCase();
      if (/insufficient|no record of a prior credit|attempt to debit/.test(text)) fail(422, "insufficient_balance");
      if (/blockhash not found|block height exceeded/.test(text)) fail(422, "transaction_expired");
    }
    bad("rpc_error");
  }
  return d.result;
}
const solRpc = (f, method, params) => rpc(f, SOL_RPC, method, params);

export function platformFeeConfig(env = process.env) {
  const raw = env.CIPHDOCKS_SWAP_FEE_BPS;
  let bps = 25;
  if (raw !== undefined && raw !== "") {
    if (typeof raw !== "string" || !/^-?[0-9]{1,12}$/.test(raw.trim())) fail(503, "invalid_fee_configuration");
    bps = Math.min(100, Math.max(0, Number(raw.trim())));
  }
  const rawWallet = env.CIPHDOCKS_SOLANA_FEE_RECIPIENT ?? env.CIPHDOCKS_SOLANA_FEE_WALLET ?? "";
  const wallet = typeof rawWallet === "string" ? rawWallet.trim() : "";
  if (!wallet) {
    return { bps: 0, wallet: null };
  }
  if (!isSolanaMint(wallet) || wallet === SYSTEM_PROGRAM) fail(503, "invalid_fee_configuration");
  return { bps, wallet };
}

function onlyKeys(input, allowed) {
  if (!obj(input)) fail(400, "invalid_request");
  for (const k of Object.keys(input)) {
    if (!allowed.includes(k)) fail(400, "unsupported_parameter");
  }
}

function executionSlippage(v) {
  if (v === undefined) return 50;
  let n = v;
  if (typeof v === "string" && /^[0-9]{1,3}$/.test(v)) n = Number(v);
  if (typeof n !== "number" || !Number.isInteger(n)) {
    if (typeof v === "string" && /^[0-9]{4,10}$/.test(v)) fail(400, "slippage_out_of_range");
    fail(400, "invalid_slippage");
  }
  if (n < 1 || n > 500) fail(400, "slippage_out_of_range");
  return n;
}

function amountSyntax(a) {
  if (typeof a === "number") fail(400, "amount_must_be_string");
  if (typeof a !== "string" || a.length === 0 || a.length > 40 || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(a)) fail(400, "invalid_amount");
  if (!/[1-9]/.test(a)) fail(400, "amount_must_be_positive");
}

function parseAmount(chain, amount, decimals) {
  if (chain !== "base") {
    const n = parseAmountToBaseUnits(amount, decimals);
    if (chain === "stellar" && n > I64) fail(400, "amount_overflow");
    return n;
  }
  const [w, f = ""] = amount.split(".");
  if (f.length > decimals) fail(400, "amount_precision_exceeds_decimals");
  const n = BigInt(w + f.padEnd(decimals, "0"));
  if (n <= 0n) fail(400, "amount_must_be_positive");
  if (n >= (1n << 128n)) fail(400, "amount_overflow");
  return n;
}

export function validateExecutionInput(input) {
  onlyKeys(input, ["chain", "network", "userPublicKey", "fromToken", "toToken", "amount", "slippageBps", "minOutAmount", "expectedPlatformFeeBps"]);
  const chain = normalizeChain(input.chain);
  const user = input.userPublicKey;
  const validUser = chain === "solana" ? isSolanaMint(user) && user !== SYSTEM_PROGRAM
    : chain === "stellar" ? isStellarAccountId(user)
    : isBaseAddress(user) && !/^0x0{40}$/i.test(user);
  if (!validUser) fail(400, "invalid_user_public_key");
  if (input.fromToken === undefined || input.toToken === undefined) fail(400, "missing_token");

  const allowed = { solana: ["mainnet"], stellar: ["mainnet", "testnet"], base: ["mainnet", "sepolia", "testnet"] }[chain];
  let network = input.network;
  if (network !== undefined && (typeof network !== "string" || !allowed.includes(network))) fail(400, "invalid_network");
  if (chain === "base" && network === "testnet") network = "sepolia";

  const resolve = (ref, net) => {
    if (chain === "stellar" && net === "testnet" && typeof ref === "string" && ref.toUpperCase() === "USDC") return resolveToken(chain, "USDC-TESTNET");
    if (chain === "base" && net === "sepolia" && typeof ref === "string" && ref.toUpperCase() === "USDC") return resolveToken(chain, "USDC-SEPOLIA");
    return resolveToken(chain, ref);
  };
  if (network === undefined) {
    const a = resolve(input.fromToken);
    const b = resolve(input.toToken);
    const nets = [a, b].filter((t) => t.verified && !t.native).map((t) => t.network);
    if (new Set(nets).size > 1) fail(400, "cross_network_pair");
    network = nets[0] || "mainnet";
    if (chain === "solana" && network !== "mainnet") fail(400, "invalid_network");
  }
  const from = resolve(input.fromToken, network);
  const to = resolve(input.toToken, network);
  for (const t of [from, to]) {
    if (t.verified && !t.native && t.network !== network) fail(400, "cross_network_pair");
  }
  const key = (t) => chain === "base" ? lower(t.address) : t.address;
  if (key(from) === key(to)) fail(400, "same_token");
  amountSyntax(input.amount);
  const slippageBps = executionSlippage(input.slippageBps);
  if (from.decimals !== null) parseAmount(chain, input.amount, from.decimals);
  if (chain === "base" && (!from.verified || !to.verified)) fail(400, "custom_token_quote_unsupported_on_base");

  let minOutAmount = null;
  if (input.minOutAmount !== undefined) {
    if (typeof input.minOutAmount !== "string" || !/^[1-9][0-9]{0,77}$/.test(input.minOutAmount)) fail(400, "invalid_min_out");
    minOutAmount = BigInt(input.minOutAmount);
  }
  let expectedPlatformFeeBps = null;
  if (input.expectedPlatformFeeBps !== undefined) {
    const e = input.expectedPlatformFeeBps;
    if (!Number.isInteger(e) || e < 0 || e > 100) fail(400, "invalid_expected_fee");
    expectedPlatformFeeBps = e;
  }
  return {
    chain, network, user: chain === "base" ? user.toLowerCase() : user,
    from: { ...from }, to: { ...to }, amount: input.amount, slippageBps, minOutAmount, expectedPlatformFeeBps,
  };
}

function view(t) {
  return { id: t.id, symbol: t.symbol, address: t.address, decimals: t.decimals, verified: t.verified, network: t.network };
}
function summary(p, amountIn, out, min, source, routeLabels, extra = {}) {
  return {
    fromToken: view(p.from), toToken: view(p.to),
    amountIn: amountIn.toString(), amountInFormatted: formatBaseUnits(amountIn, p.from.decimals),
    outAmount: out.toString(), outAmountFormatted: formatBaseUnits(out, p.to.decimals),
    minOutAmount: min.toString(), minOutAmountFormatted: formatBaseUnits(min, p.to.decimals),
    slippageBps: p.slippageBps, quoteSource: source, routeLabels, live: true, ...extra,
  };
}

function mintFromAccount(a) {
  if (!a) fail(400, "custom_token_unresolvable");
  const parsed = a.data?.parsed;
  if (a.executable || ![TOKEN_PROGRAM, TOKEN_2022_PROGRAM].includes(a.owner) || parsed?.type !== "mint" || !obj(parsed.info) || parsed.info.isInitialized !== true) {
    fail(400, "custom_token_unresolvable");
  }
  const decimals = parsed.info.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) fail(400, "unsupported_token_decimals");
  const extensions = Array.isArray(parsed.info.extensions) ? parsed.info.extensions.map((e) => e?.extension) : [];
  if (extensions.some((e) => ["nonTransferable", "transferHook", "transferFeeConfig", "defaultAccountState", "pausableConfig"].includes(e))) {
    fail(422, "unsupported_token_extensions");
  }
  return { decimals, program: a.owner };
}

async function multipleAccounts(f, addresses) {
  const r = await solRpc(f, "getMultipleAccounts", [addresses, { encoding: "jsonParsed", commitment: "confirmed" }]);
  if (!obj(r) || !Array.isArray(r.value) || r.value.length !== addresses.length) bad("rpc_bad_response");
  return r.value;
}

export function validateJupiterTransaction(encoded, p, amountIn, quote, fee) {
  let tx;
  try { tx = parseSolanaTransaction(encoded); } catch { bad("jupiter_bad_transaction"); }
  if (tx.required !== 1 || tx.keys[0] !== p.user) bad("jupiter_wrong_fee_payer");
  if (tx.signatures.some((s) => s.some((b) => b !== 0))) bad("jupiter_transaction_not_unsigned");

  const wsolAta = deriveAssociatedTokenAccount(p.user, WSOL);
  let swaps = 0;
  let wrapped = 0n;
  let computeLimit = 1_400_000n;
  let computePrice = 0n;
  for (const ix of tx.instructions) {
    const a = ix.accounts.map((i) => tx.keys[i] ?? null);
    const d = ix.data;
    if (ix.program === JUPITER_PROGRAM) {
      swaps++;
      const disc = d.subarray(0, 8).toString("hex");
      if (!["e517cb977ae3ad2a", "c1209b3341d69c81"].includes(disc) || d.length < 8 + 19) bad("jupiter_unsupported_instruction");
      const tail = d.subarray(d.length - 19);
      if (tail.readBigUInt64LE(0) !== amountIn ||
          tail.readBigUInt64LE(8) !== BigInt(quote.outAmount) ||
          tail.readUInt16LE(16) !== p.slippageBps ||
          tail[18] !== fee.platformFeeBps) bad("jupiter_instruction_mismatch");
      if (!a.includes(p.user)) bad("jupiter_wrong_user");
    } else if (ix.program === COMPUTE_BUDGET_PROGRAM) {
      if (d[0] === 2 && d.length === 5) computeLimit = BigInt(d.readUInt32LE(1));
      else if (d[0] === 3 && d.length === 9) computePrice = d.readBigUInt64LE(1);
      else if (d[0] === 4 && d.length === 5) { /* loaded accounts data size limit */ }
      else bad("jupiter_unexpected_instruction");
    } else if (ix.program === ATA_PROGRAM) {
      if (!(d.length === 0 || (d.length === 1 && (d[0] === 0 || d[0] === 1)))) bad("jupiter_unexpected_instruction");
      if (a[0] !== p.user || a[2] !== p.user || !a[1]) bad("jupiter_unexpected_account");
    } else if (ix.program === SYSTEM_PROGRAM) {
      if (d.length !== 12 || d.readUInt32LE(0) !== 2 || a[0] !== p.user || a[1] !== wsolAta || p.from.address !== WSOL) {
        bad("jupiter_unexpected_transfer");
      }
      wrapped += d.readBigUInt64LE(4);
    } else if (ix.program === TOKEN_PROGRAM || ix.program === TOKEN_2022_PROGRAM) {
      if (ix.program === TOKEN_PROGRAM && d.length === 1 && d[0] === 17 && a[0] === wsolAta) {
        // SyncNative for the user's wrapped SOL account.
      } else if (ix.program === TOKEN_PROGRAM && d.length === 1 && d[0] === 9 && a[0] === wsolAta && a[1] === p.user && a[2] === p.user) {
        // Close the user's wrapped SOL account, returning SOL to the user.
      } else {
        bad("jupiter_unexpected_token_instruction");
      }
    } else {
      bad("jupiter_unexpected_program");
    }
  }
  if (swaps !== 1) bad("jupiter_bad_transaction");
  if (wrapped !== (p.from.address === WSOL ? amountIn : 0n)) bad("jupiter_wrap_mismatch");
  const priority = (computeLimit * computePrice + 999_999n) / 1_000_000n;
  if (priority > 50_000_000n) bad("network_fee_too_high");
  if (fee.platformFeeApplied) {
    const swap = tx.instructions.find((ix) => ix.program === JUPITER_PROGRAM);
    if (!swap.accounts.some((i) => tx.keys[i] === fee.feeAccount)) return { tx, feeAccountNeedsLookup: true, priority };
  }
  return { tx, feeAccountNeedsLookup: false, priority };
}

// Decode only the fields needed to bind Kyber calldata to the user's request.
export function decodeBaseSwap(data) {
  try {
    if (typeof data !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(data) || data.length > 65538) throw new Error();
    if (data.slice(0, 10).toLowerCase() !== "0xe21fd0e9") throw new Error();
    const b = Buffer.from(data.slice(10), "hex");
    const word = (o) => {
      if (!Number.isSafeInteger(o) || o < 0 || o % 32 !== 0 || o + 32 > b.length) throw new Error();
      return BigInt("0x" + b.subarray(o, o + 32).toString("hex"));
    };
    const offset = (o) => {
      const n = word(o);
      if (n > BigInt(b.length)) throw new Error();
      return Number(n);
    };
    const addr = (o) => {
      const n = word(o);
      if (n >= (1n << 160n)) throw new Error();
      return "0x" + n.toString(16).padStart(40, "0");
    };
    const ex = offset(0);
    const desc = ex + offset(ex + 96);
    const array = (field) => {
      const start = desc + offset(desc + field * 32);
      const len = Number(word(start));
      if (!Number.isSafeInteger(len) || len < 0 || len > 32) throw new Error();
      return Array.from({ length: len }, (_, i) => start + 32 + i * 32);
    };
    return {
      callTarget: addr(ex),
      approveTarget: addr(ex + 32),
      srcToken: addr(desc),
      dstToken: addr(desc + 32),
      srcReceivers: array(2).map(addr),
      srcAmounts: array(3).map(word),
      feeReceivers: array(4).map(addr),
      feeAmounts: array(5).map(word),
      dstReceiver: addr(desc + 192),
      amount: word(desc + 224),
      minReturnAmount: word(desc + 256),
      flags: word(desc + 288),
    };
  } catch {
    bad("base_bad_calldata");
  }
}

function stellarAssetFromRecord(r, prefix = "") {
  const type = r?.[prefix + "asset_type"];
  if (type === "native") return "native";
  if (type !== "credit_alphanum4" && type !== "credit_alphanum12") bad("horizon_bad_asset");
  const s = r[prefix + "asset_code"] + ":" + r[prefix + "asset_issuer"];
  if (!isStellarAsset(s) || s === "native" || s === "XLM") bad("horizon_bad_asset");
  const code = r[prefix + "asset_code"];
  if ((type === "credit_alphanum4") !== (code.length <= 4)) bad("horizon_bad_asset");
  return s;
}

function explorer(chain, network) {
  if (chain === "solana") return "https://solscan.io/tx/";
  if (chain === "stellar") return "https://stellar.expert/explorer/" + (network === "testnet" ? "testnet" : "public") + "/tx/";
  return "https://basescan.org/tx/";
}

export function createSwapExecution({ fetchImpl = (...args) => globalThis.fetch(...args), env = process.env, now = () => Date.now() } = {}) {
  const cache = new Map();
  let receiptKey = randomBytes(32); // Ephemeral integrity key for relay receipts; not a blockchain signing key.
  if (env.VERCEL === "1" && env.CIPHDOCKS_SWAP_RECEIPT_SECRET) {
    const secret = env.CIPHDOCKS_SWAP_RECEIPT_SECRET;
    if (!/^[a-fA-F0-9]{64}$/.test(secret)) {
      throw new Error("CIPHDOCKS_SWAP_RECEIPT_SECRET must be 64 hexadecimal characters (32 random bytes)");
    }
    receiptKey = createHmac("sha256", Buffer.from(secret, "hex")).update("ciphdocks-swap-receipt-v1").digest();
  }
  const submitted = new Map();

  function cacheGet(k) {
    const e = cache.get(k);
    if (!e) return undefined;
    if (now() - e.at >= 15_000) { cache.delete(k); return undefined; }
    return e.value;
  }
  function cacheSet(k, value) {
    if (cache.size >= 500) cache.delete(cache.keys().next().value);
    cache.set(k, { at: now(), value });
  }

  async function mintInfo(mint) {
    const k = "mint:" + mint;
    const c = cacheGet(k);
    if (c) return c;
    const r = await solRpc(fetchImpl, "getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
    if (!obj(r) || !Object.prototype.hasOwnProperty.call(r, "value")) bad("rpc_bad_response");
    const info = mintFromAccount(r.value);
    cacheSet(k, info);
    return info;
  }

  async function solanaFee(to) {
    const cfg = platformFeeConfig(env);
    if (cfg.bps === 0 || !cfg.wallet) {
      return { platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null, feeNote: cfg.wallet ? "Platform fee is disabled; 0% platform fee applied" : "0% platform fee (treasury fee recipient not configured)" };
    }
    const mint = to.address;
    let program = TOKEN_PROGRAM;
    if (!to.verified) program = (await mintInfo(mint)).program;
    if (program === TOKEN_2022_PROGRAM) return unsupportedFee();
    const ata = deriveAssociatedTokenAccount(cfg.wallet, mint, program);
    const k = ["fee", cfg.wallet, mint, program].join(":");
    let exists = cacheGet(k);
    if (exists === undefined) {
      try {
        const r = await solRpc(fetchImpl, "getAccountInfo", [ata, { encoding: "jsonParsed", commitment: "confirmed" }]);
        if (!obj(r) || !Object.prototype.hasOwnProperty.call(r, "value")) bad("rpc_bad_response");
        const a = r.value;
        const parsed = a?.data?.parsed;
        exists = Boolean(a && !a.executable && a.owner === program && parsed?.type === "account" &&
          parsed.info?.mint === mint && parsed.info?.owner === cfg.wallet && parsed.info?.state === "initialized");
        cacheSet(k, exists);
      } catch {
        return {
          platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null,
          feeNote: "Fee account could not be verified on-chain; 0% platform fee applied",
        };
      }
    }
    if (!exists) return { platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null, feeNote: MISSING_FEE_NOTE };
    return {
      platformFeeBps: cfg.bps, platformFeeApplied: true, feeRecipient: cfg.wallet, feeAccount: ata,
      feeNote: "Platform fee is deducted from the output token",
    };
  }

  async function jupiter(p, amountIn, fee) {
    const qs = new URLSearchParams({
      inputMint: p.from.address, outputMint: p.to.address, amount: amountIn.toString(),
      slippageBps: String(p.slippageBps), swapMode: "ExactIn",
    });
    if (fee.platformFeeApplied) qs.set("platformFeeBps", String(fee.platformFeeBps));
    const q = await request(fetchImpl, JUP + "/quote?" + qs, {}, { jupiter: true, retry: true });
    if (!obj(q) || q.inputMint !== p.from.address || q.outputMint !== p.to.address ||
        q.inAmount !== amountIn.toString() || q.swapMode !== "ExactIn" || q.slippageBps !== p.slippageBps) bad("jupiter_quote_mismatch");
    const out = uint(q.outAmount);
    const min = uint(q.otherAmountThreshold);
    if (out <= 0n || min <= 0n) fail(422, "swap_amount_too_small");
    const expectedMin = applySlippage(out, p.slippageBps);
    // Allow at most one base unit of upstream rounding difference.
    if (min > out || min + 1n < expectedMin) bad("jupiter_slippage_mismatch");
    if (fee.platformFeeApplied) {
      if (!obj(q.platformFee) || q.platformFee.feeBps !== fee.platformFeeBps) bad("jupiter_fee_mismatch");
      uint(q.platformFee.amount);
    } else if (q.platformFee != null && q.platformFee.feeBps !== 0) {
      bad("jupiter_fee_mismatch");
    }
    if (!Array.isArray(q.routePlan) || q.routePlan.length === 0) fail(422, "no_quote_available");
    return { q, out, min };
  }

  function issueReceipt(chain, network, user, message, expiresAt) {
    const payload = Buffer.from(JSON.stringify({ chain, network, user, hash: sha(message), expiresAt })).toString("base64url");
    const mac = createHmac("sha256", receiptKey).update(payload).digest("base64url");
    return payload + "." + mac;
  }
  function readReceipt(receipt) {
    if (typeof receipt !== "string" || receipt.length > 2048) fail(400, "invalid_swap_receipt");
    const parts = receipt.split(".");
    if (parts.length !== 2) fail(400, "invalid_swap_receipt");
    const expected = Buffer.from(createHmac("sha256", receiptKey).update(parts[0]).digest("base64url"));
    const actual = Buffer.from(parts[1]);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail(400, "invalid_swap_receipt");
    let r;
    try { r = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { fail(400, "invalid_swap_receipt"); }
    if (!obj(r) || typeof r.expiresAt !== "number" || now() > r.expiresAt) fail(400, "transaction_expired");
    return r;
  }

  function checkUserLimits(p, min, fee) {
    if (p.minOutAmount !== null && min < p.minOutAmount) fail(409, "quote_changed");
    if (p.expectedPlatformFeeBps !== null && fee.platformFeeBps > p.expectedPlatformFeeBps) fail(409, "fee_changed");
  }

  async function jupiterWithFallback(p, amountIn, fee) {
    try {
      return { ...(await jupiter(p, amountIn, fee)), fee };
    } catch (e) {
      if (!fee.platformFeeApplied || !canFallbackFee(e)) throw e;
      const free = unsupportedFee();
      return { ...(await jupiter(p, amountIn, free)), fee: free };
    }
  }

  async function buildSolana(p) {
    for (const side of ["from", "to"]) {
      const t = p[side];
      if (!t.verified) {
        const info = await mintInfo(t.address);
        t.decimals = info.decimals;
        t.program = info.program;
        t.network = "mainnet";
      }
    }
    const amountIn = parseAmount("solana", p.amount, p.from.decimals);
    let { q, out, min, fee } = await jupiterWithFallback(p, amountIn, await solanaFee(p.to));
    checkUserLimits(p, min, fee);

    // Check spendable funds before asking the user to sign.
    const balancePromise = (async () => {
      const native = await solRpc(fetchImpl, "getBalance", [p.user, { commitment: "confirmed" }]);
      const lamports = uint(native?.value);
      if (lamports < 5000n + (p.from.address === WSOL ? amountIn : 0n)) fail(422, "insufficient_balance");
      if (p.from.address !== WSOL) {
        const program = p.from.program || TOKEN_PROGRAM;
        const r = await solRpc(fetchImpl, "getTokenAccountsByOwner", [
          p.user, { mint: p.from.address }, { encoding: "jsonParsed", commitment: "confirmed" },
        ]);
        if (!obj(r) || !Array.isArray(r.value)) bad("rpc_bad_response");
        let total = 0n;
        for (const a of r.value) {
          const info = a?.account?.data?.parsed?.info;
          if (a?.account?.owner === program && info?.owner === p.user && info?.mint === p.from.address && info?.state === "initialized") {
            total += uint(info.tokenAmount?.amount);
          }
        }
        if (total < amountIn) fail(422, "insufficient_balance");
      }
      return lamports;
    })();

    const swapBody = () => ({
      quoteResponse: q, userPublicKey: p.user, wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto",
      ...(fee.platformFeeApplied ? { feeAccount: fee.feeAccount } : {}),
    });
    let lamports, s;
    try {
      [lamports, s] = await Promise.all([
        balancePromise, request(fetchImpl, JUP + "/swap", post(swapBody()), { jupiter: true, retry: true }),
      ]);
    } catch (e) {
      if (!fee.platformFeeApplied || !canFallbackFee(e)) throw e;
      lamports = await balancePromise;
      fee = unsupportedFee();
      ({ q, out, min } = await jupiter(p, amountIn, fee));
      checkUserLimits(p, min, fee);
      s = await request(fetchImpl, JUP + "/swap", post(swapBody()), { jupiter: true, retry: true });
    }
    if (!obj(s) || typeof s.swapTransaction !== "string" || !Number.isSafeInteger(s.lastValidBlockHeight) || s.lastValidBlockHeight <= 0) {
      bad("jupiter_bad_transaction");
    }
    const checked = validateJupiterTransaction(s.swapTransaction, p, amountIn, q, fee);
    if (checked.feeAccountNeedsLookup) {
      // Jupiter normally includes the fee account as a static key. Resolve lookup tables if it does not.
      const loaded = await loadLookupAccounts(checked.tx);
      const swap = checked.tx.instructions.find((ix) => ix.program === JUPITER_PROGRAM);
      const all = [...checked.tx.keys, ...loaded];
      if (!swap.accounts.some((i) => all[i] === fee.feeAccount)) bad("jupiter_fee_account_mismatch");
    }
    if (lamports < checked.priority + 5000n + (p.from.address === WSOL ? amountIn : 0n)) fail(422, "insufficient_balance");
    if (s.simulationError) {
      const text = JSON.stringify(s.simulationError).toLowerCase();
      if (/insufficient|no record of a prior credit|attempt to debit/.test(text)) fail(422, "insufficient_balance");
      fail(422, "swap_simulation_failed");
    }
    const expiresAt = now() + 90_000;
    return {
      chain: "solana", network: "mainnet", executionMode: "wallet_sign", userPublicKey: p.user,
      swapTransaction: s.swapTransaction, lastValidBlockHeight: s.lastValidBlockHeight,
      quoteSummary: summary(p, amountIn, out, min, "jupiter_live",
        q.routePlan.slice(0, 8).map((r) => typeof r?.swapInfo?.label === "string" ? r.swapInfo.label.slice(0, 40) : "Jupiter"),
        fee.platformFeeApplied ? {
          platformFeeAmount: String(q.platformFee.amount),
          platformFeeAmountFormatted: formatBaseUnits(BigInt(q.platformFee.amount), p.to.decimals),
        } : {}),
      ...fee, explorerBaseUrl: explorer("solana", "mainnet"), expiresAt,
      broadcastReceipt: issueReceipt("solana", "mainnet", p.user, checked.tx.message, expiresAt),
    };
  }

  async function loadLookupAccounts(tx) {
    const lookups = tx.lookups || [];
    if (!lookups.length) return [];
    const accounts = await multipleAccounts(fetchImpl, lookups.map((l) => l.address));
    const writable = [], readonly = [];
    lookups.forEach((l, i) => {
      const a = accounts[i];
      if (!a || a.owner !== "AddressLookupTab1e1111111111111111111111111" || !Array.isArray(a.data) || a.data[1] !== "base64") bad("jupiter_bad_lookup_table");
      const b = Buffer.from(a.data[0], "base64");
      const get = (idx) => {
        const start = 56 + idx * 32;
        if (start + 32 > b.length) bad("jupiter_bad_lookup_table");
        return base58Encode(b.subarray(start, start + 32));
      };
      writable.push(...l.writable.map(get));
      readonly.push(...l.readonly.map(get));
    });
    return [...writable, ...readonly];
  }

  async function buildStellar(p) {
    p.from.decimals = 7; p.to.decimals = 7;
    const amountIn = parseAmount("stellar", p.amount, 7);
    const host = HORIZON[p.network];
    const params = new URLSearchParams({ destination_assets: p.to.address, source_amount: formatBaseUnits(amountIn, 7) });
    if (p.from.address === "native") params.set("source_asset_type", "native");
    else {
      const [code, issuer] = p.from.address.split(":");
      params.set("source_asset_type", code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12");
      params.set("source_asset_code", code);
      params.set("source_asset_issuer", issuer);
    }
    const accountPromise = request(fetchImpl, host + "/accounts/" + encodeURIComponent(p.user)).catch((e) => {
      if (e instanceof SwapError && e.status === 404) fail(422, "stellar_account_not_found");
      throw e;
    });
    const [paths, account] = await Promise.all([
      request(fetchImpl, host + "/paths/strict-send?" + params),
      accountPromise,
    ]);
    if (!obj(account) || (account.account_id ?? account.id) !== p.user || !Array.isArray(account.balances) ||
        typeof account.sequence !== "string" || !/^[0-9]{1,19}$/.test(account.sequence)) bad("horizon_bad_account");
    const records = paths?._embedded?.records;
    if (!Array.isArray(records)) bad("horizon_bad_response");
    let best = null;
    for (const r of records.slice(0, 50)) {
      try {
        if (stellarAssetFromRecord(r, "source_") !== p.from.address || stellarAssetFromRecord(r, "destination_") !== p.to.address) continue;
        if (parseStellarAmount(r.source_amount) !== amountIn) continue;
        const out = parseStellarAmount(r.destination_amount);
        if (out <= 0n || out > I64 || !Array.isArray(r.path) || r.path.length > 5) continue;
        const path = r.path.map((a) => stellarAssetFromRecord(a));
        if (!best || out > best.out) best = { out, path };
      } catch { /* Ignore malformed or mismatched upstream paths. */ }
    }
    if (!best) fail(422, "no_quote_available");
    const min = applySlippage(best.out, p.slippageBps);
    if (min <= 0n) fail(422, "swap_amount_too_small");
    const fee = { platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null, feeNote: "Stellar native SDEX path payment (0% platform fee)" };
    checkUserLimits(p, min, fee);

    const find = (address) => account.balances.find((b) => {
      if (!obj(b)) return false;
      if (address === "native") return b.asset_type === "native";
      return (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") && b.asset_code + ":" + b.asset_issuer === address;
    });
    const native = find("native");
    const source = find(p.from.address);
    if (!native || !source) fail(422, "insufficient_balance");
    if (source.is_authorized === false) fail(422, "stellar_trustline_unauthorized");
    const networkFee = 1000n;
    const count = (v) => Number(uint(v ?? 0, 100_000_000n));
    const reserve = BigInt(Math.max(0, 2 + count(account.subentry_count) + count(account.num_sponsoring) - count(account.num_sponsored))) * 5_000_000n;
    const availableNative = parseStellarAmount(native.balance) - parseStellarAmount(native.selling_liabilities ?? "0") - reserve;
    if (p.from.address === "native") {
      if (availableNative < amountIn + networkFee) fail(422, "insufficient_balance");
    } else {
      if (availableNative < networkFee) fail(422, "insufficient_balance");
      if (parseStellarAmount(source.balance) - parseStellarAmount(source.selling_liabilities ?? "0") < amountIn) fail(422, "insufficient_balance");
    }
    if (p.to.address !== "native") {
      const issuer = p.to.address.split(":")[1];
      if (issuer !== p.user) {
        const dest = find(p.to.address);
        if (!dest) fail(422, "stellar_missing_trustline");
        if (dest.is_authorized === false) fail(422, "stellar_trustline_unauthorized");
        const capacity = parseStellarAmount(dest.limit) - parseStellarAmount(dest.balance) - parseStellarAmount(dest.buying_liabilities ?? "0");
        if (capacity < best.out) fail(422, "stellar_trustline_limit");
      }
    }
    const sequence = BigInt(account.sequence) + 1n;
    if (sequence > I64) bad("horizon_bad_account");
    const minTime = Math.floor(now() / 1000);
    const maxTime = minTime + 300;
    const unsignedXdr = encodeStellarSwap({
      user: p.user, sequence, sendAsset: p.from.address, sendAmount: amountIn,
      destAsset: p.to.address, destMin: min, path: best.path, minTime, maxTime, fee: Number(networkFee),
    });
    const parsed = parseStellarSwap(unsignedXdr);
    return {
      chain: "stellar", network: p.network, executionMode: "wallet_sign", userPublicKey: p.user,
      unsignedXdr, networkPassphrase: STELLAR_PASSPHRASES[p.network], destMin: formatBaseUnits(min, 7),
      timebounds: { minTime, maxTime },
      quoteSummary: summary(p, amountIn, best.out, min, "stellar_horizon_live",
        [p.from.symbol, ...best.path.map((a) => a === "native" ? "XLM" : a.split(":")[0]), p.to.symbol]),
      ...fee, explorerBaseUrl: explorer("stellar", p.network), expiresAt: maxTime * 1000,
      broadcastReceipt: issueReceipt("stellar", p.network, p.user, parsed.transaction, maxTime * 1000),
    };
  }

  async function kyberRoute(p, amountIn) {
    const tokenIn = p.from.native ? BASE_NATIVE : lower(p.from.address);
    const tokenOut = p.to.native ? BASE_NATIVE : lower(p.to.address);
    const d = await request(fetchImpl, KYBER + "/routes?" + new URLSearchParams({ tokenIn, tokenOut, amountIn: amountIn.toString() }));
    const r = d?.data?.routeSummary;
    if (d?.code !== 0 || !obj(r)) bad("base_bad_quote");
    if (lower(d.data.routerAddress) !== lower(BASE_ROUTER) || lower(r.routerAddress) !== lower(BASE_ROUTER)) bad("base_router_mismatch");
    if (lower(r.tokenIn) !== tokenIn || lower(r.tokenOut) !== tokenOut || uint(r.amountIn, (1n << 256n) - 1n) !== amountIn) bad("base_quote_mismatch");
    const out = uint(r.amountOut, (1n << 256n) - 1n);
    if (out <= 0n) fail(422, "no_quote_available");
    if (r.extraFee && (r.extraFee.feeAmount || r.extraFee.feeReceiver)) bad("base_unexpected_fee");
    return { r, out, tokenIn, tokenOut };
  }

  const baseFee = () => ({ platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null, feeNote: "Base swap via KyberSwap (0% CiphDocks platform fee)" });

  async function buildBase(p) {
    if (p.network !== "mainnet" || env.CIPHDOCKS_BASE_EXECUTION === "disabled") {
      return { status: 501, body: { chain: "base", network: p.network, executionMode: "quote_only", error: "base_execution_unavailable", message: BASE_UNAVAILABLE } };
    }
    const amountIn = parseAmount("base", p.amount, p.from.decimals);
    const { r, out, tokenIn, tokenOut } = await kyberRoute(p, amountIn);
    const deadline = Math.floor(now() / 1000) + 300;
    const d = await request(fetchImpl, KYBER + "/route/build", post({
      routeSummary: r, sender: p.user, recipient: p.user, slippageTolerance: p.slippageBps, deadline,
    }));
    const b = d?.data;
    if (d?.code !== 0 || !obj(b)) bad("base_bad_transaction");
    if (lower(b.routerAddress) !== lower(BASE_ROUTER)) bad("base_router_mismatch");
    const max = (1n << 256n) - 1n;
    if (uint(b.amountIn, max) !== amountIn) bad("base_quote_mismatch");
    const builtOut = uint(b.amountOut, max);
    const value = uint(b.transactionValue, max);
    if (value !== (p.from.native ? amountIn : 0n)) bad("base_value_mismatch");
    const c = decodeBaseSwap(b.data);
    // Kyber may refresh the output slightly between routing and building.
    // The minimum must respect slippage against the built output and remain close to the route.
    const floor = applySlippage(builtOut, p.slippageBps);
    if (builtOut < applySlippage(out, p.slippageBps)) fail(409, "quote_changed");
    if (c.srcToken !== tokenIn || c.dstToken !== tokenOut || c.dstReceiver !== p.user || c.amount !== amountIn) bad("base_calldata_mismatch");
    if (c.callTarget !== BASE_EXECUTOR || !["0x0000000000000000000000000000000000000000", BASE_EXECUTOR].includes(c.approveTarget)) bad("base_router_mismatch");
    if (c.feeReceivers.length || c.feeAmounts.length) bad("base_unexpected_fee");
    if (c.srcReceivers.length !== c.srcAmounts.length ||
        c.srcReceivers.some((a) => a !== BASE_EXECUTOR) ||
        c.srcAmounts.reduce((a, n) => a + n, 0n) !== (c.srcAmounts.length ? amountIn : 0n)) bad("base_calldata_mismatch");
    // Permit only the observed router flag; reject unknown flags such as partial fills.
    if (c.flags !== 0n && c.flags !== 512n) bad("base_unsupported_flags");
    if (c.minReturnAmount <= 0n || c.minReturnAmount < floor || builtOut <= 0n) bad("base_slippage_mismatch");
    const fee = baseFee();
    checkUserLimits(p, c.minReturnAmount, fee);

    const pad = (a) => a.slice(2).padStart(64, "0");
    const eth = await rpc(fetchImpl, BASE_RPC, "eth_getBalance", [p.user, "latest"]);
    if (typeof eth !== "string" || !/^0x[0-9a-f]+$/i.test(eth)) bad("rpc_bad_response");
    if (BigInt(eth) <= value) fail(422, "insufficient_balance");
    let approval = null;
    if (!p.from.native) {
      const token = lower(p.from.address);
      const bal = await rpc(fetchImpl, BASE_RPC, "eth_call", [{ to: token, data: "0x70a08231" + pad(p.user) }, "latest"]);
      if (typeof bal !== "string" || !/^0x[0-9a-f]+$/i.test(bal)) bad("rpc_bad_response");
      if (BigInt(bal) < amountIn) fail(422, "insufficient_balance");
      const allowance = await rpc(fetchImpl, BASE_RPC, "eth_call", [{ to: token, data: "0xdd62ed3e" + pad(p.user) + pad(BASE_ROUTER) }, "latest"]);
      if (typeof allowance !== "string" || !/^0x[0-9a-f]+$/i.test(allowance)) bad("rpc_bad_response");
      if (BigInt(allowance) < amountIn) {
        approval = {
          from: p.user, to: token, chainId: 8453, value: "0x0",
          data: "0x095ea7b3" + pad(BASE_ROUTER) + amountIn.toString(16).padStart(64, "0"),
          spender: BASE_ROUTER, amount: amountIn.toString(),
        };
      }
    }
    const transaction = { from: p.user, to: BASE_ROUTER, data: b.data, value: "0x" + value.toString(16), chainId: 8453 };
    return {
      chain: "base", network: "mainnet", executionMode: "wallet_sign", userPublicKey: p.user,
      ...transaction, transaction, approval,
      quoteSummary: summary(p, amountIn, builtOut, c.minReturnAmount, "kyberswap_live", ["KyberSwap"]),
      ...fee, explorerBaseUrl: explorer("base", "mainnet"), expiresAt: deadline * 1000,
    };
  }

  async function build(input) {
    const p = validateExecutionInput(input);
    if (p.chain === "solana") return buildSolana(p);
    if (p.chain === "stellar") return buildStellar(p);
    return buildBase(p);
  }

  async function enrichQuote(q) {
    if (!obj(q)) return q;
    if (q.chain === "solana") {
      if (!q.live) {
        return { ...q, platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null, feeNote: "Indicative quote only; not executable on-chain" };
      }
      // The caller supplies a fee-aware quote through quote(); this branch is only a fallback.
      return q;
    }
    return q;
  }

  async function quote(input, getSwapQuote) {
    const q = await getSwapQuote(input, { fetchImpl });
    if (q.chain === "stellar") {
      return { ...q, platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null, feeNote: "Stellar native SDEX path payment (0% platform fee)" };
    }
    if (q.chain === "base") {
      const from = resolveToken("base", input.fromToken);
      const to = resolveToken("base", input.toToken);
      if (from.network === "sepolia" || to.network === "sepolia" || env.CIPHDOCKS_BASE_EXECUTION === "disabled") {
        return { ...q, executionMode: "quote_only", platformFeeBps: 0, platformFeeApplied: false, feeNote: "0% CiphDocks platform fee" };
      }
      try {
        const p = { from, to };
        const amountIn = BigInt(q.amountIn);
        const { out } = await kyberRoute(p, amountIn);
        const min = applySlippage(out, q.slippageBps);
        const { note, fallbackReason, ...rest } = q;
        return {
          ...rest, outAmount: out.toString(), outAmountFormatted: formatBaseUnits(out, to.decimals),
          minOutAmount: min.toString(), minOutAmountFormatted: formatBaseUnits(min, to.decimals),
          routeLabels: ["KyberSwap"], quoteSource: "kyberswap_live", live: true, executionMode: "wallet_sign",
          ...baseFee(),
        };
      } catch {
        return { ...q, executionMode: "quote_only", platformFeeBps: 0, platformFeeApplied: false, feeNote: "Live Base routing is unavailable; 0% CiphDocks platform fee" };
      }
    }
    if (!q.live) return enrichQuote(q);
    const from = resolveToken("solana", input.fromToken);
    const to = resolveToken("solana", input.toToken);
    const initialFee = await solanaFee(to);
    if (!initialFee.platformFeeApplied) return { ...q, ...initialFee };
    try {
      const p = { from, to, slippageBps: q.slippageBps };
      const { q: live, out, min, fee } = await jupiterWithFallback(p, BigInt(q.amountIn), initialFee);
      return {
        ...q, outAmount: out.toString(), outAmountFormatted: formatBaseUnits(out, q.toToken.decimals),
        minOutAmount: min.toString(), minOutAmountFormatted: formatBaseUnits(min, q.toToken.decimals),
        routeLabels: live.routePlan.slice(0, 8).map((r) => typeof r?.swapInfo?.label === "string" ? r.swapInfo.label.slice(0, 40) : "Jupiter"),
        ...(fee.platformFeeApplied ? {
          platformFeeAmount: String(live.platformFee.amount),
          platformFeeAmountFormatted: formatBaseUnits(BigInt(live.platformFee.amount), q.toToken.decimals),
        } : {}),
        ...fee,
      };
    } catch {
      // Never present a fee-free quote as if it included the platform fee.
      return {
        ...q, live: false, quoteSource: "indicative_fallback",
        platformFeeBps: 0, platformFeeApplied: false, feeRecipient: null, feeAccount: null,
        feeNote: "Fee-inclusive live quote unavailable; refresh before swapping",
        note: "Indicative estimate only; a fee-inclusive live quote could not be loaded.",
      };
    }
  }

  async function broadcast(input) {
    onlyKeys(input, ["chain", "network", "signedTransaction", "broadcastReceipt"]);
    const chain = normalizeChain(input.chain);
    if (chain !== "solana" && chain !== "stellar") fail(400, "invalid_chain");
    const network = input.network;
    if (chain === "solana" ? network !== "mainnet" : !["mainnet", "testnet"].includes(network)) fail(400, "invalid_network");
    const receipt = readReceipt(input.broadcastReceipt);
    if (receipt.chain !== chain || receipt.network !== network) fail(400, "invalid_swap_receipt");

    let txHash;
    if (chain === "solana") {
      let tx;
      try { tx = parseSolanaTransaction(input.signedTransaction); } catch { fail(400, "invalid_signed_transaction"); }
      if (tx.required !== 1 || tx.keys[0] !== receipt.user || sha(tx.message) !== receipt.hash) fail(400, "signed_transaction_mismatch");
      if (!verifyEd25519(Buffer.from(base58Decode(receipt.user)), tx.message, tx.signatures[0])) fail(400, "invalid_signature");
      txHash = base58Encode(tx.signatures[0]);
    } else {
      let tx;
      try { tx = parseStellarSwap(input.signedTransaction); } catch { fail(400, "invalid_signed_transaction"); }
      if (sha(tx.transaction) !== receipt.hash) fail(400, "signed_transaction_mismatch");
      if (Math.floor(now() / 1000) >= tx.maxTime) fail(400, "transaction_expired");
      const hash = stellarTransactionHash(tx, network);
      if (!tx.signatures.length) fail(400, "invalid_signature");
      let valid = tx.signatures.some((s) => verifyEd25519(tx.source, hash, s.signature));
      if (!valid) {
        // Support Stellar multisignature accounts; Horizon enforces the required threshold.
        const account = await request(fetchImpl, HORIZON[network] + "/accounts/" + encodeURIComponent(receipt.user));
        const signers = Array.isArray(account?.signers) ? account.signers : [];
        valid = tx.signatures.some((s) => signers.some((signer) => {
          if (signer?.type !== "ed25519_public_key" || !isStellarAccountId(signer.key) || !(signer.weight > 0)) return false;
          return verifyEd25519(Buffer.from(decodeKey(signer.key)), hash, s.signature);
        }));
      }
      if (!valid) fail(400, "invalid_signature");
      txHash = hash.toString("hex");
    }

    const t = now();
    for (const [k, v] of submitted) if (t - v.at > 10 * 60_000 && v.done) submitted.delete(k);
    const id = chain + ":" + network + ":" + receipt.hash;
    if (submitted.has(id)) fail(409, "transaction_already_submitted");
    if (submitted.size >= 5000) fail(503, "swap_capacity_exceeded");
    const entry = { at: t, done: false };
    submitted.set(id, entry);

    try {
      if (chain === "solana") {
        const result = await solRpc(fetchImpl, "sendRawTransaction", [
          input.signedTransaction, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 },
        ]);
        if (result !== txHash) fail(502, "broadcast_status_unknown");
        entry.done = true;
        return { chain, network, status: "submitted", txHash, explorerBaseUrl: explorer(chain, network) };
      }
      const r = await request(fetchImpl, HORIZON[network] + "/transactions", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ tx: input.signedTransaction }).toString(),
      }, { allowError: true, timeout: 12000 });
      entry.done = true;
      if (r.ok && r.data?.successful === true && r.data?.hash === txHash) {
        return { chain, network, status: "confirmed", txHash, explorerBaseUrl: explorer(chain, network) };
      }
      if (r.status === 400) {
        const codes = r.data?.extras?.result_codes;
        const all = [codes?.transaction, ...(Array.isArray(codes?.operations) ? codes.operations : [])].filter((c) => typeof c === "string" && /^[a-z_]{1,64}$/.test(c));
        const code = all.some((c) => c.includes("underfunded")) ? "insufficient_balance" : "transaction_failed";
        const e = new SwapError(422, code);
        e.details = { txHash: r.data?.hash === txHash ? txHash : undefined, resultCodes: all };
        throw e;
      }
      fail(502, "broadcast_status_unknown");
    } catch (e) {
      entry.done = true;
      if (e instanceof SwapError && ["insufficient_balance", "transaction_expired", "transaction_failed"].includes(e.code)) throw e;
      // Preserve the real identifier so the client can check the chain instead of submitting a duplicate.
      const err = new SwapError(502, "broadcast_status_unknown");
      err.details = { txHash };
      throw err;
    }
  }

  async function status(input) {
    onlyKeys(input, ["chain", "network", "txHash"]);
    const chain = normalizeChain(input.chain);
    const network = input.network;
    const hash = input.txHash;
    if (chain === "solana") {
      if (network !== "mainnet") fail(400, "invalid_network");
      if (typeof hash !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(hash) || base58Decode(hash)?.length !== 64) fail(400, "invalid_tx_hash");
      const r = await solRpc(fetchImpl, "getSignatureStatuses", [[hash], { searchTransactionHistory: true }]);
      if (!obj(r) || !Array.isArray(r.value)) bad("rpc_bad_response");
      const s = r.value[0];
      const state = !s ? "pending" : s.err ? "failed" : ["confirmed", "finalized"].includes(s.confirmationStatus) ? "confirmed" : "pending";
      return { chain, network, txHash: hash, status: state };
    }
    if (typeof hash !== "string") fail(400, "invalid_tx_hash");
    if (chain === "stellar") {
      if (!["mainnet", "testnet"].includes(network)) fail(400, "invalid_network");
      if (!/^[0-9a-f]{64}$/.test(hash)) fail(400, "invalid_tx_hash");
      const r = await request(fetchImpl, HORIZON[network] + "/transactions/" + hash, {}, { allowError: true });
      if (r.status === 404) return { chain, network, txHash: hash, status: "pending" };
      if (!r.ok || r.data?.hash !== hash || typeof r.data?.successful !== "boolean") bad();
      return { chain, network, txHash: hash, status: r.data.successful ? "confirmed" : "failed" };
    }
    if (network !== "mainnet") fail(400, "invalid_network");
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) fail(400, "invalid_tx_hash");
    const r = await rpc(fetchImpl, BASE_RPC, "eth_getTransactionReceipt", [hash]);
    if (r === null) return { chain, network, txHash: hash, status: "pending" };
    if (!obj(r) || lower(r.transactionHash) !== lower(hash)) bad();
    return { chain, network, txHash: hash, status: r.status === "0x1" ? "confirmed" : r.status === "0x0" ? "failed" : "pending" };
  }

  return { build, quote, broadcast, status, solanaFee };
}

import { decodeStellarStrkey } from "./commit.mjs";
function decodeKey(s) { return decodeStellarStrkey(s, "account").key; }
