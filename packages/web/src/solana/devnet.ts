/**
 * Pure-TypeScript Solana Devnet client for the CiphDocks sealed-bid launchpad program.
 *
 * Byte-for-byte compatible with packages/contracts-solana/src/{codec,pda,poseidon,processor,sbf}.rs:
 * - Deterministic Ed25519 PDA derivation (matching curve25519-dalek + solana_program)
 * - Exact fixed little-endian account decoders and instruction encoders
 * - Browser-local BN254 Poseidon sealed-bid commitment generation (plaintext bids & salts NEVER leave the browser)
 * - Strict integer-only BigInt decimal math (zero float precision loss)
 * - Explicit SPL Token-2022 rejection (only classic SPL Token Tokenkeg... is accepted)
 * - Canonical Solana legacy transaction compiler & direct Devnet JSON-RPC submission
 */

import { BN254_FR_MODULUS, poseidonHash } from "../zk/poseidon.ts";
import { clearDevnetRpcCache, resilientDevnetRpc } from "./devnet-rpc.ts";

export { clearDevnetRpcCache, DevnetRpcError } from "./devnet-rpc.ts";

export const SOLANA_DEVNET_RPC = "https://api.devnet.solana.com";
export const SOLANA_DEVNET_CHAIN_ID = 900n;
export const SOLANA_DEVNET_PROGRAM_ID = "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm";
export const SOLANA_DEVNET_DEPLOYER = "9GCMaBsQDQSMoYwDAnVH3ccAspuEkT8DPHfVS7iUGb33";
export const SOLANA_DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const SOLANA_DEVNET_USDC_DECIMALS = 6;

export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SPL_TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const SYSVAR_CLOCK_PUBKEY = "SysvarC1ock11111111111111111111111111111111";
export const SYSVAR_RENT_PUBKEY = "SysvarRent111111111111111111111111111111111";
/** Verified official Raydium CPMM Devnet executable BPF program ID. */
export const RAYDIUM_CPMM_DEVNET_PROGRAM_ID = "CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW";
/** Verified official Raydium CPMM Devnet default AMM config account (index 0). */
export const RAYDIUM_CPMM_DEVNET_AMM_CONFIG = "9zSzfkYy6awexsHvmggeH36pfVUdDGyCcwmjT3AQPBj6";
/** Verified official Raydium CPMM Devnet create_pool_fee receiver wSOL token account. */
export const RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE = "G11FKBRaAkHAKuLCgLM6K6NUc9rTjPAznRCjZifrTQe2";
/** Default Devnet SOL funding transferred from caller -> keyless lp_authority PDA (1 SOL creation fee + ~0.0156 SOL rent + buffer). */
export const RAYDIUM_CPMM_DEVNET_DEFAULT_FUND_LAMPORTS = 1_050_000_000n;
/** Anchor discriminator for Raydium cp-swap initialize: sha256("global:initialize")[0..8]. */
export const RAYDIUM_CPMM_INIT_DISCRIMINATOR = new Uint8Array([175, 175, 109, 31, 13, 152, 155, 237]);
export const DEFAULT_CLIFF_SUBMISSION_BUFFER_SECS = 120n;

export const MAX_BIDDERS = 64;
export const CANCEL_GRACE_SECS = 86_400n;
export const U64_MAX = (1n << 64n) - 1n;
export const I64_MAX = (1n << 63n) - 1n;
export const ZERO_PUBKEY_BASE58 = "11111111111111111111111111111111";

export const CONFIG_LEN = 83;
export const AUCTION_LEN = 2235;
export const AUCTION_LEN_V2 = 2243;
export const AUCTION_LEN_V3 = 2245;
export const LP_RESERVE_LEN = 137;
export const BID_LEN = 108;
export const CREDIT_LEN = 82;
export const TREASURY_LEN = 171;
export const FAIR_LAUNCH_MIN_AUCTION_BPS = 2_000n;
export const MIN_TREASURY_CLIFF_SECS = 365n * 24n * 60n * 60n; // 31,536,000s (hard 1-year cliff)
export const ONE_YEAR_CLIFF_SECS = 365n * 24n * 60n * 60n;
/** Fixed-point scale for Auction.clearingPrice (USDC base units per launch-token base unit * PRICE_SCALE). */
export const PRICE_SCALE = 1_000_000_000n;
export const ERROR_FREEZE_AUTHORITY_NOT_REVOKED = 53;
export const ERROR_FULL_SUPPLY_NOT_LOCKED = 54;
export const ERROR_INVALID_RAYDIUM_PROGRAM = 55;
export const ERROR_LP_ALREADY_SEEDED = 56;
export const ERROR_INVALID_LP_RECIPIENT = 57;
export const ERROR_INVALID_LP_CONFIG = 58;

export const TAG_CONFIG = 1;
export const TAG_AUCTION = 2;
export const TAG_BID = 3;
export const TAG_CREDIT = 4;
export const TAG_TREASURY = 6;
export const TAG_LP_RESERVE = 7;

const PROGRAM_BINDING_DOMAIN = new TextEncoder().encode("ciphdocks-solana-program-v1");
const BIDDER_BINDING_DOMAIN = new TextEncoder().encode("ciphdocks-solana-bidder-v1");
const PDA_MARKER = new TextEncoder().encode("ProgramDerivedAddress");

const SEED_CONFIG = new TextEncoder().encode("config");
const SEED_AUCTION = new TextEncoder().encode("auction");
const SEED_VAULT = new TextEncoder().encode("vault");
const SEED_LAUNCH_VAULT = new TextEncoder().encode("launch_vault");
const SEED_BID = new TextEncoder().encode("bid");
const SEED_CREDIT = new TextEncoder().encode("credit");

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map<string, bigint>(
  Array.from(B58_ALPHABET).map((ch, idx) => [ch, BigInt(idx)]),
);

// ---------------- Base58 & Byte Helpers ----------------

export function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out || "1";
}

export function decodeBase58(input: string): Uint8Array {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Invalid Base58 string: empty.");
  }
  let n = 0n;
  for (const ch of input) {
    const val = B58_MAP.get(ch);
    if (val === undefined) {
      throw new Error("Invalid Base58 character in Solana address.");
    }
    n = n * 58n + val;
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of input) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

export function decodePubkey(address: string): Uint8Array {
  const bytes = decodeBase58(address.trim());
  if (bytes.length !== 32) {
    throw new Error("Invalid Solana public key: expected 32 bytes.");
  }
  return bytes;
}

export function isValidSolanaAddress(address: string): boolean {
  try {
    decodePubkey(address);
    return true;
  } catch {
    return false;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string, expectedLen?: number): Uint8Array {
  const clean = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string.");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  if (expectedLen !== undefined && out.length !== expectedLen) {
    throw new Error(`Expected ${expectedLen} bytes, got ${out.length}.`);
  }
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function fromBase64(b64: string): Uint8Array {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u32le(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
}

function u16le(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error("u16 out of range");
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, n, true);
  return out;
}

function u64le(v: bigint): Uint8Array {
  if (v < 0n || v > U64_MAX) throw new Error("u64 out of range.");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}

function i64le(v: bigint): Uint8Array {
  const min = -(1n << 63n);
  const max = (1n << 63n) - 1n;
  if (v < min || v > max) throw new Error("i64 out of range.");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, v, true);
  return b;
}

function u64be(v: bigint): Uint8Array {
  if (v < 0n || v > U64_MAX) throw new Error("u64 out of range.");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, false);
  return b;
}

function bigintToBe32(v: bigint): Uint8Array {
  if (v < 0n) throw new Error("Negative field element.");
  const hex = v.toString(16).padStart(64, "0");
  if (hex.length > 64) throw new Error("Field element exceeds 32 bytes.");
  return hexToBytes(hex, 32);
}

function be32ToBigint(bytes: Uint8Array): bigint {
  if (bytes.length !== 32) throw new Error("Expected 32-byte big-endian field element.");
  return BigInt("0x" + bytesToHex(bytes));
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return new Uint8Array(digest);
}

// ---------------- Ed25519 Point Decompression & Deterministic PDA Derivation ----------------

const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n; // -121665 / 121666 mod p
const ED25519_SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n; // 2^((p-1)/4) mod p
const ED25519_EXP = (ED25519_P - 5n) / 8n;

function modP(a: bigint): bigint {
  const r = a % ED25519_P;
  return r < 0n ? r + ED25519_P : r;
}

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n;
  let b = ((base % m) + m) % m;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

/**
 * Exact Ed25519 compressed Edwards Y check matching curve25519-dalek::CompressedEdwardsY::decompress().
 * Returns true if the 32 bytes decode to a valid point on the Ed25519 curve.
 */
export function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const signBit = (bytes[31] & 0x80) !== 0;
  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    const b = i === 31 ? bytes[i] & 0x7f : bytes[i];
    y = (y << 8n) | BigInt(b);
  }
  // curve25519-dalek reduces y mod p in FieldElement::from_bytes (unlike strict RFC 8032),
  // wait: let's match curve25519-dalek v4 exactly: FieldElement51::from_bytes masks bit 255 and
  // reduces mod p, so y >= p wraps, and then checks sqrt_ratio_i(u, v).
  const yMod = modP(y);
  const y2 = modP(yMod * yMod);
  const u = modP(y2 - 1n);
  const v = modP(ED25519_D * y2 + 1n);
  const v2 = modP(v * v);
  const v3 = modP(v2 * v);
  const v7 = modP(v3 * v3 * v);
  const uv7 = modP(u * v7);
  let x = modP(u * v3 * modPow(uv7, ED25519_EXP, ED25519_P));
  const vx2 = modP(v * modP(x * x));
  if (vx2 === u) {
    // valid root
  } else if (vx2 === modP(-u)) {
    x = modP(x * ED25519_SQRT_M1);
  } else {
    return false;
  }
  if (x === 0n && signBit) return false;
  return true;
}

export async function createProgramAddress(
  seeds: Uint8Array[],
  programId: Uint8Array,
): Promise<Uint8Array | null> {
  if (seeds.length > 16 || seeds.some((s) => s.length > 32)) {
    return null;
  }
  const hash = await sha256(concatBytes([...seeds, programId, PDA_MARKER]));
  if (isOnCurve(hash)) return null;
  return hash;
}

export async function findProgramAddress(
  seeds: Uint8Array[],
  programId: Uint8Array,
): Promise<[Uint8Array, number]> {
  for (let bump = 255; bump >= 0; bump--) {
    const candidate = await createProgramAddress([...seeds, new Uint8Array([bump])], programId);
    if (candidate) return [candidate, bump];
  }
  throw new Error("Unable to find a valid program-derived address.");
}

export async function configPda(programId = SOLANA_DEVNET_PROGRAM_ID): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress([SEED_CONFIG], decodePubkey(programId));
  return [encodeBase58(bytes), bump];
}

export async function auctionPda(auctionId: bigint, programId = SOLANA_DEVNET_PROGRAM_ID): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress([SEED_AUCTION, u64le(auctionId)], decodePubkey(programId));
  return [encodeBase58(bytes), bump];
}

export async function vaultPda(auctionId: bigint, programId = SOLANA_DEVNET_PROGRAM_ID): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress([SEED_VAULT, u64le(auctionId)], decodePubkey(programId));
  return [encodeBase58(bytes), bump];
}

export async function launchVaultPda(auctionId: bigint, programId = SOLANA_DEVNET_PROGRAM_ID): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress([SEED_LAUNCH_VAULT, u64le(auctionId)], decodePubkey(programId));
  return [encodeBase58(bytes), bump];
}

