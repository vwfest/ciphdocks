// Minimal transaction codecs for non-custodial swaps. Uses only Node built-ins.
// No private wallet keys are generated, read, or used here.
import { createHash, createPublicKey, verify } from "node:crypto";
import { base58Decode, isSolanaMint, isStellarAccountId, isStellarAsset } from "./swap.mjs";
import { decodeStellarStrkey } from "./commit.mjs";

export const WSOL = "So11111111111111111111111111111111111111112";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const SYSTEM_PROGRAM = "1".repeat(32);
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}

export function decodeBase64(s, max = 16384) {
  if (typeof s !== "string" || s.length === 0 || s.length > Math.ceil(max / 3) * 4 || s.length % 4 !== 0) throw new Error("invalid_base64");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error("invalid_base64");
  const b = Buffer.from(s, "base64");
  if (b.length > max || b.toString("base64") !== s) throw new Error("invalid_base64");
  return b;
}

const P = (1n << 255n) - 19n;
const mod = (n) => ((n % P) + P) % P;
function pow(a, e) {
  let r = 1n;
  a = mod(a);
  while (e > 0n) {
    if (e & 1n) r = (r * a) % P;
    a = (a * a) % P;
    e >>= 1n;
  }
  return r;
}
const D = mod(-121665n * pow(121666n, P - 2n));

export function isOnEd25519Curve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 127 : bytes[i]);
  y %= P;
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  if (v === 0n) return false;
  const x2 = (u * pow(v, P - 2n)) % P;
  return x2 === 0n || pow(x2, (P - 1n) / 2n) === 1n;
}

export function deriveAssociatedTokenAccount(owner, mint, tokenProgram = TOKEN_PROGRAM) {
  if (!isSolanaMint(owner) || !isSolanaMint(mint)) throw new Error("invalid_ata_input");
  if (tokenProgram !== TOKEN_PROGRAM && tokenProgram !== TOKEN_2022_PROGRAM) throw new Error("invalid_token_program");
  const seeds = [Buffer.from(base58Decode(owner)), Buffer.from(base58Decode(tokenProgram)), Buffer.from(base58Decode(mint))];
  const program = Buffer.from(base58Decode(ATA_PROGRAM));
  for (let bump = 255; bump > 0; bump--) {
    const h = createHash("sha256");
    for (const s of seeds) h.update(s);
    const out = h.update(Buffer.from([bump])).update(program).update("ProgramDerivedAddress").digest();
    if (!isOnEd25519Curve(out)) return base58Encode(out);
  }
  throw new Error("ata_derivation_failed");
}

export function verifyEd25519(publicKey, message, signature) {
  try {
    if (publicKey.length !== 32 || signature.length !== 64) return false;
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey)]),
      format: "der", type: "spki",
    });
    return verify(null, message, key, signature);
  } catch {
    return false;
  }
}

export function parseSolanaTransaction(encoded) {
  const b = decodeBase64(encoded, 1232);
  let o = 0;
  const take = (n) => {
    if (n < 0 || o + n > b.length) throw new Error("truncated_solana_transaction");
    const out = b.subarray(o, o + n);
    o += n;
    return out;
  };
  const byte = () => take(1)[0];
  const compact = () => {
    let n = 0;
    for (let i = 0; i < 3; i++) {
      const c = byte();
      n |= (c & 127) << (7 * i);
      if ((c & 128) === 0) {
        if (i > 0 && c === 0) throw new Error("noncanonical_compact_length");
        if (n > 65535) throw new Error("invalid_compact_length");
        return n;
      }
    }
    throw new Error("invalid_compact_length");
  };
  const sigCount = compact();
  if (sigCount < 1 || sigCount > 4) throw new Error("invalid_signature_count");
  const signatures = Array.from({ length: sigCount }, () => Buffer.from(take(64)));
  const messageStart = o;
  let first = byte();
  let version = "legacy";
  if (first & 128) {
    version = first & 127;
    if (version !== 0) throw new Error("unsupported_solana_version");
    first = byte();
  }
  const required = first;
  const readonlySigned = byte();
  const readonlyUnsigned = byte();
  if (required !== sigCount) throw new Error("signature_count_mismatch");
  const keyCount = compact();
  if (keyCount < required || keyCount > 256) throw new Error("invalid_account_count");
  const keys = Array.from({ length: keyCount }, () => base58Encode(take(32)));
  if (new Set(keys).size !== keys.length) throw new Error("duplicate_accounts");
  const recentBlockhash = base58Encode(take(32));
  const ixCount = compact();
  if (ixCount < 1 || ixCount > 64) throw new Error("invalid_instruction_count");
  const instructions = [];
  for (let i = 0; i < ixCount; i++) {
    const programIndex = byte();
    const accounts = Array.from(take(compact()));
    const data = Buffer.from(take(compact()));
    instructions.push({ programIndex, accounts, data });
  }
  let loaded = 0;
  const lookupTables = [];
  if (version === 0) {
    const lookups = compact();
    for (let i = 0; i < lookups; i++) {
      const address = base58Encode(take(32));
      const writable = Array.from(take(compact()));
      const readonly = Array.from(take(compact()));
      lookupTables.push({ address, writable, readonly });
      loaded += writable.length + readonly.length;
    }
  }
  if (o !== b.length) throw new Error("trailing_solana_bytes");
  if (readonlySigned >= required || required + readonlyUnsigned > keyCount) throw new Error("invalid_message_header");
  for (const ix of instructions) {
    if (ix.programIndex >= keys.length) throw new Error("invalid_program_index");
    if (ix.accounts.some((a) => a >= keyCount + loaded)) throw new Error("invalid_account_index");
    ix.program = keys[ix.programIndex];
  }
  return { version, signatures, keys, required, recentBlockhash, instructions, message: Buffer.from(b.subarray(messageStart)), lookups: lookupTables };
}

