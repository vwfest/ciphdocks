import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getNetworkConfig, networkForChainId } from "./networks.ts";
import { parseMicroUsdc } from "./verifier.ts";

export const CHALLENGE_DOMAIN = "ciphdocks-x402-challenge-v1";
export const DEFAULT_CHALLENGE_TTL_SECONDS = 300;
export const MAX_CHALLENGE_TTL_SECONDS = 600;
export const MIN_CHALLENGE_TTL_SECONDS = 5;

export interface X402Challenge {
  challengeId: string;
  chainId: number;
  network: string;
  asset: string;
  recipient: string;
  maxAmountMicroUsdc: string;
  nonce: string;
  memo: string;
  resource: string;
  issuedAt: number;
  expiresAt: number;
  bindingHash: string;
  mac: string;
}

export interface ChallengeRequest {
  network: string;
  recipient: string;
  maxAmountMicroUsdc: string;
  resource?: string;
  ttlSeconds?: number;
}

export class ChallengeError extends Error {
  code: string;
  status: number;
  constructor(code: string, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const ID_RE = /^0x[0-9a-f]{32}$/;
const NONCE_RE = /^0x[0-9a-f]{64}$/;
const RESOURCE_RE = /^\/[A-Za-z0-9\-._~\/]{0,200}$/;

export function canonicalChallengeBinding(c: Omit<X402Challenge, "bindingHash" | "mac">): string {
  return JSON.stringify([
    CHALLENGE_DOMAIN,
    c.challengeId,
    c.chainId,
    c.network,
    c.asset,
    c.recipient,
    c.maxAmountMicroUsdc,
    c.nonce,
    c.memo,
    c.resource,
    c.issuedAt,
    c.expiresAt,
  ]);
}

export function challengeBindingHash(c: Omit<X402Challenge, "bindingHash" | "mac">): string {
  return "0x" + createHash("sha256").update(canonicalChallengeBinding(c), "utf8").digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * Issues and tracks HTTP 402 challenges. Each challenge binds
 * (challengeId, chainId, asset, recipient, maxAmountMicroUsdc, nonce, expiresAt)
 * under SHA-256 and an HMAC so a client cannot alter any field. Challenges are
 * single-use: settlement consumes them. Storage is bounded by TTL and capacity.
 */
export class ChallengeRegistry {
  private key: Buffer;
  private readonly challenges = new Map<string, { challenge: X402Challenge; state: "open" | "pending" | "settled"; pendingUntil?: number }>();
  readonly capacity: number;

  constructor(options?: { hmacKey?: Buffer; capacity?: number }) {
    this.key = options?.hmacKey ?? randomBytes(32);
    this.capacity = options?.capacity ?? 5_000;
  }

  private mac(bindingHash: string): string {
    return "0x" + createHmac("sha256", this.key).update(bindingHash, "utf8").digest("hex");
  }

  private prune(now: number): void {
    for (const [id, e] of this.challenges) {
      // Keep settled entries until expiry so a replay is reported as replay, not unknown.
      if (e.challenge.expiresAt + 60 <= now) this.challenges.delete(id);
    }
  }

  size(): number {
    return this.challenges.size;
  }

  issue(req: ChallengeRequest, now: number): X402Challenge {
    if (!req || typeof req !== "object") throw new ChallengeError("invalid_challenge_request");
    const cfg = getNetworkConfig(req.network);
    if (!cfg) throw new ChallengeError("unsupported_network");
    if (typeof req.recipient !== "string" || req.recipient.length < 3 || req.recipient.length > 128 ||
        !/^[A-Za-z0-9:_\-.]+$/.test(req.recipient)) {
      throw new ChallengeError("invalid_recipient");
    }
    if (parseMicroUsdc(req.maxAmountMicroUsdc) == null) throw new ChallengeError("invalid_amount");
    const resource = req.resource ?? "/api/scout/research";
    if (typeof resource !== "string" || !RESOURCE_RE.test(resource)) throw new ChallengeError("invalid_resource");
    let ttl = req.ttlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
    if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < MIN_CHALLENGE_TTL_SECONDS || ttl > MAX_CHALLENGE_TTL_SECONDS) {
      throw new ChallengeError("invalid_ttl");
    }
    this.prune(now);
    if (this.challenges.size >= this.capacity) throw new ChallengeError("challenge_capacity_exceeded", 503);

    const challengeId = "0x" + randomBytes(16).toString("hex");
    const memo = "ciphdocks:" + challengeId.slice(2, 18);
    const base = {
      challengeId,
      chainId: cfg.chainId,
      network: cfg.network,
      asset: cfg.usdcAsset,
      recipient: req.recipient,
      maxAmountMicroUsdc: req.maxAmountMicroUsdc,
      nonce: "0x" + randomBytes(32).toString("hex"),
      memo,
      resource,
      issuedAt: now,
      expiresAt: now + ttl,
    };
    const bindingHash = challengeBindingHash(base);
    const challenge: X402Challenge = { ...base, bindingHash, mac: this.mac(bindingHash) };
    this.challenges.set(challenge.challengeId, { challenge, state: "open" });
    return challenge;
  }

  /** Validate a presented challenge (integrity, MAC, expiry). Does not consume it. */
  check(presented: unknown, now: number): { ok: true; challenge: X402Challenge } | { ok: false; reason: string } {
    if (!presented || typeof presented !== "object" || Array.isArray(presented)) return { ok: false, reason: "invalid_challenge" };
    const p = presented as Record<string, unknown>;
    if (typeof p.challengeId !== "string" || !ID_RE.test(p.challengeId)) return { ok: false, reason: "invalid_challenge" };
    const entry = this.challenges.get(p.challengeId);
    if (!entry) return { ok: false, reason: "unknown_challenge" };
    const stored = entry.challenge;
    const fields: (keyof X402Challenge)[] = [
      "challengeId", "chainId", "network", "asset", "recipient", "maxAmountMicroUsdc",
      "nonce", "memo", "resource", "issuedAt", "expiresAt", "bindingHash", "mac",
    ];
    for (const f of fields) {
      if (p[f] !== stored[f]) return { ok: false, reason: "challenge_tampered" };
    }
    if (typeof stored.nonce !== "string" || !NONCE_RE.test(stored.nonce)) return { ok: false, reason: "invalid_challenge" };
    const recomputed = challengeBindingHash(stored);
    if (!safeEqualHex(recomputed, stored.bindingHash)) return { ok: false, reason: "challenge_tampered" };
    if (!safeEqualHex(this.mac(recomputed), stored.mac)) return { ok: false, reason: "challenge_tampered" };
    const net = networkForChainId(stored.chainId);
    if (!net || net.network !== stored.network) return { ok: false, reason: "chain_mismatch" };
    if (stored.issuedAt > now + 30) return { ok: false, reason: "future_skew" };
    if (now >= stored.expiresAt) return { ok: false, reason: "challenge_expired" };
    if (entry.state === "settled") return { ok: false, reason: "challenge_replayed" };
    if (entry.state === "pending" && (entry.pendingUntil ?? 0) > now) {
      return { ok: false, reason: "settlement_in_progress" };
    }
    return { ok: true, challenge: stored };
  }

  /** Mark a challenge settled. Returns false if it was already consumed. */
  consume(challengeId: string): boolean {
    const entry = this.challenges.get(challengeId);
    if (!entry || entry.state === "settled") return false;
    entry.state = "settled";
    return true;
  }

  lookup(challengeId: string): X402Challenge | undefined {
    return this.challenges.get(challengeId)?.challenge;
  }

  // ------------------------------------------------------------ persistence hooks
  /** Replace the HMAC key (restored from persistent storage so MACs survive restarts). */
  setHmacKey(key: Buffer): void {
    if (!Buffer.isBuffer(key) || key.length < 32) throw new ChallengeError("invalid_hmac_key", 500);
    this.key = Buffer.from(key);
  }

  hmacKey(): Buffer {
    return Buffer.from(this.key);
  }

  /** Insert or replace a stored challenge record (used when loading from persistent storage). */
  putRecord(challenge: X402Challenge, state: "open" | "pending" | "settled", pendingUntil?: number): void {
    this.challenges.set(challenge.challengeId, { challenge: { ...challenge }, state, pendingUntil });
  }

  getRecord(challengeId: string): { challenge: X402Challenge; state: "open" | "pending" | "settled"; pendingUntil?: number } | undefined {
    const e = this.challenges.get(challengeId);
    return e ? { challenge: { ...e.challenge }, state: e.state, pendingUntil: e.pendingUntil } : undefined;
  }

  dropRecord(challengeId: string): void {
    this.challenges.delete(challengeId);
  }

  clearRecords(): void {
    this.challenges.clear();
  }

  /** Reserve a challenge for an in-flight on-chain verification. */
  markPending(challengeId: string, pendingUntil: number): boolean {
    const entry = this.challenges.get(challengeId);
    if (!entry || entry.state === "settled") return false;
    entry.state = "pending";
    entry.pendingUntil = pendingUntil;
    return true;
  }

  releasePending(challengeId: string): void {
    const entry = this.challenges.get(challengeId);
    if (entry && entry.state === "pending") {
      entry.state = "open";
      entry.pendingUntil = undefined;
    }
  }
}
