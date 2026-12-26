// CiphDocks multi-chain swap engine: curated token registry, custom token validation,
// and read-only quote adapters (Jupiter for Solana, Stellar Horizon strict-send, Base indicative).
// All amounts are handled as exact integers (BigInt). No floats are used for money math.
// Upstream hosts are a fixed allowlist; user input is never used to choose a host (SSRF-safe).

export class SwapError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

export const UPSTREAM_TIMEOUT_MS = 4000;
const MAX_UPSTREAM_BYTES = 256 * 1024;
const U64_MAX = (1n << 64n) - 1n;
// Base/EVM uses uint256 amounts; cap quotes at a sane bound well below that limit.
const EVM_MAX_AMOUNT = 10n ** 30n;
const MAX_AMOUNT_CHARS = 40;

export const SLIPPAGE_MIN_BPS = 5;
export const SLIPPAGE_MAX_BPS = 5000;
export const SLIPPAGE_DEFAULT_BPS = 50;

const JUPITER_QUOTE_URL = "https://lite-api.jup.ag/swap/v1/quote";
const STELLAR_HORIZON = {
  mainnet: "https://horizon.stellar.org",
  testnet: "https://horizon-testnet.stellar.org",
};
const SOLANA_RPC = {
  mainnet: "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
};
const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

// ---------------------------------------------------------------------------
// Curated registry (read-only, frozen)
// ---------------------------------------------------------------------------

function tok(o) {
  return Object.freeze({ verified: true, ...o });
}

