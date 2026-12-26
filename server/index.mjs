import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isIP } from "node:net";
import { NETWORKS, X402Facilitator, BoundedTtlNonceStore, decodePaymentHeader } from "../packages/x402-facilitator/src/index.ts";
import { COMMIT_MAX_BODY_BYTES, CommitError, buildCommitResponse } from "./commit.mjs";
import { createPhase2, Phase2Error } from "./phase2.mjs";
import { openPhase2Store, PersistentNonceStore } from "./db.mjs";
import { listTokens, getSwapQuote, validateCustomToken, SwapError } from "./swap.mjs";
import { getWalletBalances, balanceInputFromSearch } from "./balances.mjs";
import { createSwapExecution } from "./swap-execution.mjs";

function isMainnetSwapEnabled() {
  return process.env.ENABLE_MAINNET_SWAP === "true";
}

function isSwapPath(pathname) {
  // Also cover encoded, repeated-slash, and case variants. Actual swap routes
  // below still use exact matching; this broader check only fails closed.
  const decoded = pathname.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const normalized = decoded.replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
  return normalized === "/api/swap" || normalized.startsWith("/api/swap/");
}

const swapExecution = createSwapExecution();
const quotedSwap = (input) => swapExecution.quote(input, getSwapQuote);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_DIST = path.resolve(ROOT, "packages/web/dist");
const STELLAR_DEPLOYMENT = path.resolve(ROOT, "deployments/stellar-testnet.json");
const BASE_DEPLOYMENT = path.resolve(ROOT, "packages/web/src/deployments/base-sepolia.json");
const SOLANA_DEPLOYMENT = path.resolve(ROOT, "deployments/solana-devnet.json");

const MAX_BODY_BYTES = 32 * 1024;
const MAX_URL_BYTES = 2048;
const MAX_NONCES = 10_000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

class BoundedNonceStore {
  constructor(limit) {
    this.limit = limit;
    this.seen = new Set();
  }
  has(key) {
    return this.seen.has(key);
  }
  add(key) {
    if (this.seen.size >= this.limit && !this.seen.has(key)) {
      const err = new Error("nonce_store_full");
      err.code = "nonce_store_full";
      throw err;
    }
    this.seen.add(key);
  }
}

// Bounded capacity + TTL eviction of expired nonces; live nonces are never evicted (fail closed).
const phase2Store = openPhase2Store();
const facilitator = new X402Facilitator(new PersistentNonceStore(phase2Store, MAX_NONCES));
const phase2 = createPhase2({ facilitator, store: phase2Store });
void BoundedTtlNonceStore;

function securityHeaders(extra = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' https://api.devnet.solana.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    ...extra,
  };
}

function send(res, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  res.writeHead(status, securityHeaders({
    "Content-Length": String(payload.length),
    ...headers,
  }));
  res.end(payload);
}

