/**
 * Client-side sealed-bid commitment & nullifier builder.
 *
 * Computes BN254 Poseidon commitments and nullifiers 100% inside the browser so
 * plaintext bid amounts and secret salts NEVER leave the user's device.
 *
 * ZK auctions are strictly restricted to testnet chain IDs (84532 Base Sepolia,
 * 2001 Stellar Testnet, 900 Solana Devnet) until packages/circuits/setup.sh dev
 * keys are replaced with a multi-party trusted setup ceremony.
 */
import { BN254_FR_MODULUS, poseidonHash } from "./poseidon.ts";

export const TESTNET_ZK_CHAIN_IDS = new Set([84532, 2001, 900]);
export const KNOWN_MAINNET_CHAIN_IDS = new Set([1, 8453, 101, 2000, 10, 42161, 137]);

export const SOLANA_DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const SOLANA_PROGRAM_DOMAIN = "ciphdocks-solana-program-v1";
const SOLANA_BIDDER_DOMAIN = "ciphdocks-solana-bidder-v1";
const NULLIFIER_DOMAIN_TEXT = "CiphDocks/nullifier/v1";

const U64_MAX = (1n << 64n) - 1n;
const SALT_MAX = (1n << 248n) - 1n;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export interface DeploymentRecords {
  stellarTestnet?: {
    usdcSac?: string;
    contracts?: Record<string, { contractId?: string }>;
    smokeReads?: Record<string, string>;
  };
  baseSepolia?: {
    deployed?: boolean;
    auctionEscrow?: string | null;
  };
  solanaDevnet?: {
    status?: string;
    programId?: string | null;
    usdcMint?: string;
  };
}

export interface BrowserCommitInput {
  chainId: number | string;
  auctionId: number | string;
  bidder: string;
  bidAmount: number | string;
  maxBudget: number | string;
  salt: string;
  deployments?: DeploymentRecords | null;
}

export interface BrowserCommitResult {
  commitment: string;
  commitmentHex: string;
  nullifier: string;
  publicSignals: string[];
  publicSignalOrder: string[];
  chainId: number;
  network: string;
  auctionContract: string | null;
  contractDeployed: boolean;
  usdcSac: string | null;
  usdcMint?: string | null;
  verified: boolean;
  proofGenerated: false;
  computedLocally: true;
  testnetOnly: true;
}

export class BrowserCommitError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(data).buffer;
  const hash = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return new Uint8Array(hash);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function be32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = (n >>> 24) & 0xff;
  b[1] = (n >>> 16) & 0xff;
  b[2] = (n >>> 8) & 0xff;
  b[3] = n & 0xff;
  return b;
}

function parseUint(value: unknown, label: string, max: bigint): bigint {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new BrowserCommitError("invalid_" + label);
    text = String(value);
  } else if (typeof value === "string") {
    if (value.length === 0 || value.length > 78 || !/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new BrowserCommitError("invalid_" + label);
    }
    text = value;
  } else {
    throw new BrowserCommitError("invalid_" + label);
  }
  const n = BigInt(text);
  if (n > max) throw new BrowserCommitError("invalid_" + label);
  return n;
}

export function base58Decode(str: string): Uint8Array | null {
  if (typeof str !== "string" || str.length === 0 || str.length > 44) return null;
  let n = 0n;
  for (const c of str) {
    const idx = B58.indexOf(c);
    if (idx < 0) return null;
    n = n * 58n + BigInt(idx);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const bytes = n === 0n ? new Uint8Array(0) : new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  let zeros = 0;
  for (const c of str) {
    if (c === "1") zeros++;
    else break;
  }
  if (zeros === 0) return bytes;
  return concatBytes(new Uint8Array(zeros), bytes);
}

export function decodeSolanaPubkey(str: string): Uint8Array | null {
  if (typeof str !== "string" || str.length < 32 || str.length > 44) return null;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(str)) return null;
  const b = base58Decode(str);
  if (!b || b.length !== 32) return null;
  return b;
}

