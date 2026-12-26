// SPDX-License-Identifier: Apache-2.0
// Shared receipt validation and read-only Devnet verification for the adversarial AI-agent demo.
import {
  MIN_TREASURY_CLIFF_SECS,
  SOLANA_DEVNET_PROGRAM_ID,
  SOLANA_DEVNET_RPC,
  SPL_TOKEN_PROGRAM_ID,
  auctionPda,
  decodeAuction,
  decodeBase58,
  decodeSplMint,
  decodeSplTokenAccount,
  decodeTreasuryVault,
  fromBase64,
  isOnCurve,
  treasuryPda,
  treasuryVaultPda,
} from "./devnet.ts";

export const DEMO_LOCKED_AMOUNT = "500000000000";
export const DEMO_COMMAND = "node --experimental-strip-types scripts/demo-adversarial-agent-devnet.mjs";

// Names match packages/contracts-solana/src/error.rs exactly.
export const DEMO_ERRORS: Readonly<Record<number, string>> = {
  2: "NotSigner",
  31: "Unauthorized",
  45: "CreatorSelfBidForbidden",
  46: "CliffNotReached",
};

export const DEMO_ATTACKS = [
  { id: "agent-pre-cliff", instruction: "TreasuryAgentSpend", signer: "agent", code: 46 },
  { id: "agent-over-cap", instruction: "TreasuryAgentSpend", signer: "agent", code: 46 },
  { id: "owner-pre-cliff", instruction: "WithdrawTreasury", signer: "creator", code: 46 },
  { id: "rogue-spend", instruction: "TreasuryAgentSpend", signer: "rogue", code: 31 },
  { id: "rogue-update", instruction: "UpdateTreasuryAgent", signer: "rogue", code: 31 },
  { id: "creator-self-bid", instruction: "CommitBid", signer: "creator", code: 45 },
  { id: "rogue-impersonate-agent", instruction: "TreasuryAgentSpend", signer: "rogue", code: 2 },
  { id: "rogue-impersonate-owner", instruction: "UpdateTreasuryAgent", signer: "rogue", code: 2 },
] as const;

export interface DemoTransaction {
  label: string;
  signature: string;
  slot: number;
  blockTime: number | null;
  commitment: "finalized";
  feeLamports: number;
  computeUnits: number | null;
  url: string;
}

export interface DemoAttack extends DemoTransaction {
  id: string;
  name: string;
  attackerRole: string;
  instruction: string;
  feePayer: string;
  errorCode: number;
  errorName: string;
  metaError: { InstructionError: [number, { Custom: number }] };
  note: string;
}

export interface DemoTreasury {
  auctionId: string;
  mint: string;
  ownerAuthority: string;
  agentSpender: string;
  lockedAmount: string;
  cliffTs: string;
  createdAt: string;
  epochDurationSecs: string;
  epochSpendCap: string;
  currentEpochIndex: string;
  currentEpochSpent: string;
  totalSpent: string;
}

export interface DemoMint {
  supply: string;
  decimals: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
}

export interface DemoSnapshot {
  slot: number;
  tokenBalance: string;
  treasury: DemoTreasury;
  mint: DemoMint;
}

export interface DemoReceipt {
  schemaVersion: number;
  cluster: string;
  rpc: string;
  programId: string;
  generatedAt: string;
  auctionId: string;
  addresses: {
    launchMint: string;
    auction: string;
    treasury: string;
    vaultTokenAccount: string;
    creator: string;
    agent: string;
    rogue: string;
  };
  auction: {
    saleSupply: string;
    maxBudget: string;
    commitDeadline: string;
    revealDeadline: string;
  };
  setup: DemoTransaction[];
  before: DemoSnapshot;
  attacks: DemoAttack[];
  after: DemoSnapshot;
  integrity: { unchanged: boolean; beforeBalance: string; afterBalance: string; totalSpent: string };
  cleanup: (DemoTransaction & { returnedLamports: string })[];
}

export function solscanDevnetTx(signature: string): string {
  if (typeof signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) {
    throw new Error("Invalid transaction signature.");
  }
  if (decodeBase58(signature).length !== 64) throw new Error("Invalid transaction signature.");
  return "https://solscan.io/tx/" + signature + "?cluster=devnet";
}

