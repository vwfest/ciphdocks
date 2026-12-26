/**
 * Public sealed-bid commitment verifier & metadata endpoint for POST /api/commit.
 *
 * SECURITY: Plaintext bidAmount and secret salt MUST NEVER be sent to the server.
 * Commitments and nullifiers are computed entirely in the user's browser
 * (packages/web/src/zk/commitment.ts). This endpoint explicitly rejects any payload
 * containing bidAmount or salt, and enforces that ZK auctions remain strictly on
 * testnet (84532 Base Sepolia, 2001 Stellar Testnet, 900 Solana Devnet) until
 * packages/circuits/setup.sh dev keys are replaced with a multi-party ceremony.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BN254_FR_MODULUS,
  publicSignalsFor,
} from "../packages/prover/src/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STELLAR_DEPLOYMENT = path.resolve(ROOT, "deployments/stellar-testnet.json");
const BASE_DEPLOYMENT = path.resolve(ROOT, "packages/web/src/deployments/base-sepolia.json");
const SOLANA_DEPLOYMENT = path.resolve(ROOT, "deployments/solana-devnet.json");

export const SOLANA_CHAIN_ID = 900n;
export const SOLANA_DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const TESTNET_ZK_CHAIN_IDS = new Set([84532n, 2001n, 900n]);
export const KNOWN_MAINNET_CHAIN_IDS = new Set([1n, 8453n, 101n, 2000n, 10n, 42161n, 137n]);

const SOLANA_PROGRAM_DOMAIN = "ciphdocks-solana-program-v1";
const SOLANA_BIDDER_DOMAIN = "ciphdocks-solana-bidder-v1";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Strict Base58 decode. Returns bytes or null on invalid characters. */
export function base58Decode(str) {
  if (typeof str !== "string" || str.length === 0 || str.length > 44) return null;
  let n = 0n;
  for (const c of str) {
    const idx = B58.indexOf(c);
    if (idx < 0) return null;
    n = n * 58n + BigInt(idx);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  let bytes = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0;
  for (const c of str) {
    if (c === "1") zeros++;
    else break;
  }
  return Buffer.concat([Buffer.alloc(zeros), bytes]);
}

/** Strict Solana public key: Base58 that decodes to exactly 32 bytes. */
export function decodeSolanaPubkey(str) {
  if (typeof str !== "string" || str.length < 32 || str.length > 44) return null;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(str)) return null;
  const b = base58Decode(str);
  if (!b || b.length !== 32) return null;
  return b;
}

/** SHA-256(domain || key)[..31] as a field element; matches packages/contracts-solana bindings. */
export function solanaBinding(domain, keyBytes) {
  const digest = createHash("sha256").update(domain).update(keyBytes).digest();
  return BigInt("0x" + digest.subarray(0, 31).toString("hex"));
}

export function readSolanaDeployment() {
  try {
    return JSON.parse(fs.readFileSync(SOLANA_DEPLOYMENT, "utf8"));
  } catch {
    return null;
  }
}

export const COMMIT_MAX_BODY_BYTES = 4 * 1024;
const U64_MAX = (1n << 64n) - 1n;
const FORBIDDEN_SECRET_KEYS = new Set(["bidAmount", "bid_amount", "salt", "secretSalt", "secret"]);
const ALLOWED_PUBLIC_KEYS = new Set(["chainId", "auctionId", "bidder", "maxBudget", "commitment", "nullifier"]);
const REQUIRED_PUBLIC_KEYS = ["chainId", "auctionId", "bidder", "maxBudget", "commitment", "nullifier"];

export const NULLIFIER_DOMAIN = BigInt(
  "0x" + createHash("sha256").update("CiphDocks/nullifier/v1").digest("hex"),
) % BN254_FR_MODULUS;

