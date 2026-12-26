import { createHash, createPublicKey, verify as cryptoVerify, sign as cryptoSign } from "node:crypto";
import { ethers } from "ethers";
import { getNetworkConfig, SOLANA_DEVNET_PROGRAM_ID } from "./networks.ts";
import type {
  EvmEip3009Authorization,
  EvmPaymentPayload,
  PaymentRequirements,
  SettleResult,
  SolanaAuthorization,
  SolanaPaymentPayload,
  StellarAuthorization,
  StellarPaymentPayload,
  VerifyResult,
  X402PaymentPayload,
} from "./types.ts";

const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
// Canonical unsigned integer: no sign, no leading zeros, no exponent, no decimal point.
const CANON_UINT_RE = /^(0|[1-9][0-9]{0,19})$/;
const HEX_RE = /^[0-9a-fA-F]*$/;
const U64_MAX = (1n << 64n) - 1n;
const ED25519_SPKI_PREFIX = "302a300506032b6570032100";
/** Largest authorization validity window accepted (seconds). Bounds replay-registry retention. */
export const MAX_AUTH_WINDOW_SECONDS = 3600;
/** Tolerance for clocks that run slightly ahead (seconds). */
export const MAX_FUTURE_SKEW_SECONDS = 30;

const SECP256K1_HALF_N = ethers.Signature.from({
  r: "0x" + "00".repeat(32),
  s: "0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0",
  v: 27,
}).s;

export interface NonceStore {
  has(key: string): boolean;
  add(key: string, expiresAt?: number): void;
}

export class MemoryNonceStore implements NonceStore {
  private readonly seen = new Set<string>();
  has(key: string): boolean {
    return this.seen.has(key);
  }
  add(key: string): void {
    this.seen.add(key);
  }
  size(): number {
    return this.seen.size;
  }
}

/**
 * Single-use nonce registry with TTL eviction and a hard capacity.
 * Expired entries are pruned; if the registry is still full of live entries,
 * new settlements are refused (fail closed) rather than evicting a live nonce,
 * because evicting a live nonce would re-open a replay window.
 */
export class BoundedTtlNonceStore implements NonceStore {
  private readonly seen = new Map<string, number>();
  readonly limit: number;
  readonly defaultTtlSeconds: number;
  private clock: () => number;

  constructor(limit = 10_000, defaultTtlSeconds = MAX_AUTH_WINDOW_SECONDS + 60, clock?: () => number) {
    this.limit = limit;
    this.defaultTtlSeconds = defaultTtlSeconds;
    this.clock = clock ?? (() => Math.floor(Date.now() / 1000));
  }

  private prune(now: number): void {
    for (const [k, exp] of this.seen) {
      if (exp <= now) this.seen.delete(k);
    }
  }

  has(key: string): boolean {
    const exp = this.seen.get(key);
    if (exp == null) return false;
    if (exp <= this.clock()) {
      this.seen.delete(key);
      return false;
    }
    return true;
  }

  add(key: string, expiresAt?: number): void {
    const now = this.clock();
    this.prune(now);
    if (!this.seen.has(key) && this.seen.size >= this.limit) {
      const err = new Error("nonce_store_full") as Error & { code?: string };
      err.code = "nonce_store_full";
      throw err;
    }
    const exp = typeof expiresAt === "number" && Number.isFinite(expiresAt)
      ? Math.max(expiresAt, now + 1)
      : now + this.defaultTtlSeconds;
    this.seen.set(key, exp);
  }

  size(): number {
    this.prune(this.clock());
    return this.seen.size;
  }
}

export function eip3009Domain(network: "eip155:8453" | "eip155:84532") {
  const cfg = getNetworkConfig(network);
  if (!cfg || cfg.kind !== "evm" || cfg.chainId == null) {
    throw new Error("Unsupported EVM network: " + network);
  }
  return {
    name: cfg.usdcName,
    version: cfg.usdcVersion,
    chainId: cfg.chainId,
    verifyingContract: cfg.usdcAsset,
  };
}

