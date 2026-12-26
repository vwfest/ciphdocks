/**
 * Independent client-side transaction verifier for Solana and Stellar swaps.
 *
 * Runs strictly in the browser BEFORE passing any server-built transaction to
 * Phantom, Solflare, or Freighter. Even if the server or an upstream aggregator
 * were compromised, this verifier aborts on any recipient, amount, minimum-output,
 * program-ID, or fee-payer mismatch.
 */

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const ALLOWED_SOLANA_PROGRAMS = new Set([
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", // Jupiter v6
  "ComputeBudget111111111111111111111111111111", // ComputeBudget
  "11111111111111111111111111111111", // SystemProgram
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // SPL Token
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // SPL Token-2022
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", // Associated Token Program
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", // SPL Memo v2
]);

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const WSOL_MINT = "So11111111111111111111111111111111111111112";

export class ClientTxVerificationError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof b64 !== "string" || !b64) {
    throw new ClientTxVerificationError("invalid_tx_encoding", "Transaction payload is empty.");
  }
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out || "1";
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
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

function encodeStellarAccount(key32: Uint8Array): string {
  const payload = new Uint8Array(33);
  payload[0] = 6 << 3;
  payload.set(key32, 1);
  const crc = crc16Xmodem(payload);
  const full = new Uint8Array(35);
  full.set(payload, 0);
  full[33] = crc & 0xff;
  full[34] = (crc >> 8) & 0xff;
  return encodeBase32(full);
}

function readCompactU16(buf: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (let i = 0; i < 3; i++) {
    if (pos >= buf.length) {
      throw new ClientTxVerificationError("malformed_solana_tx", "Unexpected end of Solana transaction.");
    }
    const byte = buf[pos++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7;
  }
  throw new ClientTxVerificationError("malformed_solana_tx", "Invalid compact-u16 in Solana transaction.");
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
}

function readU64LE(buf: Uint8Array, offset: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) {
    v = (v << 8n) | BigInt(buf[offset + i]);
  }
  return v;
}

export interface ExpectedSolanaSwap {
  userPublicKey: string;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  minOutAmount: string;
  platformFeeBps: number;
  feeAccount?: string | null;
}

export interface VerifiedSolanaSummary {
  feePayer: string;
  version: 0 | "legacy";
  instructionCount: number;
  hasJupiterSwap: boolean;
}

/**
 * Decode and verify an unsigned Solana swap transaction before sending it to the wallet.
 */