function base32Decode(str: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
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
  return new Uint8Array(out);
}

function crc16Xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function decodeStellarStrkey(
  str: string,
  kind: "account" | "contract" | "any" = "any",
): { kind: "account" | "contract"; key: Uint8Array } | null {
  if (typeof str !== "string" || str.length !== 56) return null;
  if (kind === "account" && str[0] !== "G") return null;
  if (kind === "contract" && str[0] !== "C") return null;
  if (kind === "any" && str[0] !== "G" && str[0] !== "C") return null;
  const raw = base32Decode(str);
  if (!raw || raw.length !== 35) return null;
  const payload = raw.subarray(0, 33);
  const expectedVersion = str[0] === "G" ? 6 << 3 : 2 << 3;
  if (payload[0] !== expectedVersion) return null;
  const crc = crc16Xmodem(payload);
  if (raw[33] !== (crc & 0xff) || raw[34] !== (crc >> 8)) return null;
  return { kind: str[0] === "G" ? "account" : "contract", key: payload.subarray(1) };
}

export async function stellarAddressBinding(strkey: string): Promise<bigint> {
  const decoded = decodeStellarStrkey(strkey, "any");
  if (!decoded) throw new BrowserCommitError("invalid_bidder");
  const xdr =
    decoded.kind === "account"
      ? concatBytes(be32(18), be32(0), be32(0), decoded.key)
      : concatBytes(be32(18), be32(1), decoded.key);
  const digest = await sha256(xdr);
  return BigInt("0x" + bytesToHex(digest.subarray(0, 31)));
}

export async function solanaBinding(domain: string, keyBytes: Uint8Array): Promise<bigint> {
  const enc = new TextEncoder();
  const digest = await sha256(concatBytes(enc.encode(domain), keyBytes));
  return BigInt("0x" + bytesToHex(digest.subarray(0, 31)));
}

let cachedNullifierDomain: bigint | null = null;
async function getNullifierDomain(): Promise<bigint> {
  if (cachedNullifierDomain !== null) return cachedNullifierDomain;
  const digest = await sha256(new TextEncoder().encode(NULLIFIER_DOMAIN_TEXT));
  cachedNullifierDomain = BigInt("0x" + bytesToHex(digest)) % BN254_FR_MODULUS;
  return cachedNullifierDomain;
}