export class CommitError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Canonical unsigned decimal string (no sign, no leading zeros, no exponent) or safe integer. */
function parseUint(value, label, max) {
  let text;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new CommitError("invalid_" + label);
    text = String(value);
  } else if (typeof value === "string") {
    if (value.length === 0 || value.length > 78 || !/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new CommitError("invalid_" + label);
    }
    text = value;
  } else {
    throw new CommitError("invalid_" + label);
  }
  const n = BigInt(text);
  if (n > max) throw new CommitError("invalid_" + label);
  return n;
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(str) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const c of str) {
    const idx = B32.indexOf(c);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function crc16Xmodem(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** Decode and checksum-verify a Stellar strkey (G account or C contract). Returns 32-byte key. */
export function decodeStellarStrkey(str, kind) {
  if (typeof str !== "string" || str.length !== 56) return null;
  if (kind === "account" && str[0] !== "G") return null;
  if (kind === "contract" && str[0] !== "C") return null;
  if (kind !== "account" && kind !== "contract" && str[0] !== "G" && str[0] !== "C") return null;
  const raw = base32Decode(str);
  if (!raw || raw.length !== 35) return null;
  const payload = raw.subarray(0, 33);
  const expectedVersion = str[0] === "G" ? 6 << 3 : 2 << 3;
  if (payload[0] !== expectedVersion) return null;
  const crc = crc16Xmodem(payload);
  if (raw[33] !== (crc & 0xff) || raw[34] !== (crc >> 8)) return null;
  return { kind: str[0] === "G" ? "account" : "contract", key: payload.subarray(1) };
}

function be32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** SHA-256(XDR(ScVal::Address(addr)))[..31], left-padded to 32 bytes: the Soroban binding. */
export function stellarAddressBinding(strkey) {
  const decoded = decodeStellarStrkey(strkey, "any");
  if (!decoded) throw new CommitError("invalid_bidder");
  const xdr = decoded.kind === "account"
    ? Buffer.concat([be32(18), be32(0), be32(0), decoded.key])
    : Buffer.concat([be32(18), be32(1), decoded.key]);
  const digest = createHash("sha256").update(xdr).digest();
  return BigInt("0x" + digest.subarray(0, 31).toString("hex"));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Resolve the testnet-only ZK chain registry entry and its contract binding from deployment records. */
export function resolveChain(chainId) {
  if (KNOWN_MAINNET_CHAIN_IDS.has(chainId)) {
    throw new CommitError("mainnet_zk_disabled", 403);
  }
  if (!TESTNET_ZK_CHAIN_IDS.has(chainId)) {
    throw new CommitError("unsupported_chain", 400);
  }
  if (chainId === 2001n) {
    const dep = readJson(STELLAR_DEPLOYMENT);
    const auction = dep.contracts["ciphdocks-auction"];
    const recorded = dep.smokeReads && dep.smokeReads["auction.contract_binding"];
    const computed = stellarAddressBinding(auction.contractId);
    if (recorded && BigInt("0x" + recorded) !== computed) {
      throw new CommitError("deployment_binding_mismatch", 500);
    }
    return {
      chainId,
      network: "stellar:testnet",
      family: "stellar",
      contract: auction.contractId,
      contractId: computed,
      contractDeployed: true,
      usdcSac: dep.usdcSac ?? null,
      usdcDecimals: 7,
    };
  }
  if (chainId === SOLANA_CHAIN_ID) {
    const dep = readSolanaDeployment();
    const programId = dep && typeof dep.programId === "string" ? decodeSolanaPubkey(dep.programId) : null;
    const deployed = Boolean(programId) && dep.status === "deployed";
    return {
      chainId,
      network: "solana:devnet",
      family: "solana",
      contract: deployed ? dep.programId : null,
      contractId: deployed ? solanaBinding(SOLANA_PROGRAM_DOMAIN, programId) : 0n,
      contractDeployed: deployed,
      usdcSac: null,
      usdcMint: SOLANA_DEVNET_USDC_MINT,
      usdcDecimals: 6,
    };
  }
  // Base Sepolia (84532n)
  let dep = null;
  try {
    dep = readJson(BASE_DEPLOYMENT);
  } catch {
    dep = null;
  }
  const escrow = dep && dep.deployed && typeof dep.auctionEscrow === "string" && /^0x[0-9a-fA-F]{40}$/.test(dep.auctionEscrow)
    ? dep.auctionEscrow
    : null;
  return {
    chainId,
    network: "eip155:84532",
    family: "evm",
    contract: escrow,
    contractId: escrow ? BigInt(escrow) : 0n,
    contractDeployed: Boolean(escrow),
    usdcSac: null,
    usdcDecimals: 6,
  };
}

/**
 * Validate a public-only commitment verification request.
 * Explicitly rejects any request carrying plaintext bidAmount or salt.
 */
export function validateCommitRequest(body) {
  if (!isPlainObject(body)) throw new CommitError("invalid_body");
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw new CommitError("plaintext_bid_not_allowed", 400);
    }
    if (!ALLOWED_PUBLIC_KEYS.has(key)) throw new CommitError("unknown_field");
  }
  for (const key of REQUIRED_PUBLIC_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) throw new CommitError("missing_" + key);
  }

  const chainId = parseUint(body.chainId, "chain_id", U64_MAX);
  const chain = resolveChain(chainId);
  const auctionId = parseUint(body.auctionId, "auction_id", U64_MAX);
  if (auctionId === 0n) throw new CommitError("invalid_auction_id");
  const maxBudget = parseUint(body.maxBudget, "max_budget", U64_MAX);
  if (maxBudget === 0n) throw new CommitError("invalid_max_budget");

  const commitment = parseUint(body.commitment, "commitment", BN254_FR_MODULUS - 1n);
  if (commitment === 0n) throw new CommitError("invalid_commitment");
  const nullifier = parseUint(body.nullifier, "nullifier", BN254_FR_MODULUS - 1n);
  if (nullifier === 0n) throw new CommitError("invalid_nullifier");

  if (typeof body.bidder !== "string" || body.bidder.length > 64) throw new CommitError("invalid_bidder");
  let bidderHash;
  if (chain.family === "evm") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(body.bidder)) throw new CommitError("invalid_bidder");
    if (/^0x0{40}$/i.test(body.bidder)) throw new CommitError("invalid_bidder");
    bidderHash = BigInt(body.bidder);
  } else if (chain.family === "solana") {
    const key = decodeSolanaPubkey(body.bidder);
    if (!key || key.every((b) => b === 0)) throw new CommitError("invalid_bidder");
    bidderHash = solanaBinding(SOLANA_BIDDER_DOMAIN, key);
  } else {
    if (!decodeStellarStrkey(body.bidder, "any")) throw new CommitError("invalid_bidder");
    bidderHash = stellarAddressBinding(body.bidder);
  }

  return { chain, auctionId, maxBudget, commitment, nullifier, bidderHash };
}

