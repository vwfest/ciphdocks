/**
 * Browser-local sealed-bid receipt & salt storage for Solana Devnet launches.
 *
 * Plaintext bid amounts and secret salts are stored ONLY in the user's browser
 * localStorage (keyed by programId + launchPda + bidderPubkey) and exportable as a
 * local JSON backup file. They are NEVER logged and NEVER transmitted to any backend API.
 *
 * Clobber protection:
 * - Pre-broadcast receipts are written to "<primaryKey>:pending".
 * - Only after the commit transaction is broadcast to Solana Devnet is ":pending"
 *   promoted to "<primaryKey>" and removed from ":pending".
 * - An existing committed receipt at "<primaryKey>" can NEVER be silently overwritten.
 */

import {
  SOLANA_DEVNET_PROGRAM_ID,
  bytesToHex,
  computeSolanaBidCommitment,
  hexToBytes,
  isCanonicalFr,
  isValidSolanaAddress,
  U64_MAX,
} from "./devnet.ts";
import { receiptWalletMismatchMessage, shortenedWalletTag } from "./launch-ux.ts";

export interface SealedBidReceipt {
  version: 1;
  network: "solana:devnet";
  programId: string;
  auctionId: string;
  launchPda: string;
  bidder: string;
  bidAmountBaseUnits: string;
  maxBudgetBaseUnits: string;
  saltHex: string; // 64 hex chars (32 bytes big-endian canonical Fr)
  commitmentHex: string; // 0x + 64 hex chars
  commitTxSig?: string;
  savedAt: string;
  bidderShort?: string;
}

export type ReceiptStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): ReceiptStorage | null {
  return typeof window !== "undefined" ? window.localStorage : null;
}

export function receiptStorageKey(programId: string, launchPda: string, bidder: string): string {
  return "ciphdocks:solana-devnet:receipt:" + programId + ":" + launchPda + ":" + bidder;
}

export function pendingReceiptStorageKey(programId: string, launchPda: string, bidder: string): string {
  return receiptStorageKey(programId, launchPda, bidder) + ":pending";
}

function parseStoredReceipt(
  raw: string | null,
  programId: string,
  launchPda: string,
  bidder: string,
): SealedBidReceipt | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SealedBidReceipt>;
    if (
      parsed.version !== 1 ||
      parsed.network !== "solana:devnet" ||
      parsed.programId !== programId ||
      parsed.launchPda !== launchPda ||
      parsed.bidder !== bidder ||
      typeof parsed.saltHex !== "string" ||
      typeof parsed.bidAmountBaseUnits !== "string" ||
      typeof parsed.commitmentHex !== "string"
    ) {
      return null;
    }
    return parsed as SealedBidReceipt;
  } catch {
    return null;
  }
}

export function loadBidReceipt(
  programId: string,
  launchPda: string,
  bidder: string,
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): SealedBidReceipt | null {
  if (!storage) return null;
  return parseStoredReceipt(
    storage.getItem(receiptStorageKey(programId, launchPda, bidder)),
    programId,
    launchPda,
    bidder,
  );
}

export function loadPendingBidReceipt(
  programId: string,
  launchPda: string,
  bidder: string,
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): SealedBidReceipt | null {
  if (!storage) return null;
  return parseStoredReceipt(
    storage.getItem(pendingReceiptStorageKey(programId, launchPda, bidder)),
    programId,
    launchPda,
    bidder,
  );
}

/**
 * Saves a committed receipt to the primary key.
 * Refuses to silently overwrite an existing committed receipt with a different commitment
 * unless options.overwrite === true (e.g. explicit verified JSON import).
 */
export function saveBidReceipt(
  receipt: SealedBidReceipt,
  storage: Pick<Storage, "getItem" | "setItem"> | null = defaultStorage(),
  options: { overwrite?: boolean } = {},
): void {
  if (!storage) return;
  const key = receiptStorageKey(receipt.programId, receipt.launchPda, receipt.bidder);
  if (!options.overwrite) {
    const existing = parseStoredReceipt(
      storage.getItem(key),
      receipt.programId,
      receipt.launchPda,
      receipt.bidder,
    );
    if (existing && existing.commitmentHex.toLowerCase() !== receipt.commitmentHex.toLowerCase()) {
      throw new Error(
        "A committed sealed-bid receipt already exists for this wallet and launch. Refusing to overwrite your saved salt.",
      );
    }
  }
  storage.setItem(key, JSON.stringify(receipt));
}

/**
 * Writes a pre-broadcast receipt to "<primaryKey>:pending".
 * Refuses if a committed primary receipt already exists for (programId, launchPda, bidder).
 */
export function savePendingBidReceipt(
  receipt: SealedBidReceipt,
  storage: Pick<Storage, "getItem" | "setItem"> | null = defaultStorage(),
): void {
  if (!storage) return;
  const existingPrimary = loadBidReceipt(receipt.programId, receipt.launchPda, receipt.bidder, storage);
  if (existingPrimary) {
    throw new Error(
      "A committed sealed-bid receipt already exists for this wallet and launch. Refusing to overwrite your saved salt.",
    );
  }
  const key = pendingReceiptStorageKey(receipt.programId, receipt.launchPda, receipt.bidder);
  storage.setItem(key, JSON.stringify(receipt));
}