// ---------------- Stellar XDR ----------------

export const STELLAR_PASSPHRASES = Object.freeze({
  mainnet: "Public Global Stellar Network ; September 2015",
  testnet: "Test SDF Network ; September 2015",
});
const I64_MAX = (1n << 63n) - 1n;

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; }
function i64(n) {
  n = BigInt(n);
  if (n <= 0n || n > I64_MAX) throw new Error("invalid_stellar_integer");
  const b = Buffer.alloc(8); b.writeBigInt64BE(n); return b;
}
function stellarKey(s) {
  if (!isStellarAccountId(s)) throw new Error("invalid_stellar_account");
  return Buffer.from(decodeStellarStrkey(s, "account").key);
}
function muxed(s) { return Buffer.concat([u32(0), stellarKey(s)]); }
function asset(s) {
  if (!isStellarAsset(s)) throw new Error("invalid_stellar_asset");
  if (s === "native" || s === "XLM") return u32(0);
  const [code, issuer] = s.split(":");
  const len = code.length <= 4 ? 4 : 12;
  const c = Buffer.alloc(len);
  c.write(code, "ascii");
  return Buffer.concat([u32(len === 4 ? 1 : 2), c, u32(0), stellarKey(issuer)]);
}

export function encodeStellarSwap({ user, sequence, sendAsset, sendAmount, destAsset, destMin, path, minTime, maxTime, fee = 1000 }) {
  if (!Array.isArray(path) || path.length > 5) throw new Error("invalid_stellar_path");
  if (!(maxTime > minTime && maxTime - minTime <= 300)) throw new Error("invalid_timebounds");
  const parts = [
    u32(2), // ENVELOPE_TYPE_TX
    muxed(user),
    u32(fee),
    i64(sequence),
    u32(1), u64(minTime), u64(maxTime), // PRECOND_TIME
    u32(0), // MEMO_NONE
    u32(1), // one operation
    u32(0), // no separate operation source
    u32(13), // PATH_PAYMENT_STRICT_SEND
    asset(sendAsset), i64(sendAmount),
    muxed(user),
    asset(destAsset), i64(destMin),
    u32(path.length), ...path.map(asset),
    u32(0), // transaction extension
  ];
  return Buffer.concat([...parts, u32(0)]).toString("base64");
}

export function parseStellarSwap(encoded) {
  const b = decodeBase64(encoded, 4096);
  let o = 0;
  const take = (n) => {
    if (n < 0 || o + n > b.length) throw new Error("truncated_stellar_transaction");
    const out = b.subarray(o, o + n); o += n; return out;
  };
  const r32 = () => take(4).readUInt32BE();
  const expect = (n) => { if (r32() !== n) throw new Error("unexpected_stellar_transaction"); };
  const r64 = () => take(8).readBigInt64BE();
  const account = () => { expect(0); return Buffer.from(take(32)); };
  const readAsset = () => {
    const t = r32();
    if (t === 0) return { type: "native" };
    if (t !== 1 && t !== 2) throw new Error("invalid_stellar_asset");
    return { type: t === 1 ? "credit_alphanum4" : "credit_alphanum12", code: take(t === 1 ? 4 : 12).toString("ascii").replace(/\0+$/, ""), issuer: account() };
  };
  expect(2);
  const source = account();
  const fee = r32();
  const sequence = r64();
  expect(1);
  const minTime = Number(take(8).readBigUInt64BE());
  const maxTime = Number(take(8).readBigUInt64BE());
  expect(0); // memo
  expect(1); // operations
  expect(0); // operation source
  expect(13); // path payment strict send
  const sendAsset = readAsset();
  const sendAmount = r64();
  const destination = account();
  const destAsset = readAsset();
  const destMin = r64();
  const pathLen = r32();
  if (pathLen > 5) throw new Error("invalid_stellar_path");
  const path = Array.from({ length: pathLen }, readAsset);
  expect(0);
  const txEnd = o;
  const sigCount = r32();
  if (sigCount > 20) throw new Error("invalid_signature_count");
  const signatures = [];
  for (let i = 0; i < sigCount; i++) {
    const hint = Buffer.from(take(4));
    const len = r32();
    if (len !== 64) throw new Error("unsupported_stellar_signature");
    signatures.push({ hint, signature: Buffer.from(take(len)) });
  }
  if (o !== b.length) throw new Error("trailing_stellar_bytes");
  if (!(maxTime > minTime && maxTime - minTime <= 300) || sequence <= 0n || sendAmount <= 0n || destMin <= 0n) {
    throw new Error("invalid_stellar_transaction");
  }
  return { source, fee, sequence, minTime, maxTime, sendAsset, sendAmount, destination, destAsset, destMin, path, signatures, transaction: Buffer.from(b.subarray(4, txEnd)) };
}

export function stellarTransactionHash(parsed, network) {
  const pass = STELLAR_PASSPHRASES[network];
  if (!pass) throw new Error("invalid_network");
  const networkId = createHash("sha256").update(pass).digest();
  return createHash("sha256").update(networkId).update(u32(2)).update(parsed.transaction).digest();
}