const REGISTRY = Object.freeze({
  solana: Object.freeze([
    tok({ id: "SOL", symbol: "SOL", name: "Wrapped SOL", chain: "solana", network: "mainnet", address: "So11111111111111111111111111111111111111112", decimals: 9, native: true }),
    tok({ id: "USDC", symbol: "USDC", name: "Circle USDC (Solana mainnet)", chain: "solana", network: "mainnet", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 }),
    tok({ id: "USDC-DEVNET", symbol: "USDC", name: "Circle USDC (Solana Devnet)", chain: "solana", network: "devnet", address: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6 }),
    tok({ id: "USDT", symbol: "USDT", name: "Tether USD", chain: "solana", network: "mainnet", address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6 }),
    tok({ id: "JUP", symbol: "JUP", name: "Jupiter", chain: "solana", network: "mainnet", address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", decimals: 6 }),
    tok({ id: "BONK", symbol: "BONK", name: "Bonk", chain: "solana", network: "mainnet", address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", decimals: 5 }),
    tok({ id: "cbBTC", symbol: "cbBTC", name: "Coinbase Wrapped BTC", chain: "solana", network: "mainnet", address: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", decimals: 8 }),
  ]),
  stellar: Object.freeze([
    tok({ id: "XLM", symbol: "XLM", name: "Stellar Lumens", chain: "stellar", network: "mainnet", address: "native", decimals: 7, native: true }),
    tok({ id: "USDC", symbol: "USDC", name: "Circle USDC (Stellar mainnet)", chain: "stellar", network: "mainnet", address: "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", decimals: 7 }),
    tok({ id: "USDC-TESTNET", symbol: "USDC", name: "Circle USDC (Stellar Testnet)", chain: "stellar", network: "testnet", address: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", decimals: 7 }),
    tok({ id: "EURC", symbol: "EURC", name: "Circle Euro Coin", chain: "stellar", network: "mainnet", address: "EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2", decimals: 7 }),
    tok({ id: "AQUA", symbol: "AQUA", name: "Aquarius", chain: "stellar", network: "mainnet", address: "AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA", decimals: 7 }),
  ]),
  base: Object.freeze([
    tok({ id: "ETH", symbol: "ETH", name: "Ether (WETH on Base)", chain: "base", network: "mainnet", address: "0x4200000000000000000000000000000000000006", decimals: 18, native: true }),
    tok({ id: "USDC", symbol: "USDC", name: "Circle USDC (Base mainnet)", chain: "base", network: "mainnet", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 }),
    tok({ id: "USDC-SEPOLIA", symbol: "USDC", name: "Circle USDC (Base Sepolia)", chain: "base", network: "sepolia", address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6 }),
    tok({ id: "cbBTC", symbol: "cbBTC", name: "Coinbase Wrapped BTC", chain: "base", network: "mainnet", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8 }),
    tok({ id: "AERO", symbol: "AERO", name: "Aerodrome", chain: "base", network: "mainnet", address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", decimals: 18 }),
    tok({ id: "DAI", symbol: "DAI", name: "Dai Stablecoin", chain: "base", network: "mainnet", address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", decimals: 18 }),
  ]),
});

export const SWAP_CHAINS = Object.freeze(["solana", "stellar", "base"]);

export function listTokens(chain) {
  if (chain === undefined || chain === null || chain === "") {
    return { chains: SWAP_CHAINS.map((c) => ({ chain: c, tokens: REGISTRY[c] })) };
  }
  const c = normalizeChain(chain);
  return { chain: c, tokens: REGISTRY[c] };
}

export function registrySnapshot() {
  return REGISTRY;
}

// ---------------------------------------------------------------------------
// Input validation helpers
// ---------------------------------------------------------------------------

function hasControlOrNonAscii(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return true;
  }
  return false;
}

export function normalizeChain(chain) {
  if (typeof chain !== "string" || chain.length > 16 || hasControlOrNonAscii(chain)) {
    throw new SwapError(400, "invalid_chain");
  }
  const c = chain.toLowerCase();
  if (!SWAP_CHAINS.includes(c)) throw new SwapError(400, "invalid_chain");
  return c;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(s) {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch === "1") bytes.unshift(0);
    else break;
  }
  return Uint8Array.from(bytes);
}

export function isSolanaMint(s) {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) return false;
  const b = base58Decode(s);
  return b !== null && b.length === 32;
}

export function isBaseAddress(s) {
  return typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function crc16xmodem(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function isStellarAccountId(s) {
  if (typeof s !== "string" || s.length !== 56 || s[0] !== "G") return false;
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) return false;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (out.length !== 35) return false;
  if (out[0] !== 6 << 3) return false; // ed25519 public key version byte
  const payload = out.slice(0, 33);
  const checksum = out[33] | (out[34] << 8);
  return crc16xmodem(payload) === checksum;
}

export function isStellarAsset(s) {
  if (typeof s !== "string") return false;
  if (s === "native" || s === "XLM") return true;
  const parts = s.split(":");
  if (parts.length !== 2) return false;
  if (!/^[A-Za-z0-9]{1,12}$/.test(parts[0])) return false;
  return isStellarAccountId(parts[1]);
}

/** Strict format check for a custom token identifier on a chain. Throws SwapError(400). */
export function assertTokenFormat(chain, address) {
  if (typeof address !== "string") throw new SwapError(400, "invalid_token_address");
  if (address.length === 0 || address.length > 80) throw new SwapError(400, "invalid_token_address");
  if (hasControlOrNonAscii(address)) throw new SwapError(400, "invalid_token_address");
  // Explicitly reject URL / path / SSRF-style payloads.
  if (/[:\/\\@?#%]/.test(address) && chain !== "stellar") throw new SwapError(400, "invalid_token_address");
  if (chain === "stellar" && /[\/\\@?#%]/.test(address)) throw new SwapError(400, "invalid_token_address");
  const ok = chain === "solana" ? isSolanaMint(address) : chain === "base" ? isBaseAddress(address) : isStellarAsset(address);
  if (!ok) throw new SwapError(400, "invalid_token_address");
  return true;
}

function canonicalKey(chain, t) {
  if (chain === "base") return t.address.toLowerCase();
  return t.address;
}

/** Resolve a token reference (curated id/symbol or address). Returns curated token or custom descriptor. */
export function resolveToken(chain, ref, { allowCustom = true } = {}) {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 80 || hasControlOrNonAscii(ref)) {
    throw new SwapError(400, "invalid_token");
  }
  const list = REGISTRY[chain];
  const byId = list.find((t) => t.id === ref);
  if (byId) return byId;
  const byIdCi = list.find((t) => t.id.toLowerCase() === ref.toLowerCase());
  if (byIdCi) return byIdCi;
  const addrMatch = list.find((t) => (chain === "base" ? t.address.toLowerCase() === ref.toLowerCase() : t.address === ref));
  if (addrMatch) return addrMatch;
  if (chain === "stellar" && (ref === "native")) return list[0];
  if (chain === "base" && ref.toLowerCase() === "weth") return list[0];
  // Symbol lookup (e.g. "usdc") maps to the primary mainnet entry.
  const bySymbol = list.find((t) => t.symbol.toLowerCase() === ref.toLowerCase() && t.network === "mainnet");
  if (bySymbol) return bySymbol;
  if (!allowCustom) throw new SwapError(400, "unknown_token");
  assertTokenFormat(chain, ref);
  const address = chain === "base" ? ref.toLowerCase() : chain === "stellar" && ref === "XLM" ? "native" : ref;
  return Object.freeze({
    id: "custom:" + address,
    symbol: "CUSTOM",
    name: "Unverified custom token",
    chain,
    network: "unknown",
    address,
    decimals: null,
    verified: false,
  });
}

/** Parse a human decimal string into base units exactly. Rejects floats-as-numbers, signs, exponents, dust. */
export function parseAmountToBaseUnits(amount, decimals, chain) {
  if (typeof amount === "number") {
    // JSON numbers are IEEE floats; refuse them outright to avoid precision loss.
    throw new SwapError(400, "amount_must_be_string");
  }
  if (typeof amount !== "string") throw new SwapError(400, "invalid_amount");
  if (amount.length === 0 || amount.length > MAX_AMOUNT_CHARS) throw new SwapError(400, "invalid_amount");
  if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(amount)) throw new SwapError(400, "invalid_amount");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new SwapError(400, "invalid_decimals");
  const [whole, frac = ""] = amount.split(".");
  if (frac.length > decimals) {
    // More fractional digits than the token supports => sub-unit dust; reject rather than round.
    throw new SwapError(400, "amount_precision_exceeds_decimals");
  }
  const scaled = BigInt(whole + frac.padEnd(decimals, "0"));
  if (scaled <= 0n) throw new SwapError(400, "amount_must_be_positive");
  // Unspecified chains retain the conservative 64-bit limit.
  const maxAmount = chain === "base" ? EVM_MAX_AMOUNT : U64_MAX;
  if (scaled > maxAmount) throw new SwapError(400, "amount_overflow");
  return scaled;
}

export function formatBaseUnits(units, decimals) {
  const neg = units < 0n;
  const v = neg ? -units : units;
  if (decimals === 0) return (neg ? "-" : "") + v.toString();
  const s = v.toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return (neg ? "-" : "") + whole + (frac ? "." + frac : "");
}

export function parseSlippageBps(v) {
  if (v === undefined || v === null || v === "") return SLIPPAGE_DEFAULT_BPS;
  let n;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string" && /^[0-9]{1,5}$/.test(v)) {
    n = Number(v);
  } else {
    throw new SwapError(400, "invalid_slippage");
  }
  if (!Number.isInteger(n)) throw new SwapError(400, "invalid_slippage");
  if (n < SLIPPAGE_MIN_BPS || n > SLIPPAGE_MAX_BPS) throw new SwapError(400, "slippage_out_of_range");
  return n;
}

export function applySlippage(outAmount, slippageBps) {
  return (outAmount * BigInt(10_000 - slippageBps)) / 10_000n;
}

function parseIntegerString(v, code) {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw new SwapError(502, code);
    return BigInt(v);
  }
  if (typeof v !== "string" || !/^[0-9]{1,30}$/.test(v)) throw new SwapError(502, code);
  return BigInt(v);
}

/** Parse a Stellar 7-decimal amount string exactly. */
export function parseStellarAmount(v) {
  if (typeof v !== "string" || !/^[0-9]{1,20}(\.[0-9]{1,7})?$/.test(v)) throw new SwapError(502, "upstream_bad_amount");
  const [w, f = ""] = v.split(".");
  return BigInt(w + f.padEnd(7, "0"));
}

// ---------------------------------------------------------------------------
// Upstream fetch (allowlisted hosts, bounded time and size, no redirects)
// ---------------------------------------------------------------------------

const ALLOWED_HOSTS = new Set([
  "lite-api.jup.ag",
  "horizon.stellar.org",
  "horizon-testnet.stellar.org",
  "api.mainnet-beta.solana.com",
  "api.devnet.solana.com",
]);

async function fetchJsonBounded(url, init, fetchImpl) {
  const u = new URL(url);
  if (u.protocol !== "https:" || !ALLOWED_HOSTS.has(u.hostname)) throw new Error("upstream_not_allowed");
  const res = await fetchImpl(u.toString(), {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: { accept: "application/json", ...(init && init.headers) },
  });
  if (!res.ok) throw new Error("upstream_status_" + res.status);
  const len = res.headers && res.headers.get ? Number(res.headers.get("content-length") || 0) : 0;
  if (len > MAX_UPSTREAM_BYTES) throw new Error("upstream_too_large");
  const text = await res.text();
  if (text.length > MAX_UPSTREAM_BYTES) throw new Error("upstream_too_large");
  return JSON.parse(text);
}

// Small bounded TTL cache to reduce upstream load and blunt quote-spam amplification.
const CACHE_TTL_MS = 10_000;
const CACHE_MAX = 500;
const quoteCache = new Map();

function cacheGet(key) {
  const e = quoteCache.get(key);
  if (!e) return null;
  if (Date.now() - e.at > CACHE_TTL_MS) {
    quoteCache.delete(key);
    return null;
  }
  return e.value;
}

function cacheSet(key, value) {
  if (quoteCache.size >= CACHE_MAX) {
    const first = quoteCache.keys().next().value;
    quoteCache.delete(first);
  }
  quoteCache.set(key, { at: Date.now(), value });
}

// ---------------------------------------------------------------------------
// Custom token validation
// ---------------------------------------------------------------------------

async function solanaMintInfo(mint, network, fetchImpl) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "jsonParsed", commitment: "confirmed" }] });
  const data = await fetchJsonBounded(SOLANA_RPC[network], {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }, fetchImpl);
  if (!data || typeof data !== "object" || !data.result || typeof data.result !== "object") throw new Error("rpc_bad_response");
  return data.result.value;
}

export async function validateCustomToken(input, { fetchImpl = fetch } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new SwapError(400, "invalid_request");
  const chain = normalizeChain(input.chain);
  const address = input.address;
  assertTokenFormat(chain, address);

  const curated = REGISTRY[chain].find((t) => (chain === "base" ? t.address.toLowerCase() === address.toLowerCase() : t.address === address) || (chain === "stellar" && (address === "XLM") && t.native));
  const warnings = [];
  const result = {
    chain,
    address: chain === "base" ? address.toLowerCase() : address,
    valid: true,
    verified: Boolean(curated),
    curated: curated ? { id: curated.id, symbol: curated.symbol, name: curated.name, network: curated.network, decimals: curated.decimals } : null,
    decimals: curated ? curated.decimals : null,
    onchain: null,
    warnings,
  };

  if (chain === "solana") {
    let value = null;
    let network = null;
    let rpcOk = false;
    for (const net of ["mainnet", "devnet"]) {
      try {
        const v = await solanaMintInfo(address, net, fetchImpl);
        rpcOk = true;
        if (v) {
          value = v;
          network = net;
          break;
        }
      } catch {
        // try next network
      }
    }
    if (!rpcOk) {
      result.onchain = { checked: false, reason: "rpc_unavailable" };
    } else if (!value) {
      result.onchain = { checked: true, exists: false };
      if (!curated) {
        result.valid = false;
        warnings.push("mint_not_found");
      }
    } else {
      const owner = value.owner;
      const parsed = value.data && typeof value.data === "object" && value.data.parsed;
      const isTokenProgram = owner === SPL_TOKEN_PROGRAM || owner === TOKEN_2022_PROGRAM;
      if (!isTokenProgram || !parsed || parsed.type !== "mint" || !parsed.info) {
        result.onchain = { checked: true, exists: true, isMint: false, owner: typeof owner === "string" ? owner : null };
        if (!curated) {
          result.valid = false;
          warnings.push("not_a_token_mint");
        }
      } else {
        const info = parsed.info;
        const decimals = Number.isInteger(info.decimals) ? info.decimals : null;
        const freezeAuthority = typeof info.freezeAuthority === "string" ? info.freezeAuthority : null;
        const mintAuthority = typeof info.mintAuthority === "string" ? info.mintAuthority : null;
        const extensions = Array.isArray(info.extensions) ? info.extensions : [];
        const extNames = extensions.map((e) => (e && typeof e.extension === "string" ? e.extension : "")).filter(Boolean);
        result.decimals = decimals;
        result.onchain = {
          checked: true,
          exists: true,
          isMint: true,
          network,
          program: owner === TOKEN_2022_PROGRAM ? "token-2022" : "spl-token",
          decimals,
          freezeAuthority,
          mintAuthority,
          extensions: extNames.slice(0, 20),
        };
        if (freezeAuthority) warnings.push("freeze_authority_active");
        if (mintAuthority) warnings.push("mint_authority_active");
        if (extNames.includes("transferFeeConfig")) warnings.push("fee_on_transfer_possible");
        if (extNames.includes("permanentDelegate")) warnings.push("permanent_delegate_active");
        if (extNames.includes("transferHook")) warnings.push("transfer_hook_active");
        if (extNames.includes("nonTransferable")) warnings.push("non_transferable");
        if (owner === TOKEN_2022_PROGRAM && !extNames.includes("transferFeeConfig")) warnings.push("token_2022_extensions_review");
      }
    }
  } else if (chain === "base") {
    if (!curated) warnings.push("fee_on_transfer_possible");
  } else if (chain === "stellar") {
    if (!curated && address !== "native" && address !== "XLM") warnings.push("issuer_authorization_or_clawback_possible");
  }

  if (!curated) warnings.unshift("unverified_custom_token");
  return result;
}

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

// Indicative USD reference prices (micro-USD per whole token), used ONLY for clearly labeled fallback quotes.
const INDICATIVE_USD_MICRO = {
  SOL: 150_000_000n,
  USDC: 1_000_000n,
  "USDC-DEVNET": 1_000_000n,
  "USDC-TESTNET": 1_000_000n,
  "USDC-SEPOLIA": 1_000_000n,
  USDT: 1_000_000n,
  JUP: 800_000n,
  BONK: 20n,
  cbBTC: 95_000_000_000n,
  XLM: 300_000n,
  EURC: 1_100_000n,
  AQUA: 1_000n,
  ETH: 3_200_000_000n,
  AERO: 800_000n,
  DAI: 1_000_000n,
};

function indicativeOut(from, to, amountIn) {
  const pIn = INDICATIVE_USD_MICRO[from.id];
  const pOut = INDICATIVE_USD_MICRO[to.id];
  if (!pIn || !pOut) return null;
  // out = amountIn * pIn / 10^decIn * 10^decOut / pOut, fee 30 bps, all integer.
  const gross = (amountIn * pIn * 10n ** BigInt(to.decimals)) / (pOut * 10n ** BigInt(from.decimals));
  return (gross * 9970n) / 10_000n;
}

function tokenView(t) {
  return { id: t.id, symbol: t.symbol, address: t.address, decimals: t.decimals, verified: t.verified, network: t.network };
}

async function jupiterQuote(from, to, amountIn, slippageBps, fetchImpl) {
  const qs = new URLSearchParams({
    inputMint: from.address,
    outputMint: to.address,
    amount: amountIn.toString(),
    slippageBps: String(slippageBps),
    swapMode: "ExactIn",
  });
  const data = await fetchJsonBounded(JUPITER_QUOTE_URL + "?" + qs.toString(), { method: "GET" }, fetchImpl);
  if (!data || typeof data !== "object") throw new Error("jupiter_bad_response");
  if (data.inputMint !== from.address || data.outputMint !== to.address) throw new Error("jupiter_mint_mismatch");
  const out = parseIntegerString(data.outAmount, "jupiter_bad_amount");
  if (out <= 0n) throw new Error("jupiter_zero_out");
  const labels = Array.isArray(data.routePlan)
    ? data.routePlan.map((r) => (r && r.swapInfo && typeof r.swapInfo.label === "string" ? r.swapInfo.label.slice(0, 40) : "unknown")).slice(0, 8)
    : [];
  let priceImpactPct = null;
  if (typeof data.priceImpactPct === "string" && /^[0-9]{1,6}(\.[0-9]{1,40})?$/.test(data.priceImpactPct)) priceImpactPct = data.priceImpactPct;
  else if (typeof data.priceImpactPct === "number" && Number.isFinite(data.priceImpactPct)) priceImpactPct = String(data.priceImpactPct);
  return { outAmount: out, routeLabels: labels.length ? labels : ["Jupiter"], priceImpactPct };
}

function stellarAssetParams(prefix, t) {
  if (t.address === "native") return { [prefix + "_asset_type"]: "native" };
  const [code, issuer] = t.address.split(":");
  return {
    [prefix + "_asset_type"]: code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
    [prefix + "_asset_code"]: code,
    [prefix + "_asset_issuer"]: issuer,
  };
}

function stellarNetworkFor(from, to) {
  const nets = [from, to].filter((t) => t.verified && !t.native).map((t) => t.network);
  if (nets.includes("testnet") && nets.includes("mainnet")) throw new SwapError(400, "cross_network_pair");
  return nets.includes("testnet") ? "testnet" : "mainnet";
}

async function stellarQuote(from, to, amountIn, fetchImpl) {
  const network = stellarNetworkFor(from, to);
  const params = new URLSearchParams({
    ...stellarAssetParams("source", from),
    source_amount: formatBaseUnits(amountIn, 7),
    destination_assets: to.address === "native" ? "native" : to.address,
  });
  const data = await fetchJsonBounded(STELLAR_HORIZON[network] + "/paths/strict-send?" + params.toString(), { method: "GET" }, fetchImpl);
  const records = data && data._embedded && Array.isArray(data._embedded.records) ? data._embedded.records : null;
  if (!records) throw new Error("horizon_bad_response");
  let best = null;
  for (const r of records.slice(0, 50)) {
    if (!r || typeof r !== "object") continue;
    // Ensure the record is for the asset we asked for (defense against mismatched responses).
    if (to.address === "native") {
      if (r.destination_asset_type !== "native") continue;
    } else {
      const [code, issuer] = to.address.split(":");
      if (r.destination_asset_code !== code || r.destination_asset_issuer !== issuer) continue;
    }
    let amt;
    try {
      amt = parseStellarAmount(r.destination_amount);
    } catch {
      continue;
    }
    if (!best || amt > best.outAmount) {
      const path = Array.isArray(r.path)
        ? r.path.slice(0, 6).map((p) => (p && p.asset_type === "native" ? "XLM" : p && typeof p.asset_code === "string" ? p.asset_code.slice(0, 12) : "?"))
        : [];
      best = { outAmount: amt, path };
    }
  }
  if (!best || best.outAmount <= 0n) throw new Error("horizon_no_path");
  return { ...best, network };
}

function readQuoteInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new SwapError(400, "invalid_request");
  const chain = normalizeChain(input.chain);
  if (input.fromToken === undefined || input.toToken === undefined) throw new SwapError(400, "missing_token");
  const from = resolveToken(chain, input.fromToken);
  const to = resolveToken(chain, input.toToken);
  if (canonicalKey(chain, from) === canonicalKey(chain, to)) throw new SwapError(400, "same_token");
  if (from.verified && to.verified && from.network !== to.network && !from.native && !to.native) {
    throw new SwapError(400, "cross_network_pair");
  }
  if (chain === "stellar" && from.verified && to.verified) stellarNetworkFor(from, to);
  const slippageBps = parseSlippageBps(input.slippageBps);
  return { chain, from, to, slippageBps, amount: input.amount };
}

export async function getSwapQuote(input, { fetchImpl = fetch } = {}) {
  const { chain, from, to, slippageBps, amount } = readQuoteInput(input);
  const customInvolved = !from.verified || !to.verified;

  // Decimals: curated known; custom Solana resolved via RPC; other custom chains default to  decimals? must be known.
  let fromDecimals = from.decimals;
  let toDecimals = to.decimals;
  const warnings = [];
  if (customInvolved) warnings.push("unverified_custom_token");

  if (customInvolved && chain === "solana") {
    for (const t of [from, to]) {
      if (t.verified) continue;
      const v = await validateCustomToken({ chain, address: t.address }, { fetchImpl });
      if (!v.valid || v.decimals === null) throw new SwapError(400, "custom_token_unresolvable");
      if (t === from) fromDecimals = v.decimals;
      else toDecimals = v.decimals;
      for (const w of v.warnings) if (!warnings.includes(w)) warnings.push(w);
    }
  } else if (customInvolved && chain === "stellar") {
    fromDecimals = 7;
    toDecimals = 7;
  } else if (customInvolved && chain === "base") {
    throw new SwapError(400, "custom_token_quote_unsupported_on_base");
  }

  const amountIn = parseAmountToBaseUnits(amount, fromDecimals, chain);
  const cacheKey = [chain, from.address, to.address, amountIn.toString(), slippageBps].join("|");
  const cached = cacheGet(cacheKey);
  if (cached) return { ...cached, cached: true };

  let outAmount = null;
  let quoteSource;
  let routeLabels = [];
  let priceImpactPct = null;
  let path = undefined;
  let network = undefined;
  let fallbackReason = undefined;

  if (chain === "solana") {
    // Jupiter only indexes mainnet liquidity; devnet-only curated mints get an indicative quote.
    const devnetOnly = from.network === "devnet" || to.network === "devnet";
    if (devnetOnly) {
      fallbackReason = "devnet_mint_not_on_jupiter";
    } else {
      try {
        const q = await jupiterQuote(from, to, amountIn, slippageBps, fetchImpl);
        outAmount = q.outAmount;
        routeLabels = q.routeLabels;
        priceImpactPct = q.priceImpactPct;
        quoteSource = "jupiter_live";
      } catch (e) {
        fallbackReason = e && e.name === "TimeoutError" ? "upstream_timeout" : "upstream_unavailable";
      }
    }
  } else if (chain === "stellar") {
    if (customInvolved) {
      fallbackReason = "custom_token_not_quoted_live";
    } else {
      try {
        const q = await stellarQuote(from, to, amountIn, fetchImpl);
        outAmount = q.outAmount;
        path = q.path;
        network = q.network;
        routeLabels = [from.symbol, ...q.path, to.symbol];
        quoteSource = "stellar_horizon_live";
      } catch (e) {
        if (e instanceof SwapError) throw e;
        fallbackReason = e && e.name === "TimeoutError" ? "upstream_timeout" : "upstream_unavailable";
      }
    }
  }

  if (outAmount === null) {
    if (customInvolved) throw new SwapError(422, "no_quote_for_custom_token");
    const ind = indicativeOut(from, to, amountIn);
    if (ind === null || ind <= 0n) throw new SwapError(422, "no_quote_available");
    outAmount = ind;
    routeLabels = from.symbol === "USDC" || to.symbol === "USDC" ? [from.symbol, to.symbol] : [from.symbol, "USDC", to.symbol];
    quoteSource = chain === "base" ? "base_curated_indicative" : "indicative_fallback";
  }

  const minOut = applySlippage(outAmount, slippageBps);
  const body = {
    chain,
    fromToken: { ...tokenView(from), decimals: fromDecimals },
    toToken: { ...tokenView(to), decimals: toDecimals },
    amountIn: amountIn.toString(),
    amountInFormatted: formatBaseUnits(amountIn, fromDecimals),
    outAmount: outAmount.toString(),
    outAmountFormatted: formatBaseUnits(outAmount, toDecimals),
    minOutAmount: minOut.toString(),
    minOutAmountFormatted: formatBaseUnits(minOut, toDecimals),
    slippageBps,
    priceImpactPct,
    routeLabels,
    quoteSource,
    live: quoteSource === "jupiter_live" || quoteSource === "stellar_horizon_live",
    warnings,
    readOnly: true,
  };
  if (path !== undefined) body.path = path;
  if (network !== undefined) body.network = network;
  if (fallbackReason !== undefined && !body.live && chain !== "base") body.fallbackReason = fallbackReason;
  if (chain === "base") body.note = "Indicative curated-pair estimate; not a live Base on-chain liquidity quote.";
  if (quoteSource === "indicative_fallback") body.note = "Indicative fallback estimate; live upstream quote was unavailable.";
  if (body.live) cacheSet(cacheKey, body);
  return body;
}

export function _clearQuoteCache() {
  quoteCache.clear();
}