function sendJson(res, status, value, headers = {}) {
  const text = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  send(res, status, text, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function deploymentsPayload() {
  const stellar = readJsonFile(STELLAR_DEPLOYMENT);
  let base = null;
  try {
    base = readJsonFile(BASE_DEPLOYMENT);
  } catch {
    base = { network: "eip155:84532", deployed: false };
  }
  let solana = null;
  try {
    solana = readJsonFile(SOLANA_DEPLOYMENT);
  } catch {
    solana = { network: "solana:devnet", chainId: 900, status: "local-verified-ready-for-devnet" };
  }
  return {
    service: "ciphdocks",
    mainnetSwapEnabled: isMainnetSwapEnabled(),
    stellarTestnet: stellar,
    baseSepolia: base,
    solanaDevnet: solana,
  };
}

function supportedPayload() {
  const kinds = Object.values(NETWORKS).map((cfg) => ({
    x402Version: 2,
    scheme: "exact",
    network: cfg.network,
    asset: cfg.usdcAsset,
    extra: {
      name: cfg.usdcName,
      version: cfg.usdcVersion,
      decimals: cfg.decimals,
    },
  }));
  return {
    kinds,
    service: "ciphdocks",
    settlement: "local-verification",
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractPaymentAndRequirements(body) {
  if (!isPlainObject(body)) return { error: "invalid_body" };
  let payment = body.payment ?? body.paymentPayload ?? body.payload;
  const requirements = body.requirements ?? body.paymentRequirements;
  if (typeof payment === "string") {
    payment = decodePaymentHeader(payment);
    if (!payment) return { error: "invalid_payment_header" };
  }
  if (!isPlainObject(payment) || !isPlainObject(requirements)) {
    return { error: "missing_payment_or_requirements" };
  }
  return { payment, requirements };
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = req.headers["content-length"];
    if (declared != null && declared !== "") {
      const n = Number(declared);
      if (!Number.isFinite(n) || n < 0 || n > maxBytes) {
        reject(Object.assign(new Error("payload_too_large"), { status: 413 }));
        req.resume();
        return;
      }
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(Object.assign(new Error("payload_too_large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function safeStaticPath(urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const relative = decoded.replace(/^\/+/, "");
  const resolved = path.resolve(WEB_DIST, relative);
  const root = path.resolve(WEB_DIST);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function insideRoot(candidate) {
  let real;
  let rootReal;
  try {
    real = fs.realpathSync(candidate);
    rootReal = fs.realpathSync(WEB_DIST);
  } catch {
    return false;
  }
  return real === rootReal || real.startsWith(rootReal + path.sep);
}

function serveFile(req, res, filePath, cache) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile() || !insideRoot(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const data = fs.readFileSync(filePath);
  const headers = {
    "Content-Type": type,
    "Cache-Control": cache,
  };
  if (req.method === "HEAD") {
    res.writeHead(200, securityHeaders({ ...headers, "Content-Length": String(data.length) }));
    res.end();
    return true;
  }
  send(res, 200, data, headers);
  return true;
}

function serveStatic(req, res, pathname) {
  const target = safeStaticPath(pathname);
  if (!target) {
    sendJson(res, 400, { error: "bad_path" });
    return;
  }
  if (pathname === "/" || pathname === "") {
    if (serveFile(req, res, path.join(WEB_DIST, "index.html"), "no-cache")) return;
    sendJson(res, 503, { error: "web_build_missing" });
    return;
  }
  if (serveFile(req, res, target, pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache")) {
    return;
  }
  const ext = path.extname(pathname);
  const acceptsHtml = String(req.headers.accept || "").includes("text/html");
  if (!ext || acceptsHtml) {
    if (serveFile(req, res, path.join(WEB_DIST, "index.html"), "no-cache")) return;
  }
  sendJson(res, 404, { error: "not_found" });
}

async function handleX402Post(req, res, kind) {
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype !== "application/json") {
    sendJson(res, 415, { error: "unsupported_media_type" });
    req.resume();
    return;
  }
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    const status = err && err.status === 413 ? 413 : 400;
    if (!res.headersSent) {
      sendJson(res, status, { error: status === 413 ? "payload_too_large" : "bad_request" });
    }
    return;
  }
  let body;
  try {
    body = JSON.parse(raw.toString("utf8") || "null");
  } catch {
    sendJson(res, 400, { error: "invalid_json" });
    return;
  }
  const wantsOnchain = isPlainObject(body) && (body.mode === "onchain" ||
    ((body.txHash !== undefined || body.txSignature !== undefined) && body.payment === undefined && body.paymentPayload === undefined));
  if (wantsOnchain && body.requirements === undefined && body.paymentRequirements === undefined) {
    try {
      const out = await phase2.settleOnchain(body, kind === "settle");
      sendJson(res, 200, out);
    } catch (err) {
      if (err instanceof Phase2Error) {
        sendJson(res, err.status, { error: err.code });
        return;
      }
      sendJson(res, 400, { error: "invalid_settlement_request" });
    }
    return;
  }
  if (isPlainObject(body) && (body.challenge !== undefined || body.challengeId !== undefined) &&
      body.requirements === undefined && body.paymentRequirements === undefined) {
    try {
      const out = phase2.challengeVerifyOrSettle(body, kind === "settle");
      sendJson(res, 200, out);
    } catch (err) {
      if (err && err.code === "nonce_store_full") {
        sendJson(res, 503, { error: "capacity_exceeded" });
        return;
      }
      if (err instanceof Phase2Error) {
        sendJson(res, err.status, { error: err.code });
        return;
      }
      sendJson(res, 400, { error: "invalid_payment" });
    }
    return;
  }
  const extracted = extractPaymentAndRequirements(body);
  if (extracted.error) {
    sendJson(res, 400, { error: extracted.error });
    return;
  }
  try {
    phase2.assertX402Durable();
    if (kind === "verify") {
      sendJson(res, 200, facilitator.verify(extracted.payment, extracted.requirements));
      return;
    }
    sendJson(res, 200, facilitator.settle(extracted.payment, extracted.requirements));
  } catch (err) {
    if (err instanceof Phase2Error) {
      sendJson(res, err.status, { error: err.code });
      return;
    }
    if (err && err.code === "nonce_store_full") {
      sendJson(res, 503, { error: "capacity_exceeded" });
      return;
    }
    sendJson(res, 400, { error: "invalid_payment" });
  }
}

// Resolve the real client IP safely behind Vercel or Render proxies without allowing
// client-spoofed leftmost X-Forwarded-For values.
export function clientAddress(req, env = process.env) {
  if (env.VERCEL === "1") {
    const forwarded = req.headers["x-vercel-forwarded-for"];
    if (typeof forwarded === "string") {
      const ip = forwarded.split(",").pop()?.trim() || "";
      if (isIP(ip)) return ip;
    }
  }
  if (env.RENDER === "true" || env.TRUST_PROXY === "1") {
    const cf = req.headers["cf-connecting-ip"] ?? req.headers["true-client-ip"];
    if (typeof cf === "string" && isIP(cf.trim())) return cf.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string") {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
      for (let i = parts.length - 1; i >= 0; i--) {
        if (isIP(parts[i])) return parts[i];
      }
    }
  }
  return String(req.socket?.remoteAddress || "unknown");
}

// Tight fixed-window limiter keyed on real client IP.
const COMMIT_WINDOW_MS = 60_000;
const COMMIT_MAX_PER_WINDOW = 60;
const PHASE2_MAX_PER_WINDOW = 120;
const COMMIT_MAX_CLIENTS = 5_000;
const commitHits = new Map();
const phase2Hits = new Map();

function phase2RateLimited(req) {
  const now = Date.now();
  const key = clientAddress(req);
  if (phase2Hits.size > COMMIT_MAX_CLIENTS) {
    for (const [k, v] of phase2Hits) if (now - v.start >= COMMIT_WINDOW_MS) phase2Hits.delete(k);
    if (phase2Hits.size > COMMIT_MAX_CLIENTS) phase2Hits.clear();
  }
  const entry = phase2Hits.get(key);
  if (!entry || now - entry.start >= COMMIT_WINDOW_MS) {
    phase2Hits.set(key, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > PHASE2_MAX_PER_WINDOW;
}

function commitRateLimited(req) {
  const now = Date.now();
  const key = clientAddress(req);
  if (commitHits.size > COMMIT_MAX_CLIENTS) {
    for (const [k, v] of commitHits) {
      if (now - v.start >= COMMIT_WINDOW_MS) commitHits.delete(k);
    }
    if (commitHits.size > COMMIT_MAX_CLIENTS) commitHits.clear();
  }
  const entry = commitHits.get(key);
  if (!entry || now - entry.start >= COMMIT_WINDOW_MS) {
    commitHits.set(key, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > COMMIT_MAX_PER_WINDOW;
}

async function handleCommitPost(req, res) {
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype !== "application/json") {
    sendJson(res, 415, { error: "unsupported_media_type" });
    req.resume();
    return;
  }
  if (commitRateLimited(req)) {
    sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": "60" });
    req.resume();
    return;
  }
  let raw;
  try {
    raw = await readBody(req, COMMIT_MAX_BODY_BYTES);
  } catch (err) {
    const status = err && err.status === 413 ? 413 : 400;
    if (!res.headersSent) {
      sendJson(res, status, { error: status === 413 ? "payload_too_large" : "bad_request" });
    }
    return;
  }
  let body;
  try {
    body = JSON.parse(raw.toString("utf8") || "null");
  } catch {
    sendJson(res, 400, { error: "invalid_json" });
    return;
  }
  try {
    sendJson(res, 200, await buildCommitResponse(body));
  } catch (err) {
    if (err instanceof CommitError) {
      sendJson(res, err.status, { error: err.code });
      return;
    }
    sendJson(res, 500, { error: "commitment_failed" });
  }
}


async function handlePhase2Post(req, res, fn, opts = {}) {
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype !== "application/json" && !(opts.allowEmpty && ctype === "")) {
    sendJson(res, 415, { error: "unsupported_media_type" });
    req.resume();
    return;
  }
  if (phase2RateLimited(req)) {
    sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": "60" });
    req.resume();
    return;
  }
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    const status = err && err.status === 413 ? 413 : 400;
    if (!res.headersSent) {
      sendJson(res, status, { error: status === 413 ? "payload_too_large" : "bad_request" });
    }
    return;
  }
  let body = null;
  const text = raw.toString("utf8").trim();
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }
  } else if (!opts.allowEmpty) {
    sendJson(res, 400, { error: "invalid_json" });
    return;
  }
  try {
    const out = await fn(body);
    sendJson(res, out.status, out.body);
  } catch (err) {
    if (err instanceof Phase2Error) {
      sendJson(res, err.status, { error: err.code });
      return;
    }
    if (err && err.code === "nonce_store_full") {
      sendJson(res, 503, { error: "capacity_exceeded" });
      return;
    }
    sendJson(res, 400, { error: "invalid_request" });
  }
}

// Fixed-window limiter for swap quote/validation endpoints (they fan out to upstream APIs).
const SWAP_WINDOW_MS = 60_000;
const SWAP_MAX_PER_WINDOW = 120;
const SWAP_MAX_CLIENTS = 5_000;
const swapHits = new Map();

function swapRateLimited(req) {
  const now = Date.now();
  const key = clientAddress(req);
  if (swapHits.size > SWAP_MAX_CLIENTS) {
    for (const [k, v] of swapHits) {
      if (now - v.start >= SWAP_WINDOW_MS) swapHits.delete(k);
    }
    if (swapHits.size > SWAP_MAX_CLIENTS) swapHits.clear();
  }
  const entry = swapHits.get(key);
  if (!entry || now - entry.start >= SWAP_WINDOW_MS) {
    swapHits.set(key, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > SWAP_MAX_PER_WINDOW;
}

let activeSwapBuilds = 0;
const statusHits = new Map();
function statusRateLimited(req) {
  const now = Date.now();
  const key = clientAddress(req);
  if (statusHits.size > SWAP_MAX_CLIENTS) {
    for (const [k, v] of statusHits) if (now - v.start >= 60_000) statusHits.delete(k);
    if (statusHits.size > SWAP_MAX_CLIENTS && !statusHits.has(key)) return true;
  }
  let entry = statusHits.get(key);
  if (!entry || now - entry.start >= 60_000) {
    entry = { start: now, count: 0 };
    statusHits.set(key, entry);
  }
  entry.count++;
  return entry.count > 600;
}

async function handleSwapPost(req, res, fn) {
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (ctype !== "application/json") {
    sendJson(res, 415, { error: "unsupported_media_type" });
    req.resume();
    return;
  }
  let raw;
  try {
    raw = await readBody(req, 4096);
  } catch (err) {
    const status = err && err.status === 413 ? 413 : 400;
    if (!res.headersSent) sendJson(res, status, { error: status === 413 ? "payload_too_large" : "bad_request" });
    return;
  }
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    sendJson(res, 400, { error: "invalid_json" });
    return;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendJson(res, 400, { error: "invalid_request" });
    return;
  }
  try {
    sendJson(res, 200, await fn(body));
  } catch (err) {
    if (err instanceof SwapError) {
      sendJson(res, err.status, { error: err.code });
      return;
    }
    sendJson(res, 500, { error: "internal_error" });
  }
}

export async function handleRequest(req, res) {
  try {
    const url = req.url || "/";
    if (Buffer.byteLength(url) > MAX_URL_BYTES) {
      sendJson(res, 414, { error: "uri_too_long" });
      return;
    }
    let pathname;
    try {
      pathname = new URL(url, "http://localhost").pathname;
    } catch {
      sendJson(res, 400, { error: "bad_path" });
      return;
    }

    if (isSwapPath(pathname) && !isMainnetSwapEnabled()) {
      sendJson(res, 503, { error: "mainnet_swap_disabled" }, { "Cache-Control": "no-store" });
      req.resume();
      return;
    }

    if (pathname === "/api/health") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        service: "ciphdocks",
        mainnetSwapEnabled: isMainnetSwapEnabled(),
        chains: ["base-sepolia", "stellar-testnet", "solana-devnet"],
      });
      return;
    }

    if (pathname === "/api/deployments") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      try {
        sendJson(res, 200, deploymentsPayload());
      } catch {
        sendJson(res, 500, { error: "deployments_unavailable" });
      }
      return;
    }

    if (pathname === "/api/x402/supported") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      sendJson(res, 200, supportedPayload());
      return;
    }

    if (pathname === "/api/x402/verify" || pathname === "/api/x402/settle") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      await handleX402Post(req, res, pathname.endsWith("/settle") ? "settle" : "verify");
      return;
    }

    if (pathname === "/api/commit") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      await handleCommitPost(req, res);
      return;
    }


    if (pathname === "/api/x402/health") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      sendJson(res, 200, { ...phase2.x402Health(), mainnetSwapEnabled: isMainnetSwapEnabled() });
      return;
    }

    if (pathname === "/api/x402/challenge") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      await handlePhase2Post(req, res, (body) => {
        const challenge = phase2.issueChallenge(body ?? {});
        return {
          status: 402,
          body: {
            x402Version: 2,
            error: "payment_required",
            accepts: [{
              scheme: "exact",
              network: challenge.network,
              asset: challenge.asset,
              payTo: challenge.recipient,
              maxAmountRequired: challenge.maxAmountMicroUsdc,
              resource: challenge.resource,
              maxTimeoutSeconds: challenge.expiresAt - challenge.issuedAt,
            }],
            challenge,
          },
        };
      }, { allowEmpty: true });
      return;
    }

    if (pathname === "/api/x402/demo") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      await handlePhase2Post(req, res, async (body) => ({ status: 200, body: await phase2.demoChallengeFlow(body) }), { allowEmpty: true });
      return;
    }

    if ((pathname === "/api/launch-packs" && req.method !== "POST") || pathname === "/api/scouts") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      try {
        const authHeader = req.headers["x-ciphdocks-auth"];
        sendJson(res, 200, pathname === "/api/launch-packs" ? phase2.launchPackList(authHeader) : phase2.scoutList(authHeader));
      } catch (err) {
        if (err instanceof Phase2Error) sendJson(res, err.status, { error: err.code });
        else sendJson(res, 401, { error: "invalid_wallet_auth" });
      }
      return;
    }

    const phase2Posts = {
      "/api/launch-packs": (b) => phase2.launchPackCreate(b),
      "/api/launch-packs/commit": (b) => phase2.launchPackCommit(b),
      "/api/launch-packs/reveal": (b) => phase2.launchPackReveal(b),
      "/api/launch-packs/settle": (b) => phase2.launchPackSettle(b),
      "/api/launch-packs/demo": (b) => phase2.launchPackDemo(b),
      "/api/scouts/create": (b) => phase2.scoutCreate(b),
      "/api/scouts/run": (b) => phase2.scoutRun(b),
    };
    if (Object.prototype.hasOwnProperty.call(phase2Posts, pathname) && req.method === "POST") {
      await handlePhase2Post(req, res, async (body) => ({ status: 200, body: await phase2Posts[pathname](body) }), {
        allowEmpty: pathname === "/api/launch-packs/demo",
      });
      return;
    }
    if (Object.prototype.hasOwnProperty.call(phase2Posts, pathname) && pathname !== "/api/launch-packs") {
      sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
      return;
    }

    if (pathname === "/api/swap/balances") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      if (swapRateLimited(req)) {
        sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": "60" });
        return;
      }
      try {
        const sp = new URL(url, "http://localhost").searchParams;
        sendJson(res, 200, await getWalletBalances(balanceInputFromSearch(sp)));
      } catch (err) {
        if (err instanceof SwapError) sendJson(res, err.status, { error: err.code });
        else sendJson(res, 500, { error: "internal_error" });
      }
      return;
    }

    if (pathname === "/api/swap/tokens") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
        return;
      }
      try {
        const chain = new URL(url, "http://localhost").searchParams.get("chain");
        sendJson(res, 200, listTokens(chain === null ? undefined : chain));
      } catch (err) {
        if (err instanceof SwapError) sendJson(res, err.status, { error: err.code });
        else sendJson(res, 500, { error: "internal_error" });
      }
      return;
    }

    if (["/api/swap/build-tx", "/api/swap/broadcast", "/api/swap/status"].includes(pathname)) {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
        return;
      }
      const origin = req.headers.origin;
      if (origin !== undefined) {
        let sameOrigin = false;
        try { sameOrigin = new URL(origin).host === req.headers.host; } catch {}
        if (!sameOrigin) {
          sendJson(res, 403, { error: "cross_origin_rejected" });
          req.resume();
          return;
        }
      }
      if (req.headers["sec-fetch-site"] === "cross-site") {
        sendJson(res, 403, { error: "cross_origin_rejected" });
        req.resume();
        return;
      }
      const limited = pathname === "/api/swap/status" ? statusRateLimited(req) : swapRateLimited(req);
      if (limited) {
        sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": "60" });
        req.resume();
        return;
      }
      const ctype = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (ctype !== "application/json") {
        sendJson(res, 415, { error: "unsupported_media_type" });
        req.resume();
        return;
      }
      let body;
      try {
        const raw = await readBody(req, pathname === "/api/swap/broadcast" ? 8192 : 4096);
        body = JSON.parse(raw.toString("utf8"));
      } catch (err) {
        const status = err && err.status === 413 ? 413 : 400;
        if (!res.headersSent) sendJson(res, status, { error: status === 413 ? "payload_too_large" : "invalid_json" });
        return;
      }
      if (!isPlainObject(body)) {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const building = pathname === "/api/swap/build-tx";
      if (building && activeSwapBuilds >= 32) {
        sendJson(res, 503, { error: "swap_capacity_exceeded" });
        return;
      }
      if (building) activeSwapBuilds++;
      try {
        if (building) {
          const out = await swapExecution.build(body);
          if (out && out.status === 501 && out.body) sendJson(res, 501, out.body);
          else sendJson(res, 200, out);
        } else if (pathname === "/api/swap/broadcast") {
          sendJson(res, 200, await swapExecution.broadcast(body));
        } else {
          sendJson(res, 200, await swapExecution.status(body));
        }
      } catch (err) {
        if (err instanceof SwapError) {
          sendJson(res, err.status, { ...(err.details || {}), error: err.code });
        } else {
          sendJson(res, 500, { error: "internal_error" });
        }
      } finally {
        if (building) activeSwapBuilds--;
      }
      return;
    }

    if (pathname === "/api/swap/quote" && (req.method === "GET" || req.method === "HEAD")) {
      if (swapRateLimited(req)) {
        sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": "60" });
        return;
      }
      try {
        const sp = new URL(url, "http://localhost").searchParams;
        const input = {};
        for (const k of ["chain", "fromToken", "toToken", "amount", "slippageBps"]) {
          if (sp.getAll(k).length > 1) throw new SwapError(400, "duplicate_parameter");
          if (sp.has(k)) input[k] = sp.get(k);
        }
        sendJson(res, 200, await quotedSwap(input));
      } catch (err) {
        if (err instanceof SwapError) sendJson(res, err.status, { error: err.code });
        else sendJson(res, 500, { error: "internal_error" });
      }
      return;
    }

    if (pathname === "/api/swap/quote" || pathname === "/api/swap/validate-token") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" }, { Allow: pathname === "/api/swap/quote" ? "GET, HEAD, POST" : "POST" });
        return;
      }
      if (swapRateLimited(req)) {
        sendJson(res, 429, { error: "rate_limited" }, { "Retry-After": "60" });
        req.resume();
        return;
      }
      await handleSwapPost(req, res, pathname === "/api/swap/quote" ? quotedSwap : validateCustomToken);
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
      return;
    }

    serveStatic(req, res, pathname);
  } catch {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "internal_error" });
    } else {
      res.end();
    }
  }
}

export function createApp() {
  const server = http.createServer(handleRequest);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  return server;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (!process.env.VERCEL && isDirectRun()) {
  const server = createApp();
  const port = Number(process.env.PORT || 3000);
  const host = "0.0.0.0";

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error("Invalid PORT");
    process.exit(1);
  }

  server.listen(port, host, () => {
    console.log("ciphdocks listening on " + host + ":" + port);
  });
}
