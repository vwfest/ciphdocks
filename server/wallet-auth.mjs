/**
 * Cryptographic wallet-signed request authentication for off-chain Launch Pack
 * auctions and Personal Scout agents.
 *
 * Supports:
 *   - Base / EVM: EIP-191 personal_sign (verified with ethers.verifyMessage)
 *   - Solana: Ed25519 signMessage over Base58 32-byte public key
 *   - Stellar: Ed25519 signature over Stellar G... strkey 32-byte public key
 *
 * Every signed request binds:
 *   - action (e.g. "launch_pack.create", "scout.create", "scout.run", "scout.list")
 *   - wallet ("base:0x...", "solana:<pubkey>", "stellar:G...")
 *   - timestamp (within +-300s replay window)
 *   - nonce (single-use, persisted in store.auth_nonces)
 *   - bodySha256 (SHA-256 of canonicalized payload excluding auth)
 */
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { ethers } from "ethers";
import { decodeSolanaPubkey, decodeStellarStrkey } from "./commit.mjs";

export const AUTH_WINDOW_SECONDS = 300;
const NONCE_RE = /^[A-Za-z0-9_-]{12,128}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export class WalletAuthError extends Error {
  constructor(code, status = 401) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function canonicalValue(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(canonicalValue);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    if (val[k] !== undefined) out[k] = canonicalValue(val[k]);
  }
  return out;
}

/** Deterministic SHA-256 hex digest of a request payload (excluding the auth field). */
export function hashAuthPayload(payload) {
  let clean = {};
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    for (const [k, v] of Object.entries(payload)) {
      if (k !== "auth" && v !== undefined) clean[k] = v;
    }
  }
  const canonical = JSON.stringify(canonicalValue(clean));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Canonical structured message signed by the user's wallet. */
export function buildAuthMessage({ action, wallet, timestamp, nonce, bodySha256 }) {
  return [
    "CiphDocks Auth v1",
    "Action: " + action,
    "Wallet: " + wallet,
    "Timestamp: " + String(timestamp),
    "Nonce: " + nonce,
    "Body-SHA256: " + bodySha256,
  ].join("\n");
}

function decodeSignatureBytes(sig) {
  if (typeof sig !== "string" || sig.length < 32 || sig.length > 256) return null;
  if (/^(0x)?[0-9a-fA-F]{128}$/.test(sig)) {
    return Buffer.from(sig.replace(/^0x/, ""), "hex");
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) {
    const b = Buffer.from(sig, "base64");
    if (b.length === 64) return b;
  }
  // Base58 64-byte signature (Solana wallets sometimes return base58)
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  if (/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(sig)) {
    let n = 0n;
    for (const c of sig) {
      const i = B58.indexOf(c);
      if (i < 0) return null;
      n = n * 58n + BigInt(i);
    }
    let hex = n.toString(16);
    if (hex.length % 2) hex = "0" + hex;
    const raw = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
    let zeros = 0;
    for (const c of sig) { if (c === "1") zeros++; else break; }
    const full = Buffer.concat([Buffer.alloc(zeros), raw]);
    if (full.length === 64) return full;
  }
  return null;
}

function verifyEd25519Message(pubKey32, message, signature) {
  const sigBytes = decodeSignatureBytes(signature);
  if (!sigBytes || sigBytes.length !== 64) return false;
  try {
    const keyObj = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubKey32]),
      format: "der",
      type: "spki",
    });
    return cryptoVerify(null, Buffer.from(message, "utf8"), keyObj, sigBytes);
  } catch {
    return false;
  }
}