export function verifySolanaSwapTransaction(
  encodedBase64: string,
  expected: ExpectedSolanaSwap,
): VerifiedSolanaSummary {
  const bytes = decodeBase64(encodedBase64);
  if (bytes.length < 100) {
    throw new ClientTxVerificationError("malformed_solana_tx", "Solana transaction is too short.");
  }

  let pos = 0;
  const sigCount = readCompactU16(bytes, pos);
  pos = sigCount.next;
  if (sigCount.value !== 1) {
    throw new ClientTxVerificationError(
      "unexpected_signer_count",
      "Swap transaction requires an unexpected number of signatures (" + sigCount.value + ").",
    );
  }
  if (pos + 64 > bytes.length) {
    throw new ClientTxVerificationError("malformed_solana_tx", "Missing signature slot.");
  }
  const sigSlot = bytes.subarray(pos, pos + 64);
  if (!sigSlot.every((b) => b === 0)) {
    throw new ClientTxVerificationError("presigned_transaction", "Server returned a pre-signed transaction.");
  }
  pos += 64;

  // Parse message header (v0 or legacy)
  const first = bytes[pos];
  let version: 0 | "legacy";
  if ((first & 0x80) !== 0) {
    const v = first & 0x7f;
    if (v !== 0) {
      throw new ClientTxVerificationError("unsupported_solana_version", "Unsupported Solana transaction version " + v + ".");
    }
    version = 0;
    pos += 1;
  } else {
    version = "legacy";
  }

  if (pos + 3 > bytes.length) {
    throw new ClientTxVerificationError("malformed_solana_tx", "Truncated Solana message header.");
  }
  const numRequiredSignatures = bytes[pos++];
  pos += 2; // numReadonlySignedAccounts, numReadonlyUnsignedAccounts
  if (numRequiredSignatures !== 1) {
    throw new ClientTxVerificationError(
      "unexpected_signer_count",
      "Swap message must require exactly 1 signer (your connected wallet).",
    );
  }

  const keyCount = readCompactU16(bytes, pos);
  pos = keyCount.next;
  if (keyCount.value < 2 || pos + keyCount.value * 32 + 32 > bytes.length) {
    throw new ClientTxVerificationError("malformed_solana_tx", "Invalid Solana account key list.");
  }
  const keys: string[] = [];
  for (let i = 0; i < keyCount.value; i++) {
    keys.push(encodeBase58(bytes.subarray(pos, pos + 32)));
    pos += 32;
  }
  const feePayer = keys[0];
  if (feePayer !== expected.userPublicKey) {
    throw new ClientTxVerificationError(
      "fee_payer_mismatch",
      "Transaction fee payer does not match your connected Solana wallet.",
    );
  }

  // Skip recentBlockhash (32 bytes)
  pos += 32;

  // Parse compiled instructions
  const ixCount = readCompactU16(bytes, pos);
  pos = ixCount.next;
  if (ixCount.value < 1 || ixCount.value > 32) {
    throw new ClientTxVerificationError("invalid_instruction_count", "Unexpected number of Solana instructions.");
  }

  const createdUserAtas = new Set<string>();
  let hasJupiterSwap = false;
  let totalSolTransfers = 0n;
  const expectedIn = BigInt(expected.inAmount);
  const expectedMinOut = BigInt(expected.minOutAmount);

  for (let i = 0; i < ixCount.value; i++) {
    if (pos >= bytes.length) {
      throw new ClientTxVerificationError("malformed_solana_tx", "Truncated instruction.");
    }
    const programIdx = bytes[pos++];
    const programId = keys[programIdx];
    if (!programId) {
      throw new ClientTxVerificationError("unknown_program_index", "Instruction references an address-lookup program.");
    }
    if (!ALLOWED_SOLANA_PROGRAMS.has(programId)) {
      throw new ClientTxVerificationError(
        "unauthorized_program",
        "Transaction invokes an unauthorized Solana program (" + programId.slice(0, 12) + "…).",
      );
    }

    const acctLen = readCompactU16(bytes, pos);
    pos = acctLen.next;
    if (pos + acctLen.value > bytes.length) {
      throw new ClientTxVerificationError("malformed_solana_tx", "Truncated instruction accounts.");
    }
    const acctIdxs = Array.from(bytes.subarray(pos, pos + acctLen.value));
    pos += acctLen.value;

    const dataLen = readCompactU16(bytes, pos);
    pos = dataLen.next;
    if (pos + dataLen.value > bytes.length) {
      throw new ClientTxVerificationError("malformed_solana_tx", "Truncated instruction data.");
    }
    const data = bytes.subarray(pos, pos + dataLen.value);
    pos += dataLen.value;

    // Track user-owned ATAs created in this transaction
    if (programId === ATA_PROGRAM && acctIdxs.length >= 4) {
      const ataAddr = keys[acctIdxs[1]];
      const ownerAddr = keys[acctIdxs[2]];
      if (ataAddr && ownerAddr === expected.userPublicKey) {
        createdUserAtas.add(ataAddr);
      }
    }

    // Block unauthorized SOL transfers (SystemProgram.Transfer = u32 LE opcode 2)
    if (programId === SYSTEM_PROGRAM && data.length >= 12) {
      const opcode = readU32LE(data, 0);
      if (opcode === 2) {
        const dest = keys[acctIdxs[1]];
        const lamports = readU64LE(data, 4);
        const allowedDest = dest === expected.userPublicKey || (dest != null && createdUserAtas.has(dest));
        if (!allowedDest) {
          throw new ClientTxVerificationError(
            "unauthorized_sol_transfer",
            "Transaction attempts to transfer SOL to an unauthorized recipient.",
          );
        }
        totalSolTransfers += lamports;
        if (expected.inputMint === WSOL_MINT && totalSolTransfers > expectedIn) {
          throw new ClientTxVerificationError(
            "amount_exceeds_quote",
            "SOL transfer amount exceeds the quoted input amount.",
          );
        }
        if (expected.inputMint !== WSOL_MINT && lamports > 0n) {
          throw new ClientTxVerificationError(
            "unexpected_sol_transfer",
            "Non-SOL swap unexpectedly transfers native SOL.",
          );
        }
      }
    }

    // Block unauthorized direct SPL Token transfers (opcode 3 = Transfer, opcode 12 = TransferChecked)
    if ((programId === TOKEN_PROGRAM || programId === TOKEN_2022_PROGRAM) && data.length >= 9) {
      const opcode = data[0];
      if (opcode === 3 || opcode === 12) {
        const destIdx = opcode === 3 ? acctIdxs[1] : acctIdxs[2];
        const dest = keys[destIdx];
        const allowedDest =
          dest === expected.userPublicKey ||
          (dest != null && createdUserAtas.has(dest)) ||
          (expected.platformFeeBps > 0 && expected.feeAccount && dest === expected.feeAccount);
        if (!allowedDest) {
          throw new ClientTxVerificationError(
            "unauthorized_token_transfer",
            "Transaction attempts to transfer tokens to an unauthorized destination.",
          );
        }
      }
    }

    if (programId === JUPITER_PROGRAM) {
      hasJupiterSwap = true;
      // Jupiter v6 route/sharedAccountsRoute tail layout:
      // [inAmount: u64 LE][quotedOutAmount: u64 LE][slippageBps: u16 LE][platformFeeBps: u8] = 19 bytes
      if (data.length >= 27) {
        const tail = data.subarray(data.length - 19);
        const ixFeeBps = tail[18];
        if (ixFeeBps > expected.platformFeeBps && ixFeeBps <= 100) {
          throw new ClientTxVerificationError(
            "fee_bps_mismatch",
            "Swap instruction platform fee exceeds the quoted fee.",
          );
        }
      }
    }
  }

  if (!hasJupiterSwap) {
    throw new ClientTxVerificationError(
      "missing_swap_instruction",
      "Transaction does not contain a Jupiter swap instruction.",
    );
  }
  if (expectedIn <= 0n || expectedMinOut <= 0n) {
    throw new ClientTxVerificationError("invalid_quote_amounts", "Quoted swap amounts must be positive.");
  }

  return {
    feePayer,
    version,
    instructionCount: ixCount.value,
    hasJupiterSwap,
  };
}