/**
 * Promotes a ":pending" receipt to the primary key once broadcast succeeds, then removes ":pending".
 */
export function promotePendingBidReceipt(
  programId: string,
  launchPda: string,
  bidder: string,
  commitTxSig: string,
  storage: ReceiptStorage | null = defaultStorage(),
): SealedBidReceipt {
  if (!storage) {
    throw new Error("Browser storage is unavailable.");
  }
  const existingPrimary = loadBidReceipt(programId, launchPda, bidder, storage);
  if (existingPrimary) {
    throw new Error(
      "A committed sealed-bid receipt already exists for this wallet and launch. Refusing to overwrite your saved salt.",
    );
  }
  const pending = loadPendingBidReceipt(programId, launchPda, bidder, storage);
  if (!pending) {
    throw new Error("No pending sealed-bid receipt found to promote.");
  }
  const promoted: SealedBidReceipt = { ...pending, commitTxSig };
  storage.setItem(receiptStorageKey(programId, launchPda, bidder), JSON.stringify(promoted));
  storage.removeItem(pendingReceiptStorageKey(programId, launchPda, bidder));
  return promoted;
}

export function clearPendingBidReceipt(
  programId: string,
  launchPda: string,
  bidder: string,
  storage: Pick<Storage, "removeItem"> | null = defaultStorage(),
): void {
  if (!storage) return;
  storage.removeItem(pendingReceiptStorageKey(programId, launchPda, bidder));
}

export function exportReceiptJson(receipt: SealedBidReceipt): string {
  return JSON.stringify(
    {
      ...receipt,
      bidderShort: receipt.bidderShort ?? shortenedWalletTag(receipt.bidder),
    },
    null,
    2,
  );
}

/**
 * Validates and cryptographically verifies an imported JSON backup receipt before accepting it.
 * Recomputes the BN254 Poseidon commitment locally to guarantee the salt + bid match commitmentHex.
 */
export async function parseAndVerifyReceiptJson(
  jsonText: string,
  expected?: { programId?: string; auctionId?: bigint; launchPda?: string; bidder?: string },
): Promise<SealedBidReceipt> {
  let raw: any;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    throw new Error("Backup file is not valid JSON.");
  }
  if (!raw || typeof raw !== "object" || raw.version !== 1 || raw.network !== "solana:devnet") {
    throw new Error("Unsupported receipt format (expected CiphDocks Solana Devnet v1 receipt).");
  }
  const programId = String(raw.programId ?? "");
  const launchPda = String(raw.launchPda ?? "");
  const bidder = String(raw.bidder ?? "");
  if (!isValidSolanaAddress(programId) || !isValidSolanaAddress(launchPda) || !isValidSolanaAddress(bidder)) {
    throw new Error("Receipt contains an invalid Solana address.");
  }
  if (expected?.programId && programId !== expected.programId) {
    throw new Error("Receipt belongs to a different Solana program ID.");
  }
  if (expected?.launchPda && launchPda !== expected.launchPda) {
    throw new Error("Receipt belongs to a different launch PDA.");
  }
  if (expected?.bidder && bidder !== expected.bidder) {
    throw new Error(receiptWalletMismatchMessage(bidder, expected.bidder));
  }
  if (!/^[0-9]+$/.test(String(raw.auctionId ?? "")) || !/^[0-9]+$/.test(String(raw.bidAmountBaseUnits ?? ""))) {
    throw new Error("Receipt contains invalid numeric fields.");
  }
  const auctionId = BigInt(raw.auctionId);
  if (expected?.auctionId !== undefined && auctionId !== expected.auctionId) {
    throw new Error("Receipt is for launch #" + auctionId + ", not launch #" + expected.auctionId + ".");
  }
  const amount = BigInt(raw.bidAmountBaseUnits);
  if (amount <= 0n || amount > U64_MAX) {
    throw new Error("Receipt bid amount is out of range.");
  }
  const saltBytes = hexToBytes(String(raw.saltHex ?? ""), 32);
  if (!isCanonicalFr(saltBytes)) {
    throw new Error("Receipt salt is not a canonical BN254 field element.");
  }
  const recomputed = await computeSolanaBidCommitment({
    programId: programId || SOLANA_DEVNET_PROGRAM_ID,
    auctionId,
    bidder,
    amount,
    salt: saltBytes,
  });
  const recomputedHex = "0x" + bytesToHex(recomputed);
  const declaredHex = String(raw.commitmentHex ?? "").toLowerCase();
  if (declaredHex !== recomputedHex.toLowerCase()) {
    throw new Error("Receipt integrity check failed: salt and bid do not match the stored commitment.");
  }
  return {
    version: 1,
    network: "solana:devnet",
    programId,
    auctionId: auctionId.toString(),
    launchPda,
    bidder,
    bidderShort: shortenedWalletTag(bidder),
    bidAmountBaseUnits: amount.toString(),
    maxBudgetBaseUnits: String(raw.maxBudgetBaseUnits ?? "0"),
    saltHex: bytesToHex(saltBytes),
    commitmentHex: recomputedHex,
    commitTxSig: typeof raw.commitTxSig === "string" ? raw.commitTxSig : undefined,
    savedAt: typeof raw.savedAt === "string" ? raw.savedAt : new Date().toISOString(),
  };
}