export async function signBaseEip3009Payment(
  wallet: ethers.Wallet | ethers.HDNodeWallet,
  network: "eip155:8453" | "eip155:84532",
  auth: EvmEip3009Authorization
): Promise<EvmPaymentPayload> {
  const cfg = getNetworkConfig(network)!;
  const domain = eip3009Domain(network);
  const signature = await wallet.signTypedData(domain, EIP3009_TYPES, auth);
  return {
    x402Version: 2,
    scheme: "exact",
    network,
    asset: cfg.usdcAsset,
    payload: { authorization: auth, signature },
  };
}

export function canonicalStellarAuthBytes(
  network: "stellar:pubnet" | "stellar:testnet",
  asset: string,
  auth: StellarAuthorization
): Buffer {
  // Length-delimited domain-separated message prevents field concatenation ambiguity.
  const msg = JSON.stringify([
    "ciphdocks-x402-stellar-v2",
    network,
    asset,
    auth.from,
    auth.to,
    auth.value,
    auth.validAfter,
    auth.validBefore,
    auth.nonce.toLowerCase(),
  ]);
  return Buffer.from(msg, "utf8");
}

export function signStellarPayment(
  privateKey: ReturnType<typeof import("node:crypto").createPrivateKey>,
  network: "stellar:pubnet" | "stellar:testnet",
  auth: StellarAuthorization
): StellarPaymentPayload {
  const cfg = getNetworkConfig(network)!;
  const data = canonicalStellarAuthBytes(network, cfg.usdcAsset, auth);
  const sig = cryptoSign(null, data, privateKey);
  return {
    x402Version: 2,
    scheme: "exact",
    network,
    asset: cfg.usdcAsset,
    payload: {
      authorization: auth,
      signatureHex: sig.toString("hex"),
    },
  };
}

export function canonicalSolanaAuthBytes(asset: string, auth: SolanaAuthorization): Buffer {
  const msg = JSON.stringify([
    "ciphdocks-x402-solana-v1",
    "solana:devnet",
    900,
    SOLANA_DEVNET_PROGRAM_ID,
    asset,
    auth.from,
    auth.to,
    auth.value,
    auth.validAfter,
    auth.validBefore,
    auth.nonce.toLowerCase(),
    auth.publicKeyDerHex.toLowerCase(),
  ]);
  return Buffer.from(msg, "utf8");
}

export function signSolanaPayment(
  privateKey: ReturnType<typeof import("node:crypto").createPrivateKey>,
  auth: SolanaAuthorization
): SolanaPaymentPayload {
  const cfg = getNetworkConfig("solana:devnet")!;
  const sig = cryptoSign(null, canonicalSolanaAuthBytes(cfg.usdcAsset, auth), privateKey);
  return {
    x402Version: 2,
    scheme: "exact",
    network: "solana:devnet",
    asset: cfg.usdcAsset,
    payload: { authorization: auth, signatureHex: sig.toString("hex") },
  };
}