export function normalizeWallet(chain, address) {
  if (typeof chain !== "string" || typeof address !== "string") {
    throw new WalletAuthError("invalid_wallet_auth");
  }
  const c = chain.trim().toLowerCase();
  const a = address.trim();
  if (c === "base" || c === "evm" || c === "ethereum") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a) || /^0x0{40}$/i.test(a)) {
      throw new WalletAuthError("invalid_wallet_address");
    }
    const checksummed = ethers.getAddress(a);
    return { chain: "base", address: checksummed, wallet: "base:" + checksummed.toLowerCase(), pubKey: null };
  }
  if (c === "solana") {
    const pub = decodeSolanaPubkey(a);
    if (!pub || pub.every((b) => b === 0)) throw new WalletAuthError("invalid_wallet_address");
    return { chain: "solana", address: a, wallet: "solana:" + a, pubKey: pub };
  }
  if (c === "stellar") {
    const decoded = decodeStellarStrkey(a, "account");
    if (!decoded) throw new WalletAuthError("invalid_wallet_address");
    return { chain: "stellar", address: a, wallet: "stellar:" + a, pubKey: decoded.key };
  }
  throw new WalletAuthError("unsupported_auth_chain");
}

/**
 * Parse a JSON or base64url-encoded X-CiphDocks-Auth header value (used for GET endpoints).
 */
export function parseAuthHeader(headerValue) {
  if (typeof headerValue !== "string" || !headerValue.trim() || headerValue.length > 2048) return null;
  const trimmed = headerValue.trim();
  try {
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
    const decoded = Buffer.from(trimmed, "base64url").toString("utf8");
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

/**
 * Verify a wallet-signed request and consume its single-use auth nonce.
 * Returns { chain, address, wallet }.
 */
export function verifyWalletAuth({ auth, action, payload, store, nowSec }) {
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
    throw new WalletAuthError("wallet_auth_required", 401);
  }
  const allowed = new Set(["chain", "address", "signature", "timestamp", "nonce"]);
  for (const k of Object.keys(auth)) {
    if (!allowed.has(k)) throw new WalletAuthError("invalid_wallet_auth", 401);
  }
  const { chain, address, signature, timestamp, nonce } = auth;
  if (typeof signature !== "string" || signature.length < 32 || signature.length > 256) {
    throw new WalletAuthError("invalid_wallet_signature", 401);
  }
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp)) {
    throw new WalletAuthError("invalid_auth_timestamp", 401);
  }
  if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) {
    throw new WalletAuthError("invalid_auth_nonce", 401);
  }

  const now = typeof nowSec === "function" ? nowSec() : Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > AUTH_WINDOW_SECONDS) {
    throw new WalletAuthError("auth_timestamp_expired", 401);
  }

  const norm = normalizeWallet(chain, address);
  const bodySha256 = hashAuthPayload(payload);
  const message = buildAuthMessage({
    action,
    wallet: norm.wallet,
    timestamp,
    nonce,
    bodySha256,
  });

  let ok = false;
  if (norm.chain === "base") {
    try {
      const recovered = ethers.verifyMessage(message, signature);
      ok = recovered.toLowerCase() === norm.address.toLowerCase();
    } catch {
      ok = false;
    }
  } else {
    ok = verifyEd25519Message(norm.pubKey, message, signature);
  }

  if (!ok) {
    throw new WalletAuthError("invalid_wallet_signature", 401);
  }

  // Consume single-use auth nonce to prevent replay
  if (store) {
    const nonceKey = norm.wallet + ":" + action + ":" + nonce;
    store.transaction((tx) => {
      for (const [k, v] of tx.entries("auth_nonces")) {
        if (v && typeof v.expiresAt === "number" && v.expiresAt <= now) {
          tx.del("auth_nonces", k);
        }
      }
      const prior = tx.get("auth_nonces", nonceKey);
      if (prior && prior.expiresAt > now) {
        throw new WalletAuthError("auth_nonce_replayed", 401);
      }
      tx.put("auth_nonces", nonceKey, {
        wallet: norm.wallet,
        action,
        expiresAt: now + AUTH_WINDOW_SECONDS * 2,
      });
    });
  }

  return { chain: norm.chain, address: norm.address, wallet: norm.wallet };
}