export async function bidPda(
  auctionId: bigint,
  bidder: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [SEED_BID, u64le(auctionId), decodePubkey(bidder)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}

export async function creditPda(
  auctionId: bigint,
  owner: string,
  mint: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [SEED_CREDIT, u64le(auctionId), decodePubkey(owner), decodePubkey(mint)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}

const SEED_TREASURY = new TextEncoder().encode("treasury");
const SEED_TREASURY_VAULT = new TextEncoder().encode("treasury_vault");

export async function treasuryPda(
  auctionId: bigint,
  mint: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [SEED_TREASURY, u64le(auctionId), decodePubkey(mint)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}

export async function treasuryVaultPda(
  auctionId: bigint,
  mint: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [SEED_TREASURY_VAULT, u64le(auctionId), decodePubkey(mint)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}


export async function lpReservePda(
  auctionId: bigint,
  mint: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [new TextEncoder().encode("lp_reserve"), u64le(auctionId), decodePubkey(mint)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}

export async function lpAuthorityPda(
  auctionId: bigint,
  mint: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [new TextEncoder().encode("lp_authority"), u64le(auctionId), decodePubkey(mint)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}

export async function lpTokenVaultPda(
  auctionId: bigint,
  mint: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [new TextEncoder().encode("lp_token_vault"), u64le(auctionId), decodePubkey(mint)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}

export async function lpQuoteVaultPda(
  auctionId: bigint,
  mint: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
): Promise<[string, number]> {
  const [bytes, bump] = await findProgramAddress(
    [new TextEncoder().encode("lp_quote_vault"), u64le(auctionId), decodePubkey(mint)],
    decodePubkey(programId),
  );
  return [encodeBase58(bytes), bump];
}

/**
 * Canonical Raydium CPMM token ordering: token_0_mint < token_1_mint lexicographically by raw 32-byte pubkey bytes.
 */
export function sortRaydiumTokenPair(mintA: string, mintB: string): {
  token0Mint: string;
  token1Mint: string;
  aIsToken0: boolean;
} {
  const a = decodePubkey(mintA);
  const b = decodePubkey(mintB);
  let cmp = 0;
  for (let i = 0; i < 32; i++) {
    if (a[i] !== b[i]) {
      cmp = a[i] < b[i] ? -1 : 1;
      break;
    }
  }
  if (cmp === 0) throw new Error("Raydium CPMM token mints must be distinct.");
  return cmp < 0
    ? { token0Mint: mintA, token1Mint: mintB, aIsToken0: true }
    : { token0Mint: mintB, token1Mint: mintA, aIsToken0: false };
}

/**
 * Exact on-chain floor calculation of USDC earmarked for Raydium CPMM Auto-LP.
 */
export function computeLpUsdcAmount(raised: bigint, lpQuoteBps: number): bigint {
  if (lpQuoteBps === 0) return 0n;
  if (!Number.isInteger(lpQuoteBps) || lpQuoteBps < 0 || lpQuoteBps > 10_000) {
    throw new Error("lpQuoteBps must be within 0..=10000.");
  }
  return (raised * BigInt(lpQuoteBps)) / 10_000n;
}

export async function associatedTokenAddress(owner: string, mint: string): Promise<string> {
  const [bytes] = await findProgramAddress(
    [decodePubkey(owner), decodePubkey(SPL_TOKEN_PROGRAM_ID), decodePubkey(mint)],
    decodePubkey(ASSOCIATED_TOKEN_PROGRAM_ID),
  );
  return encodeBase58(bytes);
}

export async function createWithSeedAddress(base: string, seed: string, owner: string): Promise<string> {
  const seedBytes = new TextEncoder().encode(seed);
  if (seedBytes.length === 0 || seedBytes.length > 32) {
    throw new Error("Seed must be 1..32 UTF-8 bytes.");
  }
  const hash = await sha256(concatBytes([decodePubkey(base), seedBytes, decodePubkey(owner)]));
  return encodeBase58(hash);
}

// ---------------- Integer-Only BigInt Decimal Math ----------------

export function parseDecimalToBaseUnits(input: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
    throw new Error("Token decimals must be an integer between 0 and 9.");
  }
  const trimmed = input.trim().replace(/,/g, "");
  if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(trimmed)) {
    throw new Error("Enter a valid non-negative decimal number.");
  }
  const [wholeStr, fracStr = ""] = trimmed.split(".");
  if (fracStr.length > decimals) {
    throw new Error(`Too many decimal places (maximum ${decimals} for this token).`);
  }
  const paddedFrac = fracStr.padEnd(decimals, "0");
  const scale = 10n ** BigInt(decimals);
  const whole = BigInt(wholeStr);
  const frac = paddedFrac.length > 0 ? BigInt(paddedFrac) : 0n;
  const total = whole * scale + frac;
  if (total > U64_MAX) {
    throw new Error("Amount exceeds Solana u64 maximum (18,446,744,073,709,551,615 base units).");
  }
  return total;
}

export function formatBaseUnits(amount: bigint, decimals: number, maxFrac = decimals): string {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new RangeError("Token decimals must be a non-negative integer.");
  }
  const safeMaxFrac = Number.isInteger(maxFrac) ? Math.max(0, maxFrac) : decimals;
  if (amount < 0n) return "-" + formatBaseUnits(-amount, decimals, safeMaxFrac);
  if (decimals === 0) return addCommas(amount.toString());
  const scale = 10n ** BigInt(decimals);
  const whole = amount / scale;
  const rem = amount % scale;
  if (rem === 0n || safeMaxFrac === 0) return addCommas(whole.toString());
  const fracFull = rem.toString().padStart(decimals, "0");
  const clipped = fracFull.slice(0, Math.min(decimals, safeMaxFrac)).replace(/0+$/, "");
  return clipped ? `${addCommas(whole.toString())}.${clipped}` : addCommas(whole.toString());
}

/**
 * Format fixed-point `Auction.clearingPrice` (scaled by `PRICE_SCALE = 1e9`) as USDC per whole launch token.
 * Exact BigInt formula: USDC_per_token = clearingPrice * 10^launchDecimals / 10^15.
 * Supports 0..=18 launch token decimals and arbitrary u64/BigInt values with zero overflow and
 * zero truncation-to-zero for non-zero prices.
 */
export function formatClearingPriceUsdc(clearingPriceScaled: bigint, launchDecimals = 6): string {
  if (!Number.isInteger(launchDecimals) || launchDecimals < 0 || launchDecimals > 18) {
    throw new RangeError("Launch token decimals must be an integer between 0 and 18.");
  }
  if (clearingPriceScaled <= 0n) return "0";
  const totalFracDigits = 9 + SOLANA_DEVNET_USDC_DECIMALS; // 15
  if (launchDecimals < totalFracDigits) {
    return formatBaseUnits(clearingPriceScaled, totalFracDigits - launchDecimals);
  }
  const scaledWhole = clearingPriceScaled * 10n ** BigInt(launchDecimals - totalFracDigits);
  return formatBaseUnits(scaledWhole, 0);
}

function addCommas(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}


export interface SolanaProgramErrorInfo {
  code: number;
  name: string;
  message: string;
}

/**
 * Complete 1-to-1 map of on-chain program error codes (Custom(1)..Custom(54)) matching
 * `packages/contracts-solana/src/error.rs`.
 */
export const SOLANA_PROGRAM_ERRORS: Readonly<Record<number, SolanaProgramErrorInfo>> = {
  1: { code: 1, name: "InvalidInstruction", message: "Invalid or malformed instruction data." },
  2: { code: 2, name: "NotSigner", message: "Required wallet signature is missing." },
  3: { code: 3, name: "NotWritable", message: "A required account was not marked writable." },
  4: { code: 4, name: "InvalidPda", message: "Derived program account (PDA) address does not match expected seeds." },
  5: { code: 5, name: "WrongOwner", message: "Account is not owned by the expected program." },
  6: { code: 6, name: "InvalidMint", message: "Token mint is invalid, uninitialized, has zero supply, or conflicts with USDC." },
  7: { code: 7, name: "InvalidTokenProgram", message: "Only classic SPL Token is accepted; Token-2022 mints and accounts are rejected." },
  8: { code: 8, name: "InvalidTokenAccount", message: "Token account is invalid, uninitialized, or belongs to the wrong owner." },
  9: { code: 9, name: "Paused", message: "Protocol creation is currently paused by the pause authority." },
  10: { code: 10, name: "InvalidAmount", message: "Amount must be greater than zero and within valid supply bounds." },
  11: { code: 11, name: "InvalidDeadlines", message: "Commit deadline must be in the future and reveal deadline must be after commit." },
  12: { code: 12, name: "AuctionNotFound", message: "Auction account was not found or does not match the requested auction ID." },
  13: { code: 13, name: "BidNotFound", message: "Bid account was not found for this auction and bidder." },
  14: { code: 14, name: "WrongStatus", message: "Auction is not in the required status for this action." },
  15: { code: 15, name: "CommitClosed", message: "The sealed-bid commit window has already closed." },
  16: { code: 16, name: "RevealNotOpen", message: "The reveal window has not opened yet; wait until the commit deadline passes." },
  17: { code: 17, name: "RevealClosed", message: "The reveal window has already closed." },
  18: { code: 18, name: "ClearTooEarly", message: "Auction cannot be cleared until the reveal deadline has passed." },
  19: { code: 19, name: "CancelTooEarly", message: "Emergency cancel is only available after the 24-hour post-reveal grace period." },
  20: { code: 20, name: "AlreadyBid", message: "This wallet has already committed a bid to this auction." },
  21: { code: 21, name: "AlreadyRevealed", message: "This bid has already been revealed." },
  22: { code: 22, name: "TooManyBidders", message: "Auction has reached the maximum of 64 bidders." },
  23: { code: 23, name: "EmptyCommitment", message: "Sealed-bid commitment hash cannot be all zeros." },
  24: { code: 24, name: "NonCanonicalField", message: "Bid salt or commitment is not a canonical BN254 scalar field element." },
  25: { code: 25, name: "CommitmentMismatch", message: "Revealed bid amount and salt do not match your on-chain Poseidon commitment." },
  26: { code: 26, name: "InvalidReveal", message: "Revealed bid amount is zero or exceeds the auction maximum budget." },
  27: { code: 27, name: "NothingToClaim", message: "There is no remaining claimable balance for this account." },
  28: { code: 28, name: "Overflow", message: "Arithmetic overflow detected during on-chain calculation." },
  29: { code: 29, name: "AlreadyInitialized", message: "This program account has already been initialized." },
  30: { code: 30, name: "NotInitialized", message: "Program config account is not initialized yet." },
  31: { code: 31, name: "Unauthorized", message: "Connected wallet is not authorized to perform this action." },
  32: { code: 32, name: "AccountAlreadyInUse", message: "Target PDA account already exists on-chain." },
  33: { code: 33, name: "InvalidCaps", message: "Spend cap must be greater than zero and within allowed limits." },
  34: { code: 34, name: "PerCallCapExceeded", message: "Requested spend exceeds the agent's per-call cap." },
  35: { code: 35, name: "DailyCapExceeded", message: "Requested spend exceeds the agent's rolling 24-hour cap." },
  36: { code: 36, name: "InvalidNonce", message: "Agent spend nonce does not match the expected sequential nonce." },
  37: { code: 37, name: "InvalidKey", message: "Public key cannot be the all-zero address." },
  38: { code: 38, name: "PqPolicyMismatch", message: "Post-quantum policy hash does not match the configured agent policy." },
  39: { code: 39, name: "BalanceDeltaMismatch", message: "Token transfer balance delta did not match (fee-on-transfer tokens are rejected)." },
  40: { code: 40, name: "InvalidAccountData", message: "Account data failed on-chain integrity or schema validation." },
  41: { code: 41, name: "MissingAccount", message: "Required account was missing from the instruction account list." },
  42: { code: 42, name: "InvalidSystemProgram", message: "Invalid Solana System Program account provided." },
  43: { code: 43, name: "NotSettled", message: "Auction must be cleared or cancelled before settling and claiming." },
  44: { code: 44, name: "InsufficientFunds", message: "Wallet or escrow token account does not hold enough tokens for this transfer." },
  45: { code: 45, name: "CreatorSelfBidForbidden", message: "Launch creator cannot bid on their own auction. Use a separate bidder wallet." },
  46: { code: 46, name: "CliffNotReached", message: "Treasury vault is still locked before its 365-day cliff timestamp." },
  47: { code: 47, name: "InvalidCliff", message: "Treasury cliff timestamp is invalid." },
  48: { code: 48, name: "EpochCapExceeded", message: "Requested agent spend exceeds the fixed-epoch spend cap for this treasury." },
  49: { code: 49, name: "FairLaunchShareTooLow", message: "Fair-launch policy requires at least 20% (2000 bps) of total mint supply in the auction." },
  50: { code: 50, name: "InvalidEpochDuration", message: "Treasury epoch duration must be greater than zero seconds." },
  51: { code: 51, name: "MintAuthorityNotRevoked", message: "Launch token mint authority is still active. Revoke mint authority before launching." },
  52: { code: 52, name: "CliffTooShort", message: "Treasury cliff must be at least 365 days (31,536,000 seconds) from now." },
  53: { code: 53, name: "FreezeAuthorityNotRevoked", message: "Launch token freeze authority is still active. Revoke freeze authority before launching." },
  54: { code: 54, name: "FullSupplyNotLocked", message: "Atomic fair launch requires 100% of non-auction supply to be locked in the treasury vault (sale supply + locked amount must equal total mint supply)." },
  55: { code: 55, name: "InvalidRaydiumProgram", message: "CPI target program does not match the pinned official Raydium CPMM Devnet program ID." },
  56: { code: 56, name: "LpAlreadySeeded", message: "Auto-LP reserve has already been seeded to Raydium CPMM or reclaimed after cancellation." },
  57: { code: 57, name: "InvalidLpRecipient", message: "Raydium LP token destination must be the canonical ATA owned by the keyless lp_authority PDA." },
  58: { code: 58, name: "InvalidLpConfig", message: "Invalid Auto-LP configuration: LP token reserve must be > 0 and USDC LP share must be between 1 and 10,000 bps." },
};

export function parseSolanaCustomErrorCode(input: unknown): number | null {
  if (typeof input === "number" && Number.isInteger(input) && input > 0) return input;
  const text =
    typeof input === "string"
      ? input
      : input && typeof input === "object" && "message" in input && typeof (input as any).message === "string"
        ? (input as any).message
        : JSON.stringify(input ?? "");
  if (!text) return null;
  // Match {"Custom":53} or "Custom": 53
  const jsonMatch = text.match(/"Custom"\s*:\s*(\d+)/);
  if (jsonMatch) return Number.parseInt(jsonMatch[1], 10);
  // Match Custom(53)
  const parensMatch = text.match(/Custom\((\d+)\)/);
  if (parensMatch) return Number.parseInt(parensMatch[1], 10);
  // Match Solana runtime log: custom program error: 0x35
  const hexMatch = text.match(/custom program error:\s*0x([0-9a-fA-F]+)/i);
  if (hexMatch) return Number.parseInt(hexMatch[1], 16);
  return null;
}

export function formatSolanaProgramError(input: unknown): string {
  const code = parseSolanaCustomErrorCode(input);
  if (code !== null) {
    const info = SOLANA_PROGRAM_ERRORS[code];
    if (info) {
      return `${info.name} (Custom(${info.code})): ${info.message}`;
    }
    return `On-chain program error Custom(${code}).`;
  }
  const msg =
    typeof input === "string"
      ? input
      : input && typeof input === "object" && "message" in input && typeof (input as any).message === "string"
        ? (input as any).message
        : String(input ?? "Solana transaction failed.");
  return msg;
}

export interface TreasuryStatusCopy {
  state: "missing" | "locked_pre_cliff" | "post_cliff_capped";
  badgeLabel: string;
  badgeTone: "ok" | "warn";
  summary: string;
}

export function describeTreasuryStatus(
  treasury: OnChainTreasuryVault | null,
  nowSec: bigint,
): TreasuryStatusCopy {
  if (!treasury) {
    return {
      state: "missing",
      badgeLabel: "No On-Chain Treasury Lock",
      badgeTone: "warn",
      summary:
        "No on-chain TreasuryVault PDA exists for this launch yet. Legacy two-step launches without a funded treasury lock do not hold locked dev/agent tokens.",
    };
  }
  if (treasury.cliffTs > nowSec) {
    return {
      state: "locked_pre_cliff",
      badgeLabel: "0% Team TGE Unlock",
      badgeTone: "ok",
      summary: "Treasury tokens are locked in a keyless PDA until the 365-day hard cliff.",
    };
  }
  return {
    state: "post_cliff_capped",
    badgeLabel: "Cliff Reached · Spend-Capped",
    badgeTone: "ok",
    summary: "Hard cliff has passed; AI-agent spending remains bounded by the on-chain fixed-epoch cap.",
  };
}

export function validateDeadlines(
  nowSec: bigint,
  commitDeadlineSec: bigint,
  revealDeadlineSec: bigint,
): { ok: true } | { ok: false; error: string } {
  if (commitDeadlineSec <= nowSec) {
    return { ok: false, error: "Commit deadline must be in the future." };
  }
  if (revealDeadlineSec <= commitDeadlineSec) {
    return { ok: false, error: "Reveal deadline must be strictly after the commit deadline." };
  }
  return { ok: true };
}

export function canWalletBidOnLaunch(
  walletAddress: string | null,
  launchCreator: string,
): { allowed: boolean; reason?: string } {
  if (!walletAddress) {
    return { allowed: false, reason: "Connect Phantom or Solflare first." };
  }
  if (walletAddress === launchCreator) {
    return {
      allowed: false,
      reason: "Creator self-bidding is forbidden on-chain (CreatorSelfBidForbidden). Use a separate bidder wallet.",
    };
  }
  return { allowed: true };
}

export interface FairLaunchAllocation {
  totalAllocation: bigint;
  auctionBps: bigint;
  liquidityBps: bigint;
  lockedTreasuryBps: bigint;
  teamTgeUnlockBps: bigint;
}

export function parseCliffDays(input: string): bigint {
  const trimmed = input.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new Error("Cliff days must be a finite non-negative whole number.");
  }
  const days = BigInt(trimmed);
  if (days <= 0n) {
    throw new Error("Cliff days must be greater than zero (minimum 365 days for on-chain treasury lock).");
  }
  const secs = days * 86_400n;
  if (secs > I64_MAX) {
    throw new Error("Cliff duration exceeds i64::MAX.");
  }
  return days;
}


/**
 * Compute a safe on-chain `cliffTs` for transaction submission so a default 365-day cliff
 * never fails with Custom(52) CliffTooShort due to review-to-signing delay or clock skew.
 * Always keeps the on-chain 365-day floor unchanged:
 *   baseNow = max(localNowSec, chainNowSec ?? 0n)
 *   cliffTs = baseNow + cliffDays * 86_400n + bufferSecs
 */
export function computeSubmissionCliffTs(
  cliffDays: bigint,
  localNowSec: bigint,
  chainNowSec?: bigint | null,
  bufferSecs = DEFAULT_CLIFF_SUBMISSION_BUFFER_SECS,
): bigint {
  if (cliffDays <= 0n) {
    throw new Error("Cliff days must be greater than zero.");
  }
  if (localNowSec < 0n) {
    throw new Error("Local unix timestamp cannot be negative.");
  }
  if (bufferSecs < 0n) {
    throw new Error("Cliff submission buffer cannot be negative.");
  }
  const chainBase = chainNowSec !== undefined && chainNowSec !== null && chainNowSec > 0n ? chainNowSec : 0n;
  const baseNow = chainBase > localNowSec ? chainBase : localNowSec;
  const cliffTs = baseNow + cliffDays * 86_400n + bufferSecs;
  if (cliffTs > I64_MAX) {
    throw new Error("Computed cliff timestamp exceeds i64::MAX.");
  }
  return cliffTs;
}

export function isNonZeroSolanaAddress(address: string): boolean {
  if (!isValidSolanaAddress(address)) return false;
  const bytes = decodePubkey(address);
  return bytes.some((b) => b !== 0);
}

export function validateFairLaunchAllocation(params: {
  auctionSupply: bigint;
  liquidityReserve?: bigint;
  lockedTreasury: bigint;
  teamTgeUnlock?: bigint;
  cliffSecs: bigint;
}): FairLaunchAllocation {
  const liquidity = params.liquidityReserve ?? 0n;
  const teamTge = params.teamTgeUnlock ?? 0n;
  if (params.auctionSupply <= 0n) {
    throw new Error("Auction supply must be greater than zero.");
  }
  if (liquidity < 0n || params.lockedTreasury < 0n || teamTge < 0n) {
    throw new Error("Allocation amounts cannot be negative.");
  }
  if (teamTge !== 0n) {
    throw new Error("Fair-launch policy requires 0% team/investor unlock at TGE.");
  }
  if (params.cliffSecs < 0n || params.cliffSecs > I64_MAX) {
    throw new Error("Cliff duration must be within 0..=i64::MAX.");
  }
  if (params.lockedTreasury > 0n && params.cliffSecs < MIN_TREASURY_CLIFF_SECS) {
    throw new Error("On-chain treasury lock requires a minimum 365-day hard cliff (31,536,000 seconds).");
  }
  const totalAllocation = params.auctionSupply + liquidity + params.lockedTreasury + teamTge;
  if (totalAllocation <= 0n || totalAllocation > U64_MAX) {
    throw new Error("Total allocation exceeds u64 bounds.");
  }
  // Check auction share against total allocation AND against (auction + lockedTreasury) on-chain rule
  const auctionBps = (params.auctionSupply * 10_000n) / totalAllocation;
  if (params.auctionSupply * 10_000n < totalAllocation * FAIR_LAUNCH_MIN_AUCTION_BPS) {
    throw new Error("Fair-launch policy requires at least 20% (2000 bps) Day-1 circulating supply in the auction.");
  }
  const onChainDenom = params.auctionSupply + params.lockedTreasury;
  if (params.auctionSupply * 10_000n < onChainDenom * FAIR_LAUNCH_MIN_AUCTION_BPS) {
    throw new Error("Auction supply must be at least 20% of auction + locked treasury supply.");
  }
  const liquidityBps = (liquidity * 10_000n) / totalAllocation;
  const lockedTreasuryBps = (params.lockedTreasury * 10_000n) / totalAllocation;
  return {
    totalAllocation,
    auctionBps,
    liquidityBps,
    lockedTreasuryBps,
    teamTgeUnlockBps: 0n,
  };
}

export type LaunchPhase =
  | "commit_open"
  | "reveal_open"
  | "ready_to_clear"
  | "cleared"
  | "cancelled";

export function deriveLaunchPhase(
  status: AuctionStatus,
  commitDeadline: bigint,
  revealDeadline: bigint,
  nowSec: bigint,
): LaunchPhase {
  if (status === "cleared") return "cleared";
  if (status === "cancelled") return "cancelled";
  if (nowSec < commitDeadline) return "commit_open";
  if (nowSec < revealDeadline) return "reveal_open";
  return "ready_to_clear";
}

// ---------------- Browser-Local BN254 Poseidon Commitment ----------------

export function isCanonicalFr(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  return be32ToBigint(bytes) < BN254_FR_MODULUS;
}

export function generateCanonicalSalt(): Uint8Array {
  const buf = new Uint8Array(32);
  for (let i = 0; i < 64; i++) {
    crypto.getRandomValues(buf);
    // Zero top 3 bits so value < 2^253 < BN254_FR_MODULUS (~2^253.6), always canonical
    buf[0] &= 0x1f;
    if (buf.some((b) => b !== 0) && isCanonicalFr(buf)) {
      return buf;
    }
  }
  throw new Error("Failed to sample canonical salt.");
}

export async function hashToField248(domain: Uint8Array, key32: Uint8Array): Promise<bigint> {
  if (key32.length !== 32) throw new Error("Expected 32-byte key for field binding.");
  const digest = await sha256(concatBytes([domain, key32]));
  const out = new Uint8Array(32);
  out.set(digest.subarray(0, 31), 1);
  return be32ToBigint(out);
}

/**
 * Matches packages/contracts-solana/src/poseidon.rs::bid_commitment byte-for-byte:
 * Poseidon(chain_id, program_binding(program_id), auction_id, bidder_binding(bidder), bid, salt)
 */
export async function computeSolanaBidCommitment(params: {
  auctionId: bigint;
  bidder: string;
  amount: bigint;
  salt: Uint8Array;
  programId?: string;
  chainId?: bigint;
}): Promise<Uint8Array> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const chainId = params.chainId ?? SOLANA_DEVNET_CHAIN_ID;
  if (params.amount <= 0n || params.amount > U64_MAX) {
    throw new Error("Bid amount must be a positive u64 integer.");
  }
  if (!isCanonicalFr(params.salt)) {
    throw new Error("Salt must be a canonical 32-byte BN254 Fr element.");
  }
  const progBinding = await hashToField248(PROGRAM_BINDING_DOMAIN, decodePubkey(programId));
  const bidderBinding = await hashToField248(BIDDER_BINDING_DOMAIN, decodePubkey(params.bidder));
  const saltFr = be32ToBigint(params.salt);
  const commitment = poseidonHash([
    chainId,
    progBinding,
    params.auctionId,
    bidderBinding,
    params.amount,
    saltFr,
  ]);
  return bigintToBe32(commitment);
}

// ---------------- Fixed Little-Endian Account Decoders ----------------

export interface ProgramConfig {
  bump: number;
  pauseAuthority: string;
  usdcMint: string;
  chainId: bigint;
  nextId: bigint;
  pausedNew: boolean;
}

export type AuctionKind = "forward_launch" | "reverse_agent";
export type AuctionStatus = "open" | "cleared" | "cancelled";

export interface OnChainAuction {
  address: string;
  id: bigint;
  kind: AuctionKind;
  status: AuctionStatus;
  creator: string;
  launchMint: string;
  maxBudget: bigint;
  saleSupply: bigint;
  commitDeadline: bigint;
  revealDeadline: bigint;
  cancelAfter: bigint;
  clearingPrice: bigint;
  raised: bigint;
  sold: bigint;
  winner: string;
  winningBid: bigint;
  bump: number;
  vaultBump: number;
  bidderCount: number;
  creatorSettled: boolean;
  clearingDone: boolean;
  bidders: string[];
  /** On-chain minimum USDC raise floor in micro-USDC (0n = no floor; V1 accounts decode as 0n). */
  minRaiseQuoteAmount: bigint;
  /** 1 for legacy 2235-byte V1 accounts (e.g. Devnet Auctions #3 & #4), 2 for 2243-byte V2 accounts. */
  lpQuoteBps: number;
  layoutVersion: 1 | 2 | 3;
}

export interface OnChainBid {
  address: string;
  auctionId: bigint;
  bidder: string;
  commitment: string; // 0x-prefixed 64 hex chars
  escrowed: bigint;
  revealed: boolean;
  amount: bigint;
  allocation: bigint;
  payment: bigint;
  settled: boolean;
  bump: number;
}

export interface OnChainCredit {
  address: string;
  auctionId: bigint;
  owner: string;
  mint: string;
  amount: bigint;
  bump: number;
}

export interface OnChainLpReserve {
  address: string;
  auctionId: bigint;
  launchMint: string;
  usdcMint: string;
  lpTokenAmount: bigint;
  lpQuoteBps: number;
  seeded: boolean;
  reclaimed: boolean;
  poolState: string;
  usdcSeeded: bigint;
  openTime: bigint;
  bump: number;
  authorityBump: number;
  tokenVaultBump: number;
  quoteVaultBump: number;
}

export interface OnChainTreasuryVault {
  address: string;
  auctionId: bigint;
  mint: string;
  ownerAuthority: string;
  agentSpender: string;
  lockedAmount: bigint;
  cliffTs: bigint;
  createdAt: bigint;
  epochDurationSecs: bigint;
  epochSpendCap: bigint;
  currentEpochIndex: bigint;
  currentEpochSpent: bigint;
  totalSpent: bigint;
  bump: number;
  vaultBump: number;
}

export interface SplMintInfo {
  address: string;
  owner: string;
  decimals: number;
  supply: bigint;
  isInitialized: boolean;
  mintAuthority: string | null;
  mintAuthorityRevoked: boolean;
  freezeAuthority: string | null;
  freezeAuthorityRevoked: boolean;
}

export interface SplTokenAccountInfo {
  mint: string;
  owner: string;
  amount: bigint;
}

export function decodeConfig(data: Uint8Array): ProgramConfig {
  if (data.length !== CONFIG_LEN || data[0] !== TAG_CONFIG) {
    throw new Error("Invalid Config account data.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const paused = data[82];
  if (paused !== 0 && paused !== 1) throw new Error("Invalid Config paused flag.");
  return {
    bump: data[1],
    pauseAuthority: encodeBase58(data.subarray(2, 34)),
    usdcMint: encodeBase58(data.subarray(34, 66)),
    chainId: dv.getBigUint64(66, true),
    nextId: dv.getBigUint64(74, true),
    pausedNew: paused === 1,
  };
}

export function decodeAuction(data: Uint8Array, address = ""): OnChainAuction {
  const isV3 = data.length === AUCTION_LEN_V3;
  const isV2 = data.length === AUCTION_LEN_V2 || isV3;
  if ((data.length !== AUCTION_LEN && !isV2) || data[0] !== TAG_AUCTION) {
    throw new Error("Invalid Auction account data.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const kindByte = data[9];
  const kind: AuctionKind =
    kindByte === 0 ? "forward_launch" : kindByte === 1 ? "reverse_agent" : (() => { throw new Error("Invalid Auction kind."); })();
  const statusByte = data[10];
  const status: AuctionStatus =
    statusByte === 0 ? "open" : statusByte === 1 ? "cleared" : statusByte === 2 ? "cancelled" : (() => { throw new Error("Invalid Auction status."); })();
  const bidderCount = dv.getUint32(181, true);
  if (bidderCount > MAX_BIDDERS) throw new Error("Invalid bidder_count.");
  const creatorSettledByte = data[185];
  const clearingDoneByte = data[186];
  if ((creatorSettledByte !== 0 && creatorSettledByte !== 1) || (clearingDoneByte !== 0 && clearingDoneByte !== 1)) {
    throw new Error("Invalid Auction boolean flags.");
  }
  const bidders: string[] = [];
  for (let i = 0; i < bidderCount; i++) {
    const start = 187 + i * 32;
    bidders.push(encodeBase58(data.subarray(start, start + 32)));
  }
  return {
    address,
    id: dv.getBigUint64(1, true),
    kind,
    status,
    creator: encodeBase58(data.subarray(11, 43)),
    launchMint: encodeBase58(data.subarray(43, 75)),
    maxBudget: dv.getBigUint64(75, true),
    saleSupply: dv.getBigUint64(83, true),
    commitDeadline: dv.getBigInt64(91, true),
    revealDeadline: dv.getBigInt64(99, true),
    cancelAfter: dv.getBigInt64(107, true),
    clearingPrice: dv.getBigUint64(115, true),
    raised: dv.getBigUint64(123, true),
    sold: dv.getBigUint64(131, true),
    winner: encodeBase58(data.subarray(139, 171)),
    winningBid: dv.getBigUint64(171, true),
    bump: data[179],
    vaultBump: data[180],
    bidderCount,
    creatorSettled: creatorSettledByte === 1,
    clearingDone: clearingDoneByte === 1,
    bidders,
    minRaiseQuoteAmount: isV2 ? dv.getBigUint64(AUCTION_LEN, true) : 0n,
    lpQuoteBps: isV3 ? dv.getUint16(AUCTION_LEN_V2, true) : 0,
    layoutVersion: isV3 ? 3 : isV2 ? 2 : 1,
  };
}

export function decodeBid(data: Uint8Array, address = ""): OnChainBid {
  if (data.length !== BID_LEN || data[0] !== TAG_BID) {
    throw new Error("Invalid Bid account data.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const revealedByte = data[81];
  const settledByte = data[106];
  if ((revealedByte !== 0 && revealedByte !== 1) || (settledByte !== 0 && settledByte !== 1)) {
    throw new Error("Invalid Bid boolean flags.");
  }
  return {
    address,
    auctionId: dv.getBigUint64(1, true),
    bidder: encodeBase58(data.subarray(9, 41)),
    commitment: "0x" + bytesToHex(data.subarray(41, 73)),
    escrowed: dv.getBigUint64(73, true),
    revealed: revealedByte === 1,
    amount: dv.getBigUint64(82, true),
    allocation: dv.getBigUint64(90, true),
    payment: dv.getBigUint64(98, true),
    settled: settledByte === 1,
    bump: data[107],
  };
}

export function decodeCredit(data: Uint8Array, address = ""): OnChainCredit {
  if (data.length !== CREDIT_LEN || data[0] !== TAG_CREDIT) {
    throw new Error("Invalid Credit account data.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    address,
    auctionId: dv.getBigUint64(1, true),
    owner: encodeBase58(data.subarray(9, 41)),
    mint: encodeBase58(data.subarray(41, 73)),
    amount: dv.getBigUint64(73, true),
    bump: data[81],
  };
}


export function decodeLpReserve(data: Uint8Array, address = ""): OnChainLpReserve {
  if (data.length !== LP_RESERVE_LEN || data[0] !== TAG_LP_RESERVE) {
    throw new Error("Invalid LpReserve account data.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const seededByte = data[83];
  const reclaimedByte = data[84];
  if ((seededByte !== 0 && seededByte !== 1) || (reclaimedByte !== 0 && reclaimedByte !== 1)) {
    throw new Error("Invalid LpReserve boolean flags.");
  }
  return {
    address,
    auctionId: dv.getBigUint64(1, true),
    launchMint: encodeBase58(data.subarray(9, 41)),
    usdcMint: encodeBase58(data.subarray(41, 73)),
    lpTokenAmount: dv.getBigUint64(73, true),
    lpQuoteBps: dv.getUint16(81, true),
    seeded: seededByte === 1,
    reclaimed: reclaimedByte === 1,
    poolState: encodeBase58(data.subarray(85, 117)),
    usdcSeeded: dv.getBigUint64(117, true),
    openTime: dv.getBigUint64(125, true),
    bump: data[133],
    authorityBump: data[134],
    tokenVaultBump: data[135],
    quoteVaultBump: data[136],
  };
}

export function decodeTreasuryVault(data: Uint8Array, address = ""): OnChainTreasuryVault {
  if (data.length !== TREASURY_LEN || data[0] !== TAG_TREASURY) {
    throw new Error("Invalid TreasuryVault account data.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    address,
    auctionId: dv.getBigUint64(1, true),
    mint: encodeBase58(data.subarray(9, 41)),
    ownerAuthority: encodeBase58(data.subarray(41, 73)),
    agentSpender: encodeBase58(data.subarray(73, 105)),
    lockedAmount: dv.getBigUint64(105, true),
    cliffTs: dv.getBigInt64(113, true),
    createdAt: dv.getBigInt64(121, true),
    epochDurationSecs: dv.getBigInt64(129, true),
    epochSpendCap: dv.getBigUint64(137, true),
    currentEpochIndex: dv.getBigUint64(145, true),
    currentEpochSpent: dv.getBigUint64(153, true),
    totalSpent: dv.getBigUint64(161, true),
    bump: data[169],
    vaultBump: data[170],
  };
}

export class Token2022RejectedError extends Error {
  constructor(mintAddress: string) {
    super(
      `Token-2022 mint rejected (${mintAddress}): CiphDocks Devnet escrow only accepts standard SPL Token mints (${SPL_TOKEN_PROGRAM_ID}) to prevent transfer-fee and transfer-hook drains. Please mint a standard SPL token or paste a classic SPL Token mint.`,
    );
    this.name = "Token2022RejectedError";
  }
}

export function decodeSplMint(data: Uint8Array, owner: string, address = ""): SplMintInfo {
  if (owner === SPL_TOKEN_2022_PROGRAM_ID) {
    throw new Token2022RejectedError(address || "unknown");
  }
  if (owner !== SPL_TOKEN_PROGRAM_ID) {
    throw new Error(
      `Not a valid standard SPL Token mint: account owner is ${owner}, expected ${SPL_TOKEN_PROGRAM_ID}.`,
    );
  }
  if (data.length !== 82 || data[45] !== 1) {
    throw new Error("Account is not an initialized 82-byte SPL Token mint.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const mintAuthOption = dv.getUint32(0, true);
  if (mintAuthOption !== 0 && mintAuthOption !== 1) {
    throw new Error("Invalid SPL Token mintAuthorityOption.");
  }
  const mintAuthority = mintAuthOption === 1 ? encodeBase58(data.subarray(4, 36)) : null;
  const freezeAuthOption = dv.getUint32(46, true);
  if (freezeAuthOption !== 0 && freezeAuthOption !== 1) {
    throw new Error("Invalid SPL Token freezeAuthorityOption.");
  }
  const freezeAuthority = freezeAuthOption === 1 ? encodeBase58(data.subarray(50, 82)) : null;
  return {
    address,
    owner,
    supply: dv.getBigUint64(36, true),
    decimals: data[44],
    isInitialized: data[45] === 1,
    mintAuthority,
    mintAuthorityRevoked: mintAuthOption === 0,
    freezeAuthority,
    freezeAuthorityRevoked: freezeAuthOption === 0,
  };
}

export function decodeSplTokenAccount(data: Uint8Array, owner: string): SplTokenAccountInfo {
  if (owner !== SPL_TOKEN_PROGRAM_ID) {
    throw new Error(`Invalid SPL token account owner: ${owner}.`);
  }
  if (data.length !== 165 || data[108] !== 1) {
    throw new Error("Account is not an initialized SPL token account.");
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    mint: encodeBase58(data.subarray(0, 32)),
    owner: encodeBase58(data.subarray(32, 64)),
    amount: dv.getBigUint64(64, true),
  };
}

// ---------------- Instruction Builders ----------------

export interface AccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface SolanaInstruction {
  programId: string;
  keys: AccountMeta[];
  data: Uint8Array;
}

export async function buildInitializeIx(params: {
  payer: string;
  pauseAuthority?: string;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const pauseAuthority = params.pauseAuthority ?? SOLANA_DEVNET_DEPLOYER;
  const [config] = await configPda(programId);
  return {
    programId,
    keys: [
      { pubkey: params.payer, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: SOLANA_DEVNET_USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([0]), decodePubkey(pauseAuthority)]),
  };
}

export async function buildCreateForwardLaunchIx(params: {
  seller: string;
  auctionId: bigint;
  launchMint: string;
  sellerLaunchAta: string;
  saleSupply: bigint;
  maxBudget: bigint;
  commitDeadline: bigint;
  revealDeadline: bigint;
  minRaiseQuoteAmount?: bigint;
  programId?: string;
}): Promise<SolanaInstruction> {
  const minRaise = params.minRaiseQuoteAmount ?? 0n;
  if (minRaise < 0n || minRaise > U64_MAX) {
    throw new Error("minRaiseQuoteAmount must be within 0..=u64::MAX.");
  }
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (params.launchMint === SOLANA_DEVNET_USDC_MINT) {
    throw new Error("Launch token mint cannot be Devnet USDC.");
  }
  const [[config], [auction], [vault], [launchVault]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    vaultPda(params.auctionId, programId),
    launchVaultPda(params.auctionId, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.seller, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: auction, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: launchVault, isSigner: false, isWritable: true },
      { pubkey: params.sellerLaunchAta, isSigner: false, isWritable: true },
      { pubkey: params.launchMint, isSigner: false, isWritable: false },
      { pubkey: SOLANA_DEVNET_USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([
      new Uint8Array([2]),
      u64le(params.saleSupply),
      u64le(params.maxBudget),
      i64le(params.commitDeadline),
      i64le(params.revealDeadline),
      ...(minRaise > 0n ? [u64le(minRaise)] : []),
    ]),
  };
}

export async function buildCommitBidIx(params: {
  bidder: string;
  auctionId: bigint;
  commitment: Uint8Array;
  bidderUsdcAta: string;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (params.commitment.length !== 32 || !isCanonicalFr(params.commitment)) {
    throw new Error("Commitment must be a canonical 32-byte BN254 Fr element.");
  }
  const [[config], [auction], [bid], [vault]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    bidPda(params.auctionId, params.bidder, programId),
    vaultPda(params.auctionId, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.bidder, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: true },
      { pubkey: bid, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: params.bidderUsdcAta, isSigner: false, isWritable: true },
      { pubkey: SOLANA_DEVNET_USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([4]), u64le(params.auctionId), params.commitment]),
  };
}

export async function buildRevealBidIx(params: {
  bidder: string;
  auctionId: bigint;
  amount: bigint;
  salt: Uint8Array;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (params.salt.length !== 32 || !isCanonicalFr(params.salt)) {
    throw new Error("Salt must be a canonical 32-byte BN254 Fr element.");
  }
  const [[config], [auction], [bid]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    bidPda(params.auctionId, params.bidder, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.bidder, isSigner: true, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: false },
      { pubkey: bid, isSigner: false, isWritable: true },
    ],
    data: concatBytes([new Uint8Array([5]), u64le(params.auctionId), u64le(params.amount), params.salt]),
  };
}

export async function buildClearAuctionIx(params: {
  caller: string;
  auctionId: bigint;
  biddersInCommitOrder: string[];
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const [[config], [auction], [vault], [launchVault], bidPdas] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    vaultPda(params.auctionId, programId),
    launchVaultPda(params.auctionId, programId),
    Promise.all(params.biddersInCommitOrder.map((b) => bidPda(params.auctionId, b, programId).then(([p]) => p))),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: launchVault, isSigner: false, isWritable: false },
      ...bidPdas.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    ],
    data: concatBytes([new Uint8Array([6]), u64le(params.auctionId)]),
  };
}

export async function buildEmergencyCancelIx(params: {
  caller: string;
  auctionId: bigint;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const [[config], [auction]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: true },
    ],
    data: concatBytes([new Uint8Array([7]), u64le(params.auctionId)]),
  };
}

export async function buildSettleBidIx(params: {
  bidder: string;
  /** Optional third-party crank/creator paying rent; defaults to `params.bidder`. */
  payer?: string;
  auctionId: bigint;
  launchMint: string;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const payer = params.payer ?? params.bidder;
  const [[config], [auction], [bid], [creditUsdc], [creditLaunch]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    bidPda(params.auctionId, params.bidder, programId),
    creditPda(params.auctionId, params.bidder, SOLANA_DEVNET_USDC_MINT, programId),
    creditPda(params.auctionId, params.bidder, params.launchMint, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: false },
      { pubkey: bid, isSigner: false, isWritable: true },
      { pubkey: creditUsdc, isSigner: false, isWritable: true },
      { pubkey: creditLaunch, isSigner: false, isWritable: true },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([8]), u64le(params.auctionId)]),
  };
}

export async function buildSettleCreatorIx(params: {
  creator: string;
  auctionId: bigint;
  launchMint: string;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const [[config], [auction], [creditUsdc], [creditLaunch]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    creditPda(params.auctionId, params.creator, SOLANA_DEVNET_USDC_MINT, programId),
    creditPda(params.auctionId, params.creator, params.launchMint, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.creator, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: true },
      { pubkey: creditUsdc, isSigner: false, isWritable: true },
      { pubkey: creditLaunch, isSigner: false, isWritable: true },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([16]), u64le(params.auctionId)]),
  };
}

export async function buildClaimIx(params: {
  owner: string;
  /** Optional third-party crank/creator pushing funds to `owner`'s ATA; defaults to `params.owner`. */
  caller?: string;
  auctionId: bigint;
  mint: string;
  destinationAta: string;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const caller = params.caller ?? params.owner;
  const isLaunch = params.mint !== SOLANA_DEVNET_USDC_MINT;
  const [[config], [auction], [credit], [vault], [launchVault]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    creditPda(params.auctionId, params.owner, params.mint, programId),
    vaultPda(params.auctionId, programId),
    launchVaultPda(params.auctionId, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: false },
      { pubkey: credit, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: !isLaunch },
      { pubkey: launchVault, isSigner: false, isWritable: isLaunch },
      { pubkey: params.destinationAta, isSigner: false, isWritable: true },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([9]), u64le(params.auctionId)]),
  };
}

// ---------------- System & SPL Token Instruction Builders ----------------

/**
 * Build CreateTreasuryVault (tag 17) instruction.
 * Account order matches Rust processor.rs::create_treasury_vault (with config PDA at index 1).
 * Spend cap uses a fixed-epoch window resetting at each fixed epochDurationSecs boundary from cliffTs.
 */
export async function buildCreateTreasuryVaultIx(params: {
  ownerAuthority: string;
  auctionId: bigint;
  mint: string;
  ownerTokenAta: string;
  lockedAmount: bigint;
  cliffTs: bigint;
  agentSpender: string;
  epochDurationSecs: bigint;
  epochSpendCap: bigint;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (params.lockedAmount <= 0n || params.lockedAmount > U64_MAX) {
    throw new Error("lockedAmount must be within 1..=u64::MAX.");
  }
  if (params.cliffTs < 0n || params.cliffTs > I64_MAX) {
    throw new Error("cliffTs must be within 0..=i64::MAX.");
  }
  if (!isNonZeroSolanaAddress(params.agentSpender)) {
    throw new Error("agentSpender must be a valid non-zero 32-byte Solana pubkey.");
  }
  if (params.epochDurationSecs <= 0n || params.epochDurationSecs > I64_MAX) {
    throw new Error("epochDurationSecs must be within 1..=i64::MAX.");
  }
  if (params.epochSpendCap <= 0n || params.epochSpendCap > U64_MAX) {
    throw new Error("epochSpendCap must be within 1..=u64::MAX.");
  }
  const [config] = await configPda(programId);
  const [auction] = await auctionPda(params.auctionId, programId);
  const [treasury] = await treasuryPda(params.auctionId, params.mint, programId);
  const [treasuryVault] = await treasuryVaultPda(params.auctionId, params.mint, programId);
  return {
    programId,
    keys: [
      { pubkey: params.ownerAuthority, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: treasuryVault, isSigner: false, isWritable: true },
      { pubkey: params.ownerTokenAta, isSigner: false, isWritable: true },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([
      new Uint8Array([17]),
      u64le(params.auctionId),
      u64le(params.lockedAmount),
      i64le(params.cliffTs),
      decodePubkey(params.agentSpender),
      i64le(params.epochDurationSecs),
      u64le(params.epochSpendCap),
    ]),
  };
}


/**
 * Instruction tag 21: CreateFairLaunchAtomic.
 * Atomically creates the ForwardLaunch Auction PDA + escrows AND the 365-day 0% TGE keyless
 * TreasuryVault PDA + vault in a single instruction, locking 100% of non-auction supply
 * (saleSupply + lockedAmount == totalMintSupply).
 */

/**
 * ComputeBudgetProgram::SetComputeUnitLimit (instruction tag 2 + u32le units).
 * Used with CreateFairLaunchAtomic to provide safe headroom above Solana's 200k default CU budget.
 */
export function buildSetComputeUnitLimitIx(units: number): SolanaInstruction {
  if (!Number.isInteger(units) || units <= 0 || units > 1_400_000) {
    throw new RangeError("Compute unit limit must be an integer between 1 and 1,400,000.");
  }
  return {
    programId: COMPUTE_BUDGET_PROGRAM_ID,
    keys: [],
    data: concatBytes([new Uint8Array([2]), u32le(units)]),
  };
}

export async function buildCreateFairLaunchAtomicIx(params: {
  seller: string;
  auctionId: bigint;
  launchMint: string;
  sellerLaunchAta: string;
  saleSupply: bigint;
  maxBudget: bigint;
  commitDeadline: bigint;
  revealDeadline: bigint;
  lockedAmount: bigint;
  cliffTs: bigint;
  agentSpender: string;
  epochDurationSecs: bigint;
  epochSpendCap: bigint;
  minRaiseQuoteAmount?: bigint;
  programId?: string;
}): Promise<SolanaInstruction> {
  const minRaise = params.minRaiseQuoteAmount ?? 0n;
  if (minRaise < 0n || minRaise > U64_MAX) {
    throw new Error("minRaiseQuoteAmount must be within 0..=u64::MAX.");
  }
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (params.launchMint === SOLANA_DEVNET_USDC_MINT) {
    throw new Error("Launch token mint cannot be Devnet USDC.");
  }
  if (params.saleSupply <= 0n || params.saleSupply > U64_MAX) {
    throw new Error("saleSupply must be within 1..=u64::MAX.");
  }
  if (params.maxBudget <= 0n || params.maxBudget > U64_MAX) {
    throw new Error("maxBudget must be within 1..=u64::MAX.");
  }
  if (params.lockedAmount <= 0n || params.lockedAmount > U64_MAX) {
    throw new Error("lockedAmount must be within 1..=u64::MAX.");
  }
  if (params.cliffTs < 0n || params.cliffTs > I64_MAX) {
    throw new Error("cliffTs must be within 0..=i64::MAX.");
  }
  if (!isNonZeroSolanaAddress(params.agentSpender)) {
    throw new Error("agentSpender must be a valid non-zero 32-byte Solana pubkey.");
  }
  if (params.epochDurationSecs <= 0n || params.epochDurationSecs > I64_MAX) {
    throw new Error("epochDurationSecs must be within 1..=i64::MAX.");
  }
  if (params.epochSpendCap <= 0n || params.epochSpendCap > U64_MAX) {
    throw new Error("epochSpendCap must be within 1..=u64::MAX.");
  }
  const [[config], [auction], [vault], [launchVault], [treasury], [treasuryVault]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    vaultPda(params.auctionId, programId),
    launchVaultPda(params.auctionId, programId),
    treasuryPda(params.auctionId, params.launchMint, programId),
    treasuryVaultPda(params.auctionId, params.launchMint, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.seller, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: auction, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: launchVault, isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: treasuryVault, isSigner: false, isWritable: true },
      { pubkey: params.sellerLaunchAta, isSigner: false, isWritable: true },
      { pubkey: params.launchMint, isSigner: false, isWritable: false },
      { pubkey: SOLANA_DEVNET_USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([
      new Uint8Array([21]),
      u64le(params.saleSupply),
      u64le(params.maxBudget),
      i64le(params.commitDeadline),
      i64le(params.revealDeadline),
      u64le(params.lockedAmount),
      i64le(params.cliffTs),
      decodePubkey(params.agentSpender),
      i64le(params.epochDurationSecs),
      u64le(params.epochSpendCap),
      ...(minRaise > 0n ? [u64le(minRaise)] : []),
    ]),
  };
}


export async function buildCreateFairLaunchAtomicWithLpIx(params: {
  seller: string;
  auctionId: bigint;
  launchMint: string;
  sellerLaunchAta: string;
  saleSupply: bigint;
  maxBudget: bigint;
  commitDeadline: bigint;
  revealDeadline: bigint;
  lockedAmount: bigint;
  cliffTs: bigint;
  agentSpender: string;
  epochDurationSecs: bigint;
  epochSpendCap: bigint;
  minRaiseQuoteAmount?: bigint;
  lpReserveAmount: bigint;
  lpQuoteBps: number;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const minRaise = params.minRaiseQuoteAmount ?? 0n;
  if (params.saleSupply <= 0n || params.saleSupply > U64_MAX) throw new Error("saleSupply out of range.");
  if (params.maxBudget <= 0n || params.maxBudget > U64_MAX) throw new Error("maxBudget out of range.");
  if (params.lockedAmount <= 0n || params.lockedAmount > U64_MAX) throw new Error("lockedAmount out of range.");
  if (params.lpReserveAmount <= 0n || params.lpReserveAmount > U64_MAX) throw new Error("lpReserveAmount out of range.");
  if (!Number.isInteger(params.lpQuoteBps) || params.lpQuoteBps < 1 || params.lpQuoteBps > 10_000) {
    throw new Error("lpQuoteBps must be within 1..=10000.");
  }
  if (minRaise < 0n || minRaise > U64_MAX) throw new Error("minRaiseQuoteAmount out of range.");
  if (params.epochDurationSecs <= 0n || params.epochDurationSecs > I64_MAX) throw new Error("epochDurationSecs out of range.");
  if (params.epochSpendCap <= 0n || params.epochSpendCap > U64_MAX) throw new Error("epochSpendCap out of range.");
  const [
    [config],
    [auction],
    [vault],
    [launchVault],
    [treasury],
    [treasuryVault],
    [lpReserve],
    [lpAuthority],
    [lpTokenVault],
  ] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    vaultPda(params.auctionId, programId),
    launchVaultPda(params.auctionId, programId),
    treasuryPda(params.auctionId, params.launchMint, programId),
    treasuryVaultPda(params.auctionId, params.launchMint, programId),
    lpReservePda(params.auctionId, params.launchMint, programId),
    lpAuthorityPda(params.auctionId, params.launchMint, programId),
    lpTokenVaultPda(params.auctionId, params.launchMint, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.seller, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: auction, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: launchVault, isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: treasuryVault, isSigner: false, isWritable: true },
      { pubkey: lpReserve, isSigner: false, isWritable: true },
      { pubkey: lpAuthority, isSigner: false, isWritable: false },
      { pubkey: lpTokenVault, isSigner: false, isWritable: true },
      { pubkey: params.sellerLaunchAta, isSigner: false, isWritable: true },
      { pubkey: params.launchMint, isSigner: false, isWritable: false },
      { pubkey: SOLANA_DEVNET_USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([
      new Uint8Array([22]),
      u64le(params.saleSupply),
      u64le(params.maxBudget),
      i64le(params.commitDeadline),
      i64le(params.revealDeadline),
      u64le(params.lockedAmount),
      i64le(params.cliffTs),
      decodePubkey(params.agentSpender),
      i64le(params.epochDurationSecs),
      u64le(params.epochSpendCap),
      u64le(minRaise),
      u64le(params.lpReserveAmount),
      u16le(params.lpQuoteBps),
    ]),
  };
}

export async function buildSeedRaydiumCpmmLpIx(params: {
  caller: string;
  auctionId: bigint;
  launchMint: string;
  fundLamports?: bigint;
  poolState: string;
  poolStateIsSigner?: boolean;
  lpMint: string;
  token0Vault: string;
  token1Vault: string;
  observationState: string;
  raydiumAuthority: string;
  ammConfig?: string;
  createPoolFee?: string;
  raydiumProgramId?: string;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const raydiumProgramId = params.raydiumProgramId ?? RAYDIUM_CPMM_DEVNET_PROGRAM_ID;
  const ammConfig = params.ammConfig ?? RAYDIUM_CPMM_DEVNET_AMM_CONFIG;
  const createPoolFee = params.createPoolFee ?? RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE;
  const [[config], [auction], [vault], [lpReserve], [lpAuthority], [lpTokenVault], [lpQuoteVault]] =
    await Promise.all([
      configPda(programId),
      auctionPda(params.auctionId, programId),
      vaultPda(params.auctionId, programId),
      lpReservePda(params.auctionId, params.launchMint, programId),
      lpAuthorityPda(params.auctionId, params.launchMint, programId),
      lpTokenVaultPda(params.auctionId, params.launchMint, programId),
      lpQuoteVaultPda(params.auctionId, params.launchMint, programId),
    ]);
  const creatorLpToken = await associatedTokenAddress(lpAuthority, params.lpMint);
  return {
    programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: lpReserve, isSigner: false, isWritable: true },
      { pubkey: lpAuthority, isSigner: false, isWritable: true },
      { pubkey: lpTokenVault, isSigner: false, isWritable: true },
      { pubkey: lpQuoteVault, isSigner: false, isWritable: true },
      { pubkey: params.launchMint, isSigner: false, isWritable: false },
      { pubkey: SOLANA_DEVNET_USDC_MINT, isSigner: false, isWritable: false },
      { pubkey: raydiumProgramId, isSigner: false, isWritable: false },
      { pubkey: ammConfig, isSigner: false, isWritable: false },
      { pubkey: params.raydiumAuthority, isSigner: false, isWritable: false },
      { pubkey: params.poolState, isSigner: Boolean(params.poolStateIsSigner), isWritable: true },
      { pubkey: params.lpMint, isSigner: false, isWritable: true },
      { pubkey: creatorLpToken, isSigner: false, isWritable: true },
      { pubkey: params.token0Vault, isSigner: false, isWritable: true },
      { pubkey: params.token1Vault, isSigner: false, isWritable: true },
      { pubkey: createPoolFee, isSigner: false, isWritable: true },
      { pubkey: params.observationState, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: concatBytes([
      new Uint8Array([23]),
      u64le(params.auctionId),
      u64le(params.fundLamports ?? RAYDIUM_CPMM_DEVNET_DEFAULT_FUND_LAMPORTS),
    ]),
  };
}

export async function buildReclaimCancelledLpReserveIx(params: {
  caller: string;
  auctionId: bigint;
  launchMint: string;
  creatorDestinationAta: string;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  const [[config], [auction], [lpReserve], [lpAuthority], [lpTokenVault]] = await Promise.all([
    configPda(programId),
    auctionPda(params.auctionId, programId),
    lpReservePda(params.auctionId, params.launchMint, programId),
    lpAuthorityPda(params.auctionId, params.launchMint, programId),
    lpTokenVaultPda(params.auctionId, params.launchMint, programId),
  ]);
  return {
    programId,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: config, isSigner: false, isWritable: false },
      { pubkey: auction, isSigner: false, isWritable: false },
      { pubkey: lpReserve, isSigner: false, isWritable: true },
      { pubkey: lpAuthority, isSigner: false, isWritable: false },
      { pubkey: lpTokenVault, isSigner: false, isWritable: true },
      { pubkey: params.creatorDestinationAta, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([24]), u64le(params.auctionId)]),
  };
}

export async function buildTreasuryAgentSpendIx(params: {
  agentSpender: string;
  auctionId: bigint;
  mint: string;
  destination: string;
  amount: bigint;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (params.amount <= 0n || params.amount > U64_MAX) {
    throw new Error("amount must be within 1..=u64::MAX.");
  }
  const [treasury] = await treasuryPda(params.auctionId, params.mint, programId);
  const [treasuryVault] = await treasuryVaultPda(params.auctionId, params.mint, programId);
  return {
    programId,
    keys: [
      { pubkey: params.agentSpender, isSigner: true, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: treasuryVault, isSigner: false, isWritable: true },
      { pubkey: params.destination, isSigner: false, isWritable: true },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([18]), u64le(params.auctionId), u64le(params.amount)]),
  };
}

export async function buildWithdrawTreasuryIx(params: {
  ownerAuthority: string;
  auctionId: bigint;
  mint: string;
  destination: string;
  amount: bigint;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (params.amount <= 0n || params.amount > U64_MAX) {
    throw new Error("amount must be within 1..=u64::MAX.");
  }
  const [treasury] = await treasuryPda(params.auctionId, params.mint, programId);
  const [treasuryVault] = await treasuryVaultPda(params.auctionId, params.mint, programId);
  return {
    programId,
    keys: [
      { pubkey: params.ownerAuthority, isSigner: true, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: treasuryVault, isSigner: false, isWritable: true },
      { pubkey: params.destination, isSigner: false, isWritable: true },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([19]), u64le(params.auctionId), u64le(params.amount)]),
  };
}

export async function buildUpdateTreasuryAgentIx(params: {
  ownerAuthority: string;
  auctionId: bigint;
  mint: string;
  newAgentSpender: string;
  newEpochSpendCap: bigint;
  programId?: string;
}): Promise<SolanaInstruction> {
  const programId = params.programId ?? SOLANA_DEVNET_PROGRAM_ID;
  if (!isNonZeroSolanaAddress(params.newAgentSpender)) {
    throw new Error("newAgentSpender must be a valid non-zero 32-byte Solana pubkey.");
  }
  if (params.newEpochSpendCap <= 0n || params.newEpochSpendCap > U64_MAX) {
    throw new Error("newEpochSpendCap must be within 1..=u64::MAX.");
  }
  const [treasury] = await treasuryPda(params.auctionId, params.mint, programId);
  return {
    programId,
    keys: [
      { pubkey: params.ownerAuthority, isSigner: true, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
    ],
    data: concatBytes([
      new Uint8Array([20]),
      u64le(params.auctionId),
      decodePubkey(params.newAgentSpender),
      u64le(params.newEpochSpendCap),
    ]),
  };
}

export function buildCreateAccountWithSeedIx(params: {
  payer: string;
  newAccount: string;
  base: string;
  seed: string;
  lamports: bigint;
  space: bigint;
  owner: string;
}): SolanaInstruction {
  const seedBytes = new TextEncoder().encode(params.seed);
  if (seedBytes.length === 0 || seedBytes.length > 32) {
    throw new Error("Seed must be 1..32 bytes.");
  }
  const keys: AccountMeta[] = [
    { pubkey: params.payer, isSigner: true, isWritable: true },
    { pubkey: params.newAccount, isSigner: false, isWritable: true },
  ];
  if (params.base !== params.payer) {
    keys.push({ pubkey: params.base, isSigner: true, isWritable: false });
  }
  return {
    programId: SYSTEM_PROGRAM_ID,
    keys,
    data: concatBytes([
      u32le(3), // SystemInstruction::CreateAccountWithSeed
      decodePubkey(params.base),
      u64le(BigInt(seedBytes.length)),
      seedBytes,
      u64le(params.lamports),
      u64le(params.space),
      decodePubkey(params.owner),
    ]),
  };
}

export function buildInitializeMint2Ix(params: {
  mint: string;
  decimals: number;
  mintAuthority: string;
}): SolanaInstruction {
  if (!Number.isInteger(params.decimals) || params.decimals < 0 || params.decimals > 9) {
    throw new Error("SPL Mint decimals must be between 0 and 9.");
  }
  return {
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [{ pubkey: params.mint, isSigner: false, isWritable: true }],
    data: concatBytes([
      new Uint8Array([20, params.decimals]), // InitializeMint2
      decodePubkey(params.mintAuthority),
      new Uint8Array([0]), // COption::None for freezeAuthority
    ]),
  };
}

export function buildCreateAtaIdempotentIx(params: {
  payer: string;
  owner: string;
  mint: string;
  ata: string;
}): SolanaInstruction {
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: params.payer, isSigner: true, isWritable: true },
      { pubkey: params.ata, isSigner: false, isWritable: true },
      { pubkey: params.owner, isSigner: false, isWritable: false },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: new Uint8Array([1]), // CreateIdempotent
  };
}

export function buildMintToIx(params: {
  mint: string;
  destination: string;
  authority: string;
  amount: bigint;
}): SolanaInstruction {
  return {
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: params.mint, isSigner: false, isWritable: true },
      { pubkey: params.destination, isSigner: false, isWritable: true },
      { pubkey: params.authority, isSigner: true, isWritable: false },
    ],
    data: concatBytes([new Uint8Array([7]), u64le(params.amount)]), // MintTo
  };
}

/**
 * SPL Token SetAuthority(AuthorityType::MintTokens = 0, new_authority = COption::None).
 * Permanently revokes mint authority so the newly created launch token has a fixed, non-dilutable supply.
 */
export function buildRevokeMintAuthorityIx(params: {
  mint: string;
  currentAuthority: string;
}): SolanaInstruction {
  return {
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: params.mint, isSigner: false, isWritable: true },
      { pubkey: params.currentAuthority, isSigner: true, isWritable: false },
    ],
    data: new Uint8Array([6, 0, 0]), // SetAuthority(6), MintTokens(0), COption::None(0)
  };
}

// ---------------- Legacy Solana Transaction Compiler ----------------

function encodeCompactU16(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error("compact-u16 out of range.");
  }
  const out: number[] = [];
  let v = value;
  for (;;) {
    let elem = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(elem);
      break;
    }
    elem |= 0x80;
    out.push(elem);
  }
  return Uint8Array.from(out);
}

/**
 * Compiles one or more instructions into a canonical unsigned Solana legacy transaction (base64).
 * Single-signer (feePayer) transactions are returned with a 64-byte zero signature slot ready for Phantom/Solflare.
 */
export function compileLegacyTransaction(params: {
  feePayer: string;
  recentBlockhash: string;
  instructions: SolanaInstruction[];
}): string {
  if (params.instructions.length === 0) {
    throw new Error("Transaction requires at least one instruction.");
  }
  const blockhashBytes = decodePubkey(params.recentBlockhash);
  const metaMap = new Map<string, { pubkey: string; isSigner: boolean; isWritable: boolean }>();

  const upsert = (pubkey: string, isSigner: boolean, isWritable: boolean) => {
    const existing = metaMap.get(pubkey);
    if (existing) {
      existing.isSigner = existing.isSigner || isSigner;
      existing.isWritable = existing.isWritable || isWritable;
    } else {
      metaMap.set(pubkey, { pubkey, isSigner, isWritable });
    }
  };

  upsert(params.feePayer, true, true);
  for (const ix of params.instructions) {
    upsert(ix.programId, false, false);
    for (const k of ix.keys) upsert(k.pubkey, k.isSigner, k.isWritable);
  }

  const all = Array.from(metaMap.values());
  const writableSigners = all.filter((m) => m.isSigner && m.isWritable);
  const readonlySigners = all.filter((m) => m.isSigner && !m.isWritable);
  const writableNonSigners = all.filter((m) => !m.isSigner && m.isWritable);
  const readonlyNonSigners = all.filter((m) => !m.isSigner && !m.isWritable);

  // feePayer must be index 0
  writableSigners.sort((a, b) => (a.pubkey === params.feePayer ? -1 : b.pubkey === params.feePayer ? 1 : a.pubkey.localeCompare(b.pubkey)));
  readonlySigners.sort((a, b) => a.pubkey.localeCompare(b.pubkey));
  writableNonSigners.sort((a, b) => a.pubkey.localeCompare(b.pubkey));
  readonlyNonSigners.sort((a, b) => a.pubkey.localeCompare(b.pubkey));

  const ordered = [...writableSigners, ...readonlySigners, ...writableNonSigners, ...readonlyNonSigners];
  const numRequiredSignatures = writableSigners.length + readonlySigners.length;
  if (numRequiredSignatures !== 1) {
    throw new Error(`Expected single wallet signer, got ${numRequiredSignatures}.`);
  }

  const indexOf = new Map<string, number>();
  ordered.forEach((m, i) => indexOf.set(m.pubkey, i));

  const header = new Uint8Array([
    numRequiredSignatures,
    readonlySigners.length,
    readonlyNonSigners.length,
  ]);
  const keyParts = ordered.map((m) => decodePubkey(m.pubkey));

  const compiledIxs = params.instructions.map((ix) => {
    const pidIdx = indexOf.get(ix.programId)!;
    const accIndices = Uint8Array.from(ix.keys.map((k) => indexOf.get(k.pubkey)!));
    return concatBytes([
      new Uint8Array([pidIdx]),
      encodeCompactU16(accIndices.length),
      accIndices,
      encodeCompactU16(ix.data.length),
      ix.data,
    ]);
  });

  const message = concatBytes([
    header,
    encodeCompactU16(ordered.length),
    ...keyParts,
    blockhashBytes,
    encodeCompactU16(compiledIxs.length),
    ...compiledIxs,
  ]);

  // Wire format: [compact-u16(1), 64 zero signature bytes, ...message]
  const txBytes = concatBytes([new Uint8Array([1]), new Uint8Array(64), message]);
  return toBase64(txBytes);
}

// ---------------- Devnet JSON-RPC Client ----------------

export async function devnetRpc<T = any>(
  method: string,
  params: unknown[],
  rpcUrl = SOLANA_DEVNET_RPC,
  options: { cache?: boolean } = {},
): Promise<T> {
  return resilientDevnetRpc<T>(method, params, rpcUrl, options);
}

export interface DevnetProgramState {
  config: ProgramConfig | null;
  auctions: OnChainAuction[];
  bids: OnChainBid[];
  credits: OnChainCredit[];
  treasuries: OnChainTreasuryVault[];
  lpReserves: OnChainLpReserve[];
}

export async function fetchDevnetProgramState(
  programId = SOLANA_DEVNET_PROGRAM_ID,
  rpcUrl = SOLANA_DEVNET_RPC,
): Promise<DevnetProgramState> {
  const rawAccounts = await devnetRpc<Array<{ pubkey: string; account: { data: [string, string] } }>>(
    "getProgramAccounts",
    [programId, { encoding: "base64", commitment: "confirmed" }],
    rpcUrl,
    { cache: true },
  );
  let config: ProgramConfig | null = null;
  const auctions: OnChainAuction[] = [];
  const bids: OnChainBid[] = [];
  const credits: OnChainCredit[] = [];
  const treasuries: OnChainTreasuryVault[] = [];
  const lpReserves: OnChainLpReserve[] = [];

  for (const item of rawAccounts ?? []) {
    const b64 = item?.account?.data?.[0];
    if (typeof b64 !== "string") continue;
    const data = fromBase64(b64);
    if (data.length === CONFIG_LEN && data[0] === TAG_CONFIG) {
      try { config = decodeConfig(data); } catch {}
    } else if ((data.length === AUCTION_LEN || data.length === AUCTION_LEN_V2 || data.length === AUCTION_LEN_V3) && data[0] === TAG_AUCTION) {
      try {
        const a = decodeAuction(data, item.pubkey);
        if (a.kind === "forward_launch") auctions.push(a);
      } catch {}
    } else if (data.length === BID_LEN && data[0] === TAG_BID) {
      try { bids.push(decodeBid(data, item.pubkey)); } catch {}
    } else if (data.length === CREDIT_LEN && data[0] === TAG_CREDIT) {
      try { credits.push(decodeCredit(data, item.pubkey)); } catch {}
    } else if (data.length === TREASURY_LEN && data[0] === TAG_TREASURY) {
      try { treasuries.push(decodeTreasuryVault(data, item.pubkey)); } catch {}
    } else if (data.length === LP_RESERVE_LEN && data[0] === TAG_LP_RESERVE) {
      try { lpReserves.push(decodeLpReserve(data, item.pubkey)); } catch {}
    }
  }
  auctions.sort((a, b) => (a.id > b.id ? -1 : a.id < b.id ? 1 : 0));
  return { config, auctions, bids, credits, treasuries, lpReserves };
}

export interface MintInspection {
  mint: SplMintInfo;
  ownerAta: string | null;
  ownerBalance: bigint;
}

type SplAccount = { owner: string; data: [string, string] } | null;

/** Fetch display metadata for multiple launch mints, up to 100 accounts per RPC call. */
export async function fetchSplMints(
  mintAddresses: string[],
  rpcUrl = SOLANA_DEVNET_RPC,
): Promise<SplMintInfo[]> {
  const unique = Array.from(new Set(mintAddresses));
  const mints: SplMintInfo[] = [];
  for (let start = 0; start < unique.length; start += 100) {
    const chunk = unique.slice(start, start + 100);
    const res = await devnetRpc<{ value: SplAccount[] }>(
      "getMultipleAccounts",
      [chunk, { encoding: "base64", commitment: "confirmed" }],
      rpcUrl,
      { cache: true },
    );
    chunk.forEach((address, index) => {
      const account = res?.value?.[index];
      if (!account) return;
      try {
        mints.push(decodeSplMint(fromBase64(account.data[0]), account.owner, address));
      } catch {
        // Ignore unavailable or unsupported mints, as with individual display lookups.
      }
    });
  }
  return mints;
}

export async function fetchSplMintAndBalance(
  mintAddress: string,
  ownerAddress: string | null,
  rpcUrl = SOLANA_DEVNET_RPC,
): Promise<MintInspection> {
  decodePubkey(mintAddress); // validates syntax
  if (!ownerAddress) {
    const info = await devnetRpc<{ value: SplAccount }>(
      "getAccountInfo",
      [mintAddress, { encoding: "base64", commitment: "confirmed" }],
      rpcUrl,
      { cache: true },
    );
    if (!info?.value) {
      throw new Error("Mint account was not found on Solana Devnet.");
    }
    const mint = decodeSplMint(fromBase64(info.value.data[0]), info.value.owner, mintAddress);
    return { mint, ownerAta: null, ownerBalance: 0n };
  }

  // Wallet-specific inspection is used to prepare launches, so keep it fresh.
  const ata = await associatedTokenAddress(ownerAddress, mintAddress);
  const batch = await devnetRpc<{ value: SplAccount[] }>(
    "getMultipleAccounts",
    [[mintAddress, ata], { encoding: "base64", commitment: "confirmed" }],
    rpcUrl,
  );
  const info = batch?.value?.[0];
  if (!info) {
    throw new Error("Mint account was not found on Solana Devnet.");
  }
  const mint = decodeSplMint(fromBase64(info.data[0]), info.owner, mintAddress);
  const ataInfo = batch.value[1];
  if (!ataInfo) {
    return { mint, ownerAta: ata, ownerBalance: 0n };
  }
  const parsed = decodeSplTokenAccount(fromBase64(ataInfo.data[0]), ataInfo.owner);
  return { mint, ownerAta: ata, ownerBalance: parsed.amount };
}


/**
 * Fetch Solana Devnet SysvarClock unix_timestamp (i64 LE at byte offset 32).
 * Returns null safely if RPC is unreachable or account data is unavailable.
 */
export async function fetchDevnetClockUnixTs(
  rpcUrl = SOLANA_DEVNET_RPC,
): Promise<bigint | null> {
  try {
    const info = await devnetRpc<{ value: { data: [string, string] } | null }>(
      "getAccountInfo",
      [SYSVAR_CLOCK_PUBKEY, { encoding: "base64", commitment: "confirmed" }],
      rpcUrl,
    );
    const b64 = info?.value?.data?.[0];
    if (typeof b64 !== "string") return null;
    const raw = fromBase64(b64);
    if (raw.length < 40) return null;
    const ts = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigInt64(32, true);
    return ts > 0n ? ts : null;
  } catch {
    return null;
  }
}

export async function getLatestDevnetBlockhash(rpcUrl = SOLANA_DEVNET_RPC): Promise<string> {
  const res = await devnetRpc<{ value: { blockhash: string } }>(
    "getLatestBlockhash",
    [{ commitment: "confirmed" }],
    rpcUrl,
  );
  if (!res?.value?.blockhash) throw new Error("Failed to fetch Devnet blockhash.");
  return res.value.blockhash;
}

export async function getMinimumRentForMint(rpcUrl = SOLANA_DEVNET_RPC): Promise<bigint> {
  const lamports = await devnetRpc<number>("getMinimumBalanceForRentExemption", [82], rpcUrl, { cache: true });
  return BigInt(lamports);
}

export async function fetchLiveConfigPda(
  programId = SOLANA_DEVNET_PROGRAM_ID,
  rpcUrl = SOLANA_DEVNET_RPC,
): Promise<ProgramConfig | null> {
  const [cfgAddr] = await configPda(programId);
  const info = await devnetRpc<{ value: { owner: string; data: [string, string] } | null }>(
    "getAccountInfo",
    [cfgAddr, { encoding: "base64", commitment: "confirmed" }],
    rpcUrl,
  );
  if (!info?.value) return null;
  if (info.value.owner !== programId) {
    throw new Error(`Unexpected Config PDA owner: ${info.value.owner}.`);
  }
  return decodeConfig(fromBase64(info.value.data[0]));
}

export async function fetchBidAccountExists(
  auctionId: bigint,
  bidder: string,
  programId = SOLANA_DEVNET_PROGRAM_ID,
  rpcUrl = SOLANA_DEVNET_RPC,
): Promise<boolean> {
  const [bidAddr] = await bidPda(auctionId, bidder, programId);
  const info = await devnetRpc<{ value: { owner: string; data: [string, string] } | null }>(
    "getAccountInfo",
    [bidAddr, { encoding: "base64", commitment: "confirmed" }],
    rpcUrl,
  );
  return Boolean(info?.value);
}

export function devnetTxExplorerUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${encodeURIComponent(signature)}?cluster=devnet`;
}

export function devnetAddressExplorerUrl(address: string): string {
  return `https://explorer.solana.com/address/${encodeURIComponent(address)}?cluster=devnet`;
}

// ---------------- Wallet Signing & Direct Devnet Broadcast ----------------

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function buildWalletTxAdapter(unsignedBase64: string) {
  const bytes = fromBase64(unsignedBase64);
  const signatures = [bytes.slice(1, 65)];
  const messageBytes = bytes.slice(65);
  const keyCount = messageBytes[3];
  const publicKey = (b: Uint8Array) => ({
    toBase58: () => encodeBase58(b),
    toString: () => encodeBase58(b),
    toBytes: () => b.slice(),
    toBuffer: () => b.slice(),
    equals: (other: unknown) => String(other) === encodeBase58(b),
  });
  const keys = Array.from({ length: keyCount }, (_, i) =>
    publicKey(messageBytes.slice(4 + i * 32, 4 + (i + 1) * 32)),
  );
  return {
    version: "legacy" as const,
    signatures,
    message: {
      version: "legacy" as const,
      header: {
        numRequiredSignatures: messageBytes[0],
        numReadonlySignedAccounts: messageBytes[1],
        numReadonlyUnsignedAccounts: messageBytes[2],
      },
      staticAccountKeys: keys,
      accountKeys: keys,
      recentBlockhash: encodeBase58(messageBytes.slice(4 + keyCount * 32, 4 + keyCount * 32 + 32)),
      serialize: () => messageBytes.slice(),
    },
    serialize: () => {
      const out = bytes.slice();
      out.set(signatures[0], 1);
      return out;
    },
    serializeMessage: () => messageBytes.slice(),
    addSignature: (_key: unknown, sig: Uint8Array) => {
      signatures[0] = sig.slice();
    },
  };
}

interface VerifiedAccount {
  pubkey: string;
  signer: boolean;
  writable: boolean;
}

interface VerifiedInstruction {
  programId: string;
  accounts: VerifiedAccount[];
  data: Uint8Array;
}

interface VerifiedLegacyMessage {
  accounts: VerifiedAccount[];
  signers: string[];
  instructions: VerifiedInstruction[];
}

const MODIFIED_TX_ERROR = "Wallet returned a modified transaction message. Broadcast aborted.";
const MAX_WALLET_COMPUTE_UNIT_PRICE = 50_000_000n; // micro-lamports per CU; <= 0.07 SOL at 1.4M CU

function rejectModifiedTx(): never {
  throw new Error(MODIFIED_TX_ERROR);
}

/** Strictly decode a legacy message; versioned messages and trailing bytes are rejected. */
function parseVerifiedLegacyMessage(message: Uint8Array): VerifiedLegacyMessage {
  let offset = 0;
  const take = (length: number): Uint8Array => {
    if (length < 0 || offset + length > message.length) return rejectModifiedTx();
    const out = message.subarray(offset, offset + length);
    offset += length;
    return out;
  };
  const byte = (): number => take(1)[0];
  const compact = (): number => {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const b = byte();
      if (i === 2 && (b & 0xfc) !== 0) return rejectModifiedTx();
      value |= (b & 0x7f) << (7 * i);
      if ((b & 0x80) === 0) {
        if (i > 0 && b === 0) return rejectModifiedTx(); // non-canonical encoding
        return value;
      }
    }
    return rejectModifiedTx();
  };

  const required = byte();
  if ((required & 0x80) !== 0 || required === 0) return rejectModifiedTx();
  const readonlySigned = byte();
  const readonlyUnsigned = byte();
  const accountCount = compact();
  if (
    accountCount > 256 ||
    readonlySigned >= required ||
    required + readonlyUnsigned > accountCount
  ) return rejectModifiedTx();

  const accounts: VerifiedAccount[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < accountCount; i++) {
    const pubkey = bytesToHex(take(32));
    if (seen.has(pubkey)) return rejectModifiedTx();
    seen.add(pubkey);
    const signer = i < required;
    const writable = signer
      ? i < required - readonlySigned
      : i < accountCount - readonlyUnsigned;
    accounts.push({ pubkey, signer, writable });
  }
  take(32); // recent blockhash: wallets may refresh it

  const accountAt = (index: number): VerifiedAccount => {
    if (index >= accounts.length) return rejectModifiedTx();
    return accounts[index];
  };
  const instructionCount = compact();
  const instructions: VerifiedInstruction[] = [];
  for (let i = 0; i < instructionCount; i++) {
    const program = accountAt(byte());
    const count = compact();
    const indices = take(count);
    const resolved = Array.from(indices, (index) => accountAt(index));
    const data = take(compact());
    instructions.push({ programId: program.pubkey, accounts: resolved, data });
  }
  if (offset !== message.length) return rejectModifiedTx();
  return {
    accounts,
    signers: accounts.slice(0, required).map((a) => a.pubkey),
    instructions,
  };
}

function sameVerifiedInstruction(a: VerifiedInstruction, b: VerifiedInstruction): boolean {
  return a.programId === b.programId &&
    a.accounts.length === b.accounts.length &&
    a.accounts.every((account, i) =>
      account.pubkey === b.accounts[i].pubkey &&
      account.signer === b.accounts[i].signer &&
      account.writable === b.accounts[i].writable) &&
    equalBytes(a.data, b.data);
}

function validateWalletComputeBudget(ix: VerifiedInstruction): void {
  const data = ix.data;
  if (ix.accounts.length !== 0 || data.length === 0) return rejectModifiedTx();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  switch (data[0]) {
    case 1: { // RequestHeapFrame
      if (data.length !== 5) return rejectModifiedTx();
      const heap = view.getUint32(1, true);
      if (heap < 32_768 || heap > 262_144 || heap % 1024 !== 0) return rejectModifiedTx();
      return;
    }
    case 2: { // SetComputeUnitLimit
      if (data.length !== 5) return rejectModifiedTx();
      const units = view.getUint32(1, true);
      if (units === 0 || units > 1_400_000) return rejectModifiedTx();
      return;
    }
    case 3: // SetComputeUnitPrice
      if (data.length !== 9 || view.getBigUint64(1, true) > MAX_WALLET_COMPUTE_UNIT_PRICE) {
        return rejectModifiedTx();
      }
      return;
    case 4: // SetLoadedAccountsDataSizeLimit
      if (data.length !== 5 || view.getUint32(1, true) === 0) return rejectModifiedTx();
      return;
    default:
      return rejectModifiedTx();
  }
}

/**
 * Accept only a refreshed blockhash and bounded ComputeBudget instructions added
 * before or after the original instructions. All original instructions remain exact.
 */
function verifyModifiedWalletMessage(originalMessage: Uint8Array, signedMessage: Uint8Array, signatureCount: number): void {
  const before = parseVerifiedLegacyMessage(originalMessage);
  const after = parseVerifiedLegacyMessage(signedMessage);
  const computeBudget = bytesToHex(decodePubkey(COMPUTE_BUDGET_PROGRAM_ID));

  if (
    before.signers.length !== signatureCount ||
    after.signers.length !== signatureCount ||
    before.signers.some((key, i) => key !== after.signers[i])
  ) return rejectModifiedTx();

  const beforeAccounts = new Map(before.accounts.map((a) => [a.pubkey, a]));
  const afterAccounts = new Map(after.accounts.map((a) => [a.pubkey, a]));
  for (const account of before.accounts) {
    const returned = afterAccounts.get(account.pubkey);
    if (!returned || returned.signer !== account.signer || returned.writable !== account.writable) {
      return rejectModifiedTx();
    }
  }
  for (const account of after.accounts) {
    if (beforeAccounts.has(account.pubkey)) continue;
    if (account.pubkey !== computeBudget || account.signer || account.writable) {
      return rejectModifiedTx();
    }
    if (!after.instructions.some((ix) => ix.programId === computeBudget)) return rejectModifiedTx();
  }

  // Solana rejects duplicate ComputeBudget instruction types.
  const budgetTypes = new Set<number>();
  for (const ix of after.instructions) {
    if (ix.programId !== computeBudget) continue;
    const program = afterAccounts.get(computeBudget)!;
    if (program.signer || program.writable) return rejectModifiedTx();
    validateWalletComputeBudget(ix);
    if (budgetTypes.has(ix.data[0])) return rejectModifiedTx();
    budgetTypes.add(ix.data[0]);
  }

  let next = 0;
  for (const ix of after.instructions) {
    const expected = before.instructions[next];
    if (expected && sameVerifiedInstruction(expected, ix)) {
      next++;
    } else if (
      ix.programId === computeBudget &&
      (next === 0 || next === before.instructions.length)
    ) {
      validateWalletComputeBudget(ix);
    } else {
      return rejectModifiedTx();
    }
  }
  if (next !== before.instructions.length) return rejectModifiedTx();
}

export function extractVerifiedSignedTx(result: any, unsignedBase64: string): Uint8Array {
  const original = fromBase64(unsignedBase64);
  let bytes: Uint8Array;
  if (result instanceof Uint8Array) bytes = result;
  else if (result?.signedTransaction instanceof Uint8Array) bytes = result.signedTransaction;
  else if (result && typeof result.serialize === "function") bytes = Uint8Array.from(result.serialize());
  else if (typeof result?.signature === "string") {
    bytes = original.slice();
    const sig = decodeBase58(result.signature);
    if (sig.length !== 64) throw new Error("Wallet returned an invalid 64-byte signature.");
    bytes.set(sig, 1);
  } else {
    throw new Error("Wallet did not return a signed transaction.");
  }
  // All Devnet flows, including seeded mint creation, use exactly one wallet signer.
  const signatureCount = original[0];
  if (
    original.length < 66 ||
    signatureCount !== 1 ||
    bytes.length < 66 ||
    bytes[0] !== signatureCount
  ) {
    throw new Error("Wallet returned an invalid signature-count header. Broadcast aborted.");
  }
  const sigSectionLen = 1 + 64 * signatureCount;
  if (bytes.length !== original.length || !equalBytes(bytes.subarray(sigSectionLen), original.subarray(sigSectionLen))) {
    verifyModifiedWalletMessage(original.subarray(sigSectionLen), bytes.subarray(sigSectionLen), signatureCount);
  }
  for (let i = 0; i < signatureCount; i++) {
    if (bytes.subarray(1 + 64 * i, 1 + 64 * (i + 1)).every((b) => b === 0)) {
      throw new Error("Wallet did not populate a transaction signature.");
    }
  }
  return bytes;
}

export function getInjectedSolanaProvider(preferred: "Phantom" | "Solflare" | null): any {
  if (typeof window === "undefined") return null;
  const w = window as any;
  const phantom = w.solana && typeof w.solana.connect === "function" ? w.solana : null;
  const solflare = w.solflare && typeof w.solflare.connect === "function" ? w.solflare : null;
  if (preferred === "Solflare") return solflare ?? phantom;
  if (preferred === "Phantom") return phantom ?? solflare;
  return phantom ?? solflare;
}

function findWalletStandard(provider: any): any | null {
  if (typeof window === "undefined") return null;
  const name = provider?.isPhantom ? "Phantom" : provider?.isSolflare ? "Solflare" : null;
  if (!name) return null;
  const found: any[] = [];
  const register = (...wallets: any[]) => {
    for (const w of wallets) if (w && !found.includes(w)) found.push(w);
    return () => {};
  };
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
  } catch {}
  return found.find((w) => w.name === name) ?? null;
}

/**
 * Signs a compiled Devnet legacy transaction with Phantom or Solflare and submits it
 * directly to Solana Devnet RPC (never Mainnet, never CiphDocks backend).
 */
export interface DevnetTxResult {
  signature: string;
  confirmed: boolean;
}

export async function signAndSendDevnetTx(params: {
  instructions: SolanaInstruction[];
  signerPubkey: string;
  preferredWallet: "Phantom" | "Solflare" | null;
  onStatus?: (msg: string) => void;
  onBroadcast?: (signature: string) => void;
  rpcUrl?: string;
}): Promise<DevnetTxResult> {
  const rpcUrl = params.rpcUrl ?? SOLANA_DEVNET_RPC;
  const provider = getInjectedSolanaProvider(params.preferredWallet);
  if (!provider) {
    throw new Error("No Solana wallet detected. Connect Phantom or Solflare first.");
  }
  const currentKey = provider.publicKey ? String(provider.publicKey) : null;
  if (currentKey && currentKey !== params.signerPubkey) {
    throw new Error("Connected Solana wallet account changed. Reconnect your wallet and try again.");
  }

  params.onStatus?.("Fetching Solana Devnet blockhash…");
  const recentBlockhash = await getLatestDevnetBlockhash(rpcUrl);
  const unsignedBase64 = compileLegacyTransaction({
    feePayer: params.signerPubkey,
    recentBlockhash,
    instructions: params.instructions,
  });

  params.onStatus?.("Approve the Solana Devnet transaction in your wallet…");
  const standard = findWalletStandard(provider);
  const account = standard?.accounts?.find((a: any) => a.address === params.signerPubkey);
  const signFeature = standard?.features?.["solana:signTransaction"];

  let signedBytes: Uint8Array;
  if (account && signFeature) {
    const [out] = await signFeature.signTransaction({
      account,
      transaction: fromBase64(unsignedBase64),
      chain: "solana:devnet",
    });
    signedBytes = extractVerifiedSignedTx(out, unsignedBase64);
  } else if (typeof provider.signTransaction === "function") {
    const txAdapter = buildWalletTxAdapter(unsignedBase64);
    const signed = await provider.signTransaction(txAdapter);
    signedBytes = extractVerifiedSignedTx(signed, unsignedBase64);
  } else {
    throw new Error("This Solana wallet does not support signTransaction.");
  }

  params.onStatus?.("Broadcasting signed transaction to Solana Devnet…");
  const signature = await devnetRpc<string>(
    "sendTransaction",
    [toBase64(signedBytes), { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 }],
    rpcUrl,
  );

  params.onBroadcast?.(signature);

  params.onStatus?.("Confirming transaction on Solana Devnet…");
  for (let i = 0; i < 30; i++) {
    const st = await devnetRpc<{ value: Array<{ confirmationStatus?: string; err?: unknown } | null> }>(
      "getSignatureStatuses",
      [[signature], { searchTransactionHistory: true }],
      rpcUrl,
    );
    const entry = st?.value?.[0];
    if (entry?.err) {
      clearDevnetRpcCache();
      throw new Error(`Solana Devnet transaction failed on-chain: ${JSON.stringify(entry.err)}`);
    }
    if (entry?.confirmationStatus === "confirmed" || entry?.confirmationStatus === "finalized") {
      clearDevnetRpcCache();
      return { signature, confirmed: true };
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  clearDevnetRpcCache();
  return { signature, confirmed: false };
}

/**
 * Fair-launch supply allocation breakdown (PR #16 prep hook).
 *
 * In PR #15, `lpReserveSupply` defaults to `0n` and the on-chain `CreateFairLaunchAtomic`
 * invariant strictly enforces `auctionSupply + lockedTreasurySupply === mintSupply`
 * (0% unlocked in creator wallet on Day 1) with `auctionSupply >= 20%` of `mintSupply`.
 * PR #16's native Raydium CPMM CPI Auto-LP Seeder can cleanly carve out `lpReserveSupply`
 * alongside the 365-day team cliff `TreasuryVault` without changing the accounting model.
 */
export interface AtomicLaunchSupplyPlan {
  mintSupply: bigint;
  auctionSupply: bigint;
  lockedTreasurySupply: bigint;
  lpReserveSupply: bigint;
  auctionShareBps: bigint;
}

export function computeFairLaunchAllocation(params: {
  mintSupply: bigint;
  saleSupply: bigint;
  lpReserveSupply?: bigint;
}): AtomicLaunchSupplyPlan {
  const { mintSupply, saleSupply } = params;
  const lpReserveSupply = params.lpReserveSupply ?? 0n;
  if (mintSupply <= 0n || saleSupply <= 0n || lpReserveSupply < 0n) {
    throw new Error("Supply allocation parameters must be non-negative with positive mintSupply and saleSupply.");
  }
  const auctionShareBps = (saleSupply * 10_000n) / mintSupply;
  if (saleSupply * 10_000n < mintSupply * FAIR_LAUNCH_MIN_AUCTION_BPS) {
    throw new Error("Day-1 auction supply must be at least 20% (2000 bps) of total mint supply.");
  }
  const lockedTreasurySupply = mintSupply - saleSupply - lpReserveSupply;
  if (lockedTreasurySupply <= 0n) {
    throw new Error("Remaining locked treasury supply must be greater than 0.");
  }
  return {
    mintSupply,
    auctionSupply: saleSupply,
    lockedTreasurySupply,
    lpReserveSupply,
    auctionShareBps,
  };
}