/**
 * Verify a client-computed public commitment and return canonical public signals & metadata.
 * Never receives or processes plaintext bidAmount or salt.
 */
export async function buildCommitResponse(body) {
  const v = validateCommitRequest(body);
  const pub = {
    chainId: v.chain.chainId,
    contractId: v.chain.contractId,
    auctionId: v.auctionId,
    maxBudget: v.maxBudget,
    bidderHash: v.bidderHash,
  };
  const publicSignals = publicSignalsFor(v.commitment, pub);
  const verified =
    v.commitment > 0n &&
    v.commitment < BN254_FR_MODULUS &&
    publicSignals[0] === v.commitment.toString() &&
    publicSignals[1] === pub.chainId.toString();

  return {
    commitment: v.commitment.toString(),
    commitmentHex: "0x" + v.commitment.toString(16).padStart(64, "0"),
    nullifier: v.nullifier.toString(),
    publicSignals,
    publicSignalOrder: ["commitment", "chain_id", "contract_id", "auction_id", "max_budget", "bidder_hash"],
    chainId: Number(v.chain.chainId),
    network: v.chain.network,
    auctionContract: v.chain.contract,
    contractDeployed: v.chain.contractDeployed,
    usdcSac: v.chain.usdcSac,
    ...(v.chain.family === "solana" ? { usdcMint: v.chain.usdcMint } : {}),
    verified,
    proofGenerated: false,
    testnetOnly: true,
    serverReceivedSecrets: false,
  };
}