export async function buildBrowserCommitment(input: BrowserCommitInput): Promise<BrowserCommitResult> {
  const chainIdBig = parseUint(input.chainId, "chain_id", U64_MAX);
  const chainId = Number(chainIdBig);
  if (KNOWN_MAINNET_CHAIN_IDS.has(chainId)) {
    throw new BrowserCommitError("mainnet_zk_disabled");
  }
  if (!TESTNET_ZK_CHAIN_IDS.has(chainId)) {
    throw new BrowserCommitError("unsupported_chain");
  }

  const auctionId = parseUint(input.auctionId, "auction_id", U64_MAX);
  if (auctionId === 0n) throw new BrowserCommitError("invalid_auction_id");
  const bidAmount = parseUint(input.bidAmount, "bid_amount", U64_MAX);
  const maxBudget = parseUint(input.maxBudget, "max_budget", U64_MAX);
  const salt = parseUint(input.salt, "salt", SALT_MAX);

  if (bidAmount === 0n) throw new BrowserCommitError("bid_amount_not_positive");
  if (maxBudget === 0n) throw new BrowserCommitError("invalid_max_budget");
  if (bidAmount > maxBudget) throw new BrowserCommitError("bid_exceeds_max_budget");
  if (salt === 0n) throw new BrowserCommitError("weak_salt");

  if (typeof input.bidder !== "string" || input.bidder.length > 64) {
    throw new BrowserCommitError("invalid_bidder");
  }

  const dep = input.deployments ?? null;
  let network: string;
  let auctionContract: string | null = null;
  let contractId = 0n;
  let contractDeployed = false;
  let usdcSac: string | null = null;
  let usdcMint: string | undefined;
  let bidderHash: bigint;

  if (chainId === 84532) {
    network = "eip155:84532";
    const escrow =
      dep?.baseSepolia?.deployed &&
      typeof dep.baseSepolia.auctionEscrow === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(dep.baseSepolia.auctionEscrow)
        ? dep.baseSepolia.auctionEscrow
        : null;
    auctionContract = escrow;
    contractId = escrow ? BigInt(escrow) : 0n;
    contractDeployed = Boolean(escrow);
    if (!/^0x[0-9a-fA-F]{40}$/.test(input.bidder) || /^0x0{40}$/i.test(input.bidder)) {
      throw new BrowserCommitError("invalid_bidder");
    }
    bidderHash = BigInt(input.bidder);
  } else if (chainId === 2001) {
    network = "stellar:testnet";
    const contractStr = dep?.stellarTestnet?.contracts?.["ciphdocks-auction"]?.contractId ?? null;
    if (contractStr && decodeStellarStrkey(contractStr, "contract")) {
      auctionContract = contractStr;
      contractId = await stellarAddressBinding(contractStr);
      contractDeployed = true;
    }
    usdcSac = dep?.stellarTestnet?.usdcSac ?? null;
    if (!decodeStellarStrkey(input.bidder, "any")) {
      throw new BrowserCommitError("invalid_bidder");
    }
    bidderHash = await stellarAddressBinding(input.bidder);
  } else {
    network = "solana:devnet";
    const progStr = dep?.solanaDevnet?.programId ?? null;
    const progBytes = progStr ? decodeSolanaPubkey(progStr) : null;
    const deployed = Boolean(progBytes) && dep?.solanaDevnet?.status === "deployed";
    auctionContract = deployed ? progStr : null;
    contractId = deployed && progBytes ? await solanaBinding(SOLANA_PROGRAM_DOMAIN, progBytes) : 0n;
    contractDeployed = deployed;
    usdcMint = dep?.solanaDevnet?.usdcMint ?? SOLANA_DEVNET_USDC_MINT;
    const bidderBytes = decodeSolanaPubkey(input.bidder);
    if (!bidderBytes || bidderBytes.every((b) => b === 0)) {
      throw new BrowserCommitError("invalid_bidder");
    }
    bidderHash = await solanaBinding(SOLANA_BIDDER_DOMAIN, bidderBytes);
  }

  const commitment = poseidonHash([
    chainIdBig,
    contractId,
    auctionId,
    bidderHash,
    bidAmount,
    salt,
  ]);
  const nullifierDomain = await getNullifierDomain();
  const nullifier = poseidonHash([
    nullifierDomain,
    chainIdBig,
    contractId,
    auctionId,
    bidderHash,
    salt,
  ]);

  const publicSignals = [
    commitment.toString(),
    chainIdBig.toString(),
    contractId.toString(),
    auctionId.toString(),
    maxBudget.toString(),
    bidderHash.toString(),
  ];

  const verified =
    commitment > 0n &&
    commitment < BN254_FR_MODULUS &&
    publicSignals[0] === commitment.toString() &&
    publicSignals[1] === chainIdBig.toString();

  return {
    commitment: commitment.toString(),
    commitmentHex: "0x" + commitment.toString(16).padStart(64, "0"),
    nullifier: nullifier.toString(),
    publicSignals,
    publicSignalOrder: ["commitment", "chain_id", "contract_id", "auction_id", "max_budget", "bidder_hash"],
    chainId,
    network,
    auctionContract,
    contractDeployed,
    usdcSac,
    ...(chainId === 900 ? { usdcMint } : {}),
    verified,
    proofGenerated: false,
    computedLocally: true,
    testnetOnly: true,
  };
}