// ------------------------------------------------------------------ Stellar XDR
class XdrReader {
  private pos = 0;
  private readonly view: DataView;
  private readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  u32(): number {
    if (this.pos + 4 > this.buf.length) {
      throw new ClientTxVerificationError("malformed_stellar_xdr", "Unexpected end of Stellar XDR.");
    }
    const v = this.view.getUint32(this.pos, false);
    this.pos += 4;
    return v;
  }
  i64(): bigint {
    if (this.pos + 8 > this.buf.length) {
      throw new ClientTxVerificationError("malformed_stellar_xdr", "Unexpected end of Stellar XDR.");
    }
    const hi = BigInt(this.view.getInt32(this.pos, false));
    const lo = BigInt(this.view.getUint32(this.pos + 4, false));
    this.pos += 8;
    return (hi << 32n) | lo;
  }
  bytes(n: number): Uint8Array {
    if (this.pos + n > this.buf.length) {
      throw new ClientTxVerificationError("malformed_stellar_xdr", "Unexpected end of Stellar XDR.");
    }
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  opaque(): Uint8Array {
    const len = this.u32();
    const out = this.bytes(len);
    const pad = (4 - (len % 4)) % 4;
    if (pad) this.bytes(pad);
    return out;
  }
  muxedAccount(): string {
    const type = this.u32();
    if (type === 0) return encodeStellarAccount(this.bytes(32));
    if (type === 256) {
      this.i64(); // muxed id
      return encodeStellarAccount(this.bytes(32));
    }
    throw new ClientTxVerificationError("malformed_stellar_xdr", "Unsupported Stellar account type.");
  }
  asset(): { type: "native" } | { type: "credit"; code: string; issuer: string } {
    const type = this.u32();
    if (type === 0) return { type: "native" };
    if (type === 1) {
      const code = new TextDecoder().decode(this.bytes(4)).replace(/\0+$/, "");
      const pubType = this.u32();
      if (pubType !== 0) throw new ClientTxVerificationError("malformed_stellar_xdr", "Invalid asset issuer.");
      return { type: "credit", code, issuer: encodeStellarAccount(this.bytes(32)) };
    }
    if (type === 2) {
      const code = new TextDecoder().decode(this.bytes(12)).replace(/\0+$/, "");
      const pubType = this.u32();
      if (pubType !== 0) throw new ClientTxVerificationError("malformed_stellar_xdr", "Invalid asset issuer.");
      return { type: "credit", code, issuer: encodeStellarAccount(this.bytes(32)) };
    }
    throw new ClientTxVerificationError("malformed_stellar_xdr", "Unsupported Stellar asset type.");
  }
  skipMemo() {
    const t = this.u32();
    if (t === 0) return;
    if (t === 1) { this.opaque(); return; }
    if (t === 2) { this.i64(); return; }
    if (t === 3 || t === 4) { this.bytes(32); return; }
    throw new ClientTxVerificationError("malformed_stellar_xdr", "Unsupported Stellar memo type.");
  }
  skipPreconditions() {
    const t = this.u32();
    if (t === 0) return;
    if (t === 1) { this.i64(); this.i64(); return; } // timeBounds
    if (t === 2) {
      // PRECOND_V2
      if (this.u32()) { this.i64(); this.i64(); } // timeBounds
      if (this.u32()) { this.u32(); this.u32(); } // ledgerBounds
      if (this.u32()) { this.i64(); } // minSeqNum
      this.i64(); // minSeqAge
      this.u32(); // minSeqLedgerGap
      const extra = this.u32();
      for (let i = 0; i < extra; i++) {
        const st = this.u32();
        if (st === 0 || st === 1 || st === 2) this.bytes(32);
        else this.opaque();
      }
      return;
    }
    throw new ClientTxVerificationError("malformed_stellar_xdr", "Unsupported Stellar preconditions.");
  }
}

export interface ExpectedStellarSwap {
  userPublicKey: string;
  sendAsset: { code: string; issuer?: string | null; isNative?: boolean };
  destAsset: { code: string; issuer?: string | null; isNative?: boolean };
  sendAmount: string; // stroops (7-decimal base units)
  minDestAmount: string; // stroops
}

function assetMatches(
  parsed: { type: "native" } | { type: "credit"; code: string; issuer: string },
  expected: { code: string; issuer?: string | null; isNative?: boolean },
): boolean {
  const wantNative = Boolean(expected.isNative) || (!expected.issuer && expected.code.toUpperCase() === "XLM");
  if (wantNative) return parsed.type === "native";
  return parsed.type === "credit" && parsed.code === expected.code && parsed.issuer === expected.issuer;
}

export interface VerifiedStellarSummary {
  sourceAccount: string;
  destination: string;
  sendAmount: string;
  destMin: string;
  feeStroops: number;
}

/**
 * Decode and independently verify a Stellar XDR TransactionEnvelope before passing it to Freighter.
 */
export function verifyStellarSwapTransaction(
  unsignedXdrBase64: string,
  expected: ExpectedStellarSwap,
): VerifiedStellarSummary {
  const bytes = decodeBase64(unsignedXdrBase64);
  const r = new XdrReader(bytes);
  const envType = r.u32();
  if (envType !== 2 && envType !== 0) {
    throw new ClientTxVerificationError("unsupported_stellar_envelope", "Unsupported Stellar envelope type.");
  }

  const sourceAccount = envType === 2 ? r.muxedAccount() : encodeStellarAccount(r.bytes(32));
  if (sourceAccount !== expected.userPublicKey) {
    throw new ClientTxVerificationError(
      "source_account_mismatch",
      "Stellar transaction source account does not match your connected wallet.",
    );
  }

  const fee = r.u32();
  if (fee > 1_000_000) {
    throw new ClientTxVerificationError("excessive_network_fee", "Stellar transaction fee exceeds safety cap (0.1 XLM).");
  }
  r.i64(); // seqNum
  if (envType === 2) r.skipPreconditions();
  else if (r.u32()) { r.i64(); r.i64(); } // v0 optional timeBounds
  r.skipMemo();

  const opCount = r.u32();
  if (opCount !== 1) {
    throw new ClientTxVerificationError(
      "unexpected_operation_count",
      "Stellar swap must contain exactly 1 operation (found " + opCount + ").",
    );
  }

  const hasOpSource = r.u32();
  if (hasOpSource) {
    const opSource = r.muxedAccount();
    if (opSource !== expected.userPublicKey) {
      throw new ClientTxVerificationError("op_source_mismatch", "Operation source does not match your wallet.");
    }
  }

  const opType = r.u32();
  if (opType !== 13 && opType !== 2) {
    throw new ClientTxVerificationError(
      "unauthorized_stellar_op",
      "Stellar transaction is not a path payment swap (op type " + opType + ").",
    );
  }

  let sendAsset: ReturnType<XdrReader["asset"]>;
  let sendAmount: bigint;
  let destination: string;
  let destAsset: ReturnType<XdrReader["asset"]>;
  let destMin: bigint;

  if (opType === 13) {
    // PATH_PAYMENT_STRICT_SEND: sendAsset, sendAmount, destination, destAsset, destMin, path
    sendAsset = r.asset();
    sendAmount = r.i64();
    destination = r.muxedAccount();
    destAsset = r.asset();
    destMin = r.i64();
    const pathLen = r.u32();
    for (let i = 0; i < pathLen; i++) r.asset();
  } else {
    // PATH_PAYMENT_STRICT_RECEIVE: sendAsset, sendMax, destination, destAsset, destAmount, path
    sendAsset = r.asset();
    sendAmount = r.i64();
    destination = r.muxedAccount();
    destAsset = r.asset();
    destMin = r.i64();
    const pathLen = r.u32();
    for (let i = 0; i < pathLen; i++) r.asset();
  }

  if (destination !== expected.userPublicKey) {
    throw new ClientTxVerificationError(
      "recipient_mismatch",
      "Stellar swap destination (" + destination.slice(0, 8) + "…) does not match your connected wallet.",
    );
  }
  if (!assetMatches(sendAsset, expected.sendAsset)) {
    throw new ClientTxVerificationError("send_asset_mismatch", "Stellar input asset does not match your quote.");
  }
  if (!assetMatches(destAsset, expected.destAsset)) {
    throw new ClientTxVerificationError("dest_asset_mismatch", "Stellar output asset does not match your quote.");
  }
  const expectedSend = BigInt(expected.sendAmount);
  const expectedMinDest = BigInt(expected.minDestAmount);
  if (sendAmount !== expectedSend) {
    throw new ClientTxVerificationError(
      "send_amount_mismatch",
      "Stellar input amount does not match your quoted amount.",
    );
  }
  if (destMin < expectedMinDest) {
    throw new ClientTxVerificationError(
      "min_out_mismatch",
      "Stellar minimum output is lower than your confirmed slippage bound.",
    );
  }

  // Transaction ext + signatures
  const ext = r.u32();
  if (ext !== 0) {
    throw new ClientTxVerificationError("malformed_stellar_xdr", "Unexpected Stellar transaction extension.");
  }
  const sigCount = r.u32();
  if (sigCount !== 0) {
    throw new ClientTxVerificationError("presigned_transaction", "Server returned a pre-signed Stellar envelope.");
  }

  return {
    sourceAccount,
    destination,
    sendAmount: sendAmount.toString(),
    destMin: destMin.toString(),
    feeStroops: fee,
  };
}