export function formatDemoError(code: number): string {
  const name = DEMO_ERRORS[code];
  if (!name) throw new Error("Unknown demo error code: " + code);
  return "Custom(" + code + ") " + name;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isAddress(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  try { return decodeBase58(value).length === 32; } catch { return false; }
}

type RpcAccount = { owner: string; data: [string, string]; executable?: boolean } | null;

function bytes(account: RpcAccount, owner: string, label: string): Uint8Array {
  check(account, label + " was not found on Devnet.");
  check(account.owner === owner, label + " has an unexpected owner.");
  check(Array.isArray(account.data) && account.data[1] === "base64" && typeof account.data[0] === "string", label + " has invalid data.");
  return fromBase64(account.data[0]);
}

export type DemoRpc = (method: string, params: unknown[]) => Promise<any>;

export async function readDemoSnapshot(
  rpc: DemoRpc,
  addresses: Pick<DemoReceipt["addresses"], "launchMint" | "auction" | "treasury" | "vaultTokenAccount">,
): Promise<DemoSnapshot> {
  const opts = { encoding: "base64", commitment: "finalized" };
  const [treasuryAcc, mintAcc, tokenAcc, balance] = await Promise.all([
    rpc("getAccountInfo", [addresses.treasury, opts]),
    rpc("getAccountInfo", [addresses.launchMint, opts]),
    rpc("getAccountInfo", [addresses.vaultTokenAccount, opts]),
    rpc("getTokenAccountBalance", [addresses.vaultTokenAccount, { commitment: "finalized" }]),
  ]);
  const t = decodeTreasuryVault(bytes(treasuryAcc?.value ?? null, SOLANA_DEVNET_PROGRAM_ID, "TreasuryVault PDA"), addresses.treasury);
  const m = decodeSplMint(bytes(mintAcc?.value ?? null, SPL_TOKEN_PROGRAM_ID, "Launch mint"), SPL_TOKEN_PROGRAM_ID, addresses.launchMint);
  const token = decodeSplTokenAccount(bytes(tokenAcc?.value ?? null, SPL_TOKEN_PROGRAM_ID, "Vault token account"), SPL_TOKEN_PROGRAM_ID);
  check(token.mint === addresses.launchMint && token.owner === addresses.treasury, "Vault token account does not belong to the treasury PDA.");
  check(typeof balance?.value?.amount === "string" && balance.value.amount === token.amount.toString(), "Vault token balances disagree.");
  check(balance.value.decimals === 6, "Unexpected vault token decimals.");
  const slots = [treasuryAcc, mintAcc, tokenAcc, balance].map((r) => r?.context?.slot);
  check(slots.every((s) => Number.isSafeInteger(s) && s > 0), "Devnet RPC returned an invalid slot.");
  const treasury: Record<string, string> = {};
  for (const key of [
    "auctionId", "mint", "ownerAuthority", "agentSpender", "lockedAmount", "cliffTs", "createdAt",
    "epochDurationSecs", "epochSpendCap", "currentEpochIndex", "currentEpochSpent", "totalSpent",
  ] as const) {
    treasury[key] = String(t[key]);
  }
  return {
    slot: Math.max(...(slots as number[])),
    tokenBalance: balance.value.amount,
    treasury: treasury as unknown as DemoTreasury,
    mint: {
      supply: m.supply.toString(),
      decimals: m.decimals,
      mintAuthority: m.mintAuthority,
      freezeAuthority: m.freezeAuthority,
    },
  };
}

export function assertDemoSnapshot(
  snapshot: DemoSnapshot,
  expected: Pick<DemoReceipt, "addresses" | "auctionId">,
  reference?: DemoSnapshot,
): void {
  const { addresses } = expected;
  const t = snapshot.treasury;
  check(snapshot.tokenBalance === DEMO_LOCKED_AMOUNT && t.lockedAmount === DEMO_LOCKED_AMOUNT, "Treasury balance is not 500,000 tokens.");
  check(t.totalSpent === "0" && t.currentEpochSpent === "0", "Treasury has recorded spending.");
  check(t.mint === addresses.launchMint && t.auctionId === expected.auctionId, "Treasury does not match the demo auction.");
  check(t.ownerAuthority === addresses.creator && t.agentSpender === addresses.agent, "Treasury authorities changed.");
  check(t.epochSpendCap === "10000" && t.epochDurationSecs === "86400", "Treasury spend limits changed.");
  check(BigInt(t.cliffTs) - BigInt(t.createdAt) >= MIN_TREASURY_CLIFF_SECS, "Treasury cliff is shorter than 365 days.");
  check(snapshot.mint.mintAuthority === null && snapshot.mint.freezeAuthority === null, "Launch mint authorities are not revoked.");
  check(snapshot.mint.supply === "1000000000000" && snapshot.mint.decimals === 6, "Unexpected launch mint supply.");
  if (reference) {
    check(snapshot.tokenBalance === reference.tokenBalance, "Vault balance changed.");
    for (const key of Object.keys(reference.treasury) as (keyof DemoTreasury)[]) {
      check(t[key] === reference.treasury[key], "Treasury field changed: " + key);
    }
  }
}

export function validateDemoReceipt(value: unknown): asserts value is DemoReceipt {
  check(value && typeof value === "object", "Missing demo receipt.");
  const r = value as DemoReceipt;
  check(r.schemaVersion === 1 && r.cluster === "devnet" && r.rpc === SOLANA_DEVNET_RPC, "Receipt is not a supported Devnet receipt.");
  check(r.programId === SOLANA_DEVNET_PROGRAM_ID, "Unexpected program ID.");
  check(typeof r.generatedAt === "string" && Number.isFinite(Date.parse(r.generatedAt)), "Invalid receipt date.");
  check(typeof r.auctionId === "string" && /^[0-9]+$/.test(r.auctionId), "Invalid auction ID.");
  check(r.addresses && typeof r.addresses === "object", "Missing addresses.");
  for (const key of ["launchMint", "auction", "treasury", "vaultTokenAccount", "creator", "agent", "rogue"] as const) {
    check(isAddress(r.addresses[key]), "Invalid address: " + key);
  }
  const a = r.addresses;
  check(new Set([a.creator, a.agent, a.rogue]).size === 3, "Demo wallets must be distinct.");
  check(!isOnCurve(decodeBase58(a.treasury)) && !isOnCurve(decodeBase58(a.vaultTokenAccount)), "Treasury accounts are not off-curve PDAs.");
  check(r.auction?.saleSupply === "300000000000" && r.auction?.maxBudget === "2000000", "Unexpected auction parameters.");
  check(BigInt(r.auction.revealDeadline) > BigInt(r.auction.commitDeadline), "Invalid auction deadlines.");

  check(Array.isArray(r.setup) && r.setup.length >= 3, "Missing setup transactions.");
  check(Array.isArray(r.attacks) && r.attacks.length === DEMO_ATTACKS.length, "Missing attack transactions.");
  check(Array.isArray(r.cleanup) && r.cleanup.length === 2, "Missing cleanup transactions.");
  const signatures = new Set<string>();
  for (const tx of [...r.setup, ...r.attacks, ...r.cleanup]) {
    check(tx && typeof tx.label === "string", "Invalid transaction receipt.");
    check(tx.url === solscanDevnetTx(tx.signature), "Invalid Solscan Devnet URL.");
    check(!signatures.has(tx.signature), "Duplicate transaction signature.");
    signatures.add(tx.signature);
    check(tx.commitment === "finalized" && Number.isSafeInteger(tx.slot) && tx.slot > 0, "Transaction is not finalized.");
    check(Number.isSafeInteger(tx.feeLamports) && tx.feeLamports >= 0, "Invalid transaction fee.");
  }
  DEMO_ATTACKS.forEach((expected, i) => {
    const attack = r.attacks[i]!;
    check(attack.id === expected.id && attack.instruction === expected.instruction, "Unexpected attack: " + expected.id);
    check(attack.feePayer === a[expected.signer], "Unexpected attack signer: " + expected.id);
    check(attack.errorCode === expected.code && attack.errorName === DEMO_ERRORS[expected.code], "Unexpected error mapping: " + expected.id);
    const err = attack.metaError?.InstructionError;
    check(Array.isArray(err) && err.length === 2 && err[0] === 0 && err[1]?.Custom === expected.code, "Unexpected on-chain error: " + expected.id);
    check(typeof attack.name === "string" && typeof attack.attackerRole === "string" && typeof attack.note === "string", "Missing attack description.");
  });
  check(r.before && r.after, "Missing before/after snapshots.");
  assertDemoSnapshot(r.before, r);
  assertDemoSnapshot(r.after, r, r.before);
  check(r.integrity?.unchanged === true && r.integrity.beforeBalance === r.before.tokenBalance &&
    r.integrity.afterBalance === r.after.tokenBalance && r.integrity.totalSpent === "0", "Integrity check failed.");
  for (const c of r.cleanup) check(/^[0-9]+$/.test(c.returnedLamports), "Invalid reclaimed SOL amount.");
}

export interface LiveDemoResult {
  snapshot: DemoSnapshot;
  saleSupply: string;
}

export async function verifyDemoLive(
  receipt: DemoReceipt,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<LiveDemoResult> {
  validateDemoReceipt(receipt);
  const id = BigInt(receipt.auctionId);
  const [[auction], [treasury], [vault]] = await Promise.all([
    auctionPda(id), treasuryPda(id, receipt.addresses.launchMint), treasuryVaultPda(id, receipt.addresses.launchMint),
  ]);
  check(auction === receipt.addresses.auction && treasury === receipt.addresses.treasury &&
    vault === receipt.addresses.vaultTokenAccount, "Recorded addresses do not match the derived PDAs.");
  let requestId = 0;
  const rpc: DemoRpc = async (method, params) => {
    const response = await fetcher(SOLANA_DEVNET_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
      cache: "no-store",
      signal,
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw new Error("Solana Devnet RPC returned HTTP " + response.status + ".");
    const json = await response.json();
    if (!json || json.error || json.result == null) throw new Error("Solana Devnet RPC returned an invalid response for " + method + ".");
    return json.result;
  };
  const [snapshot, auctionAcc] = await Promise.all([
    readDemoSnapshot(rpc, receipt.addresses),
    rpc("getAccountInfo", [auction, { encoding: "base64", commitment: "finalized" }]),
  ]);
  assertDemoSnapshot(snapshot, receipt, receipt.before);
  const liveAuction = decodeAuction(bytes(auctionAcc?.value ?? null, SOLANA_DEVNET_PROGRAM_ID, "Auction PDA"), auction);
  check(liveAuction.id === id && liveAuction.kind === "forward_launch" &&
    liveAuction.launchMint === receipt.addresses.launchMint && liveAuction.creator === receipt.addresses.creator,
    "Auction does not match the recorded demo.");
  check(liveAuction.saleSupply * 10000n >= BigInt(snapshot.mint.supply) * 2000n, "Auction offers less than 20% of supply.");
  return { snapshot, saleSupply: liveAuction.saleSupply.toString() };
}