/** Parse a canonical positive micro-USDC amount that fits in u64. */
export function parseMicroUsdc(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !CANON_UINT_RE.test(raw)) return null;
  const v = BigInt(raw);
  if (v <= 0n || v > U64_MAX) return null;
  return v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isSafeTime(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function ed25519KeyFromDerHex(derHex: unknown) {
  if (typeof derHex !== "string" || derHex.length !== 88 || !HEX_RE.test(derHex)) return null;
  if (!derHex.toLowerCase().startsWith(ED25519_SPKI_PREFIX)) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(derHex, "hex"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") return null;
    return key;
  } catch {
    return null;
  }
}

function verifyEd25519(key: ReturnType<typeof createPublicKey>, data: Buffer, sigHex: unknown): boolean {
  if (typeof sigHex !== "string" || sigHex.length !== 128 || !HEX_RE.test(sigHex)) return false;
  try {
    return cryptoVerify(null, data, key, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
}

export interface VerifyOptions {
  nowSeconds?: number;
  nonceStore?: NonceStore;
  /** When set, the payment must carry this challengeId and match the challenge exactly. */
  challenge?: {
    challengeId: string;
    network: string;
    asset: string;
    recipient: string;
    amountMicroUsdc: string;
    nonce: string;
    expiresAt: number;
  };
}

export function verifyX402Payment(
  payment: X402PaymentPayload,
  requirements: PaymentRequirements,
  options?: VerifyOptions
): VerifyResult {
  const now = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!isPlainObject(payment) || !isPlainObject(requirements)) {
    return { valid: false, reason: "invalid_payment" };
  }
  if (payment.x402Version !== 2 || payment.scheme !== "exact" || requirements.scheme !== "exact") {
    return { valid: false, reason: "unsupported_scheme_or_version" };
  }
  if (typeof payment.network !== "string" || typeof payment.asset !== "string" || typeof requirements.asset !== "string") {
    return { valid: false, reason: "invalid_payment" };
  }
  const cfg = getNetworkConfig(payment.network);
  if (!cfg || payment.network !== requirements.network) {
    return { valid: false, reason: "network_mismatch" };
  }
  if (payment.asset.toLowerCase() !== cfg.usdcAsset.toLowerCase() ||
      requirements.asset.toLowerCase() !== cfg.usdcAsset.toLowerCase()) {
    return { valid: false, reason: "asset_mismatch" };
  }

  const requiredAmount = parseMicroUsdc(requirements.maxAmountRequired);
  if (requiredAmount == null) {
    return { valid: false, reason: "invalid_required_amount" };
  }

  const challenge = options?.challenge;
  if (challenge) {
    if (payment.challengeId !== challenge.challengeId) {
      return { valid: false, reason: "challenge_mismatch" };
    }
    if (challenge.network !== payment.network) return { valid: false, reason: "network_mismatch" };
    if (challenge.asset.toLowerCase() !== cfg.usdcAsset.toLowerCase()) return { valid: false, reason: "asset_mismatch" };
    if (challenge.amountMicroUsdc !== requirements.maxAmountRequired) {
      return { valid: false, reason: "challenge_amount_mismatch" };
    }
    if (now >= challenge.expiresAt) return { valid: false, reason: "challenge_expired" };
  } else if (payment.challengeId !== undefined) {
    // A payment bound to a challenge must be verified against that challenge.
    return { valid: false, reason: "challenge_required" };
  }

  const checkCommon = (
    auth: { to: unknown; value: unknown; validAfter: unknown; validBefore: unknown; nonce: unknown },
    recipientMatches: boolean
  ): { reason?: string; amount?: bigint } => {
    if (typeof auth.nonce !== "string" || !BYTES32_RE.test(auth.nonce)) return { reason: "invalid_nonce" };
    if (!recipientMatches) return { reason: "recipient_mismatch" };
    if (challenge) {
      const rcptEq = cfg.kind === "evm"
        ? String(auth.to).toLowerCase() === challenge.recipient.toLowerCase()
        : auth.to === challenge.recipient;
      if (!rcptEq) return { reason: "recipient_mismatch" };
      if ((auth.nonce as string).toLowerCase() !== challenge.nonce.toLowerCase()) {
        return { reason: "challenge_nonce_mismatch" };
      }
    }
    if (typeof auth.value !== "string" || !CANON_UINT_RE.test(auth.value)) return { reason: "invalid_amount" };
    const amount = BigInt(auth.value);
    if (amount <= 0n) return { reason: "invalid_amount" };
    if (amount > U64_MAX) return { reason: "amount_overflow" };
    if (amount < requiredAmount) return { reason: "insufficient_amount" };
    // scheme "exact": paying more than required is rejected (no silent overcharge).
    if (amount > requiredAmount) return { reason: "amount_not_exact" };
    if (!isSafeTime(auth.validAfter) || !isSafeTime(auth.validBefore)) return { reason: "invalid_time" };
    if (auth.validBefore <= auth.validAfter) return { reason: "invalid_time" };
    if (auth.validBefore - auth.validAfter > MAX_AUTH_WINDOW_SECONDS + MAX_FUTURE_SKEW_SECONDS + 60) {
      return { reason: "validity_window_too_long" };
    }
    if (auth.validAfter > now + MAX_FUTURE_SKEW_SECONDS) return { reason: "future_skew" };
    if (now < auth.validAfter) return { reason: "not_yet_valid" };
    if (now >= auth.validBefore) return { reason: "expired" };
    if (challenge && auth.validBefore > challenge.expiresAt + MAX_FUTURE_SKEW_SECONDS) {
      return { reason: "exceeds_challenge_expiry" };
    }
    return { amount };
  };

  if (cfg.kind === "evm") {
    const evmPayment = payment as EvmPaymentPayload;
    const auth = evmPayment.payload?.authorization;
    if (!isPlainObject(auth) || typeof evmPayment.payload?.signature !== "string") {
      return { valid: false, reason: "missing_payload" };
    }
    if (typeof auth.from !== "string" || typeof auth.to !== "string" || typeof requirements.payTo !== "string") {
      return { valid: false, reason: "invalid_address" };
    }
    if (!ethers.isAddress(auth.from) || !ethers.isAddress(auth.to) || !ethers.isAddress(requirements.payTo)) {
      return { valid: false, reason: "invalid_address" };
    }
    if (typeof auth.nonce !== "string" || !BYTES32_RE.test(auth.nonce)) return { valid: false, reason: "invalid_nonce" };

    // Authenticate first so any tampered field is reported as an invalid signature.
    let recovered: string;
    try {
      const sig = ethers.Signature.from(evmPayment.payload.signature);
      if (BigInt(sig.s) > BigInt(SECP256K1_HALF_N)) {
        return { valid: false, reason: "malleable_signature" };
      }
      if (sig.v !== 27 && sig.v !== 28) return { valid: false, reason: "invalid_signature" };
      const domain = eip3009Domain(payment.network as "eip155:8453" | "eip155:84532");
      recovered = ethers.verifyTypedData(domain, EIP3009_TYPES, auth, sig.serialized);
      if (recovered.toLowerCase() !== auth.from.toLowerCase()) {
        return { valid: false, reason: "invalid_signature" };
      }
    } catch {
      return { valid: false, reason: "invalid_signature" };
    }

    const c = checkCommon(auth, auth.to.toLowerCase() === requirements.payTo.toLowerCase());
    if (c.reason) return { valid: false, reason: c.reason };

    const nonceKey = `${payment.network}:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
    if (options?.nonceStore?.has(nonceKey)) {
      return { valid: false, reason: "nonce_replayed" };
    }
    return { valid: true, payer: recovered, amount: c.amount, network: payment.network, nonceKey, challengeId: challenge?.challengeId };
  }

  if (cfg.kind === "stellar" || cfg.kind === "solana") {
    const stPayment = payment as StellarPaymentPayload | SolanaPaymentPayload;
    const auth = stPayment.payload?.authorization;
    if (!isPlainObject(auth) || typeof stPayment.payload?.signatureHex !== "string") {
      return { valid: false, reason: "missing_payload" };
    }
    if (typeof auth.from !== "string" || typeof auth.to !== "string" || typeof requirements.payTo !== "string" ||
        auth.from.length === 0 || auth.from.length > 128 || auth.to.length > 128) {
      return { valid: false, reason: "invalid_address" };
    }
    if (typeof auth.nonce !== "string" || !BYTES32_RE.test(auth.nonce)) return { valid: false, reason: "invalid_nonce" };
    const pubKey = ed25519KeyFromDerHex(auth.publicKeyDerHex);
    if (!pubKey) return { valid: false, reason: "invalid_public_key" };
    const data = cfg.kind === "stellar"
      ? canonicalStellarAuthBytes(payment.network as "stellar:pubnet" | "stellar:testnet", payment.asset, auth as StellarAuthorization)
      : canonicalSolanaAuthBytes(payment.asset, auth as SolanaAuthorization);
    if (!verifyEd25519(pubKey, data, stPayment.payload.signatureHex)) {
      return { valid: false, reason: "invalid_signature" };
    }

    const c = checkCommon(auth, auth.to === requirements.payTo);
    if (c.reason) return { valid: false, reason: c.reason };

    // Key the replay registry by the signing key, not the free-form "from" label,
    // so relabelling "from" cannot mint a fresh nonce identity.
    const keyId = createHash("sha256").update(String(auth.publicKeyDerHex).toLowerCase()).digest("hex");
    const nonceKey = `${payment.network}:${keyId}:${auth.nonce.toLowerCase()}`;
    if (options?.nonceStore?.has(nonceKey)) {
      return { valid: false, reason: "nonce_replayed" };
    }
    return { valid: true, payer: auth.from, amount: c.amount, network: payment.network, nonceKey, challengeId: challenge?.challengeId };
  }

  return { valid: false, reason: "unsupported_network" };
}

export class X402Facilitator {
  readonly nonces: NonceStore;
  private readonly settlements = new Map<string, SettleResult>();
  private readonly settlementOrder: string[] = [];
  private readonly maxSettlements: number;

  constructor(nonceStore: NonceStore = new MemoryNonceStore(), maxSettlements = 10_000) {
    this.nonces = nonceStore;
    this.maxSettlements = maxSettlements;
  }

  verify(
    payment: X402PaymentPayload,
    requirements: PaymentRequirements,
    nowSeconds?: number,
    challenge?: VerifyOptions["challenge"]
  ): VerifyResult {
    return verifyX402Payment(payment, requirements, { nowSeconds, nonceStore: this.nonces, challenge });
  }

  settle(
    payment: X402PaymentPayload,
    requirements: PaymentRequirements,
    nowSeconds?: number,
    challenge?: VerifyOptions["challenge"]
  ): SettleResult {
    const v = this.verify(payment, requirements, nowSeconds, challenge);
    if (!v.valid || !v.nonceKey) {
      return { settled: false, reason: v.reason ?? "verification_failed" };
    }
    const auth = (payment as EvmPaymentPayload).payload.authorization;
    // Retain the nonce until the authorization can no longer be valid.
    this.nonces.add(v.nonceKey, auth.validBefore + MAX_FUTURE_SKEW_SECONDS + 1);
    const txRef = "0x" + createHash("sha256")
      .update(JSON.stringify(["ciphdocks-x402-settlement-v1", v.nonceKey, (v.amount ?? 0n).toString(), v.challengeId ?? ""]))
      .digest("hex");
    const res: SettleResult = {
      settled: true,
      txRef,
      payer: v.payer,
      amount: v.amount,
      network: v.network,
    };
    if (v.challengeId) res.challengeId = v.challengeId;
    this.settlements.set(txRef, res);
    this.settlementOrder.push(txRef);
    while (this.settlementOrder.length > this.maxSettlements) {
      const old = this.settlementOrder.shift();
      if (old) this.settlements.delete(old);
    }
    return res;
  }

  getSettlement(txRef: string): SettleResult | undefined {
    return this.settlements.get(txRef);
  }
}

export function encodePaymentHeader(payload: X402PaymentPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodePaymentHeader(header: string): X402PaymentPayload | null {
  try {
    if (typeof header !== "string" || header.length > 16_384) return null;
    const parsed = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    return isPlainObject(parsed) ? (parsed as unknown as X402PaymentPayload) : null;
  } catch {
    return null;
  }
}
