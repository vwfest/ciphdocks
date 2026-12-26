// SPDX-License-Identifier: Apache-2.0
import {
  SOLANA_DEVNET_PROGRAM_ID,
  SOLANA_DEVNET_RPC,
  decodeAuction,
  decodeSplTokenAccount,
  decodeTreasuryVault,
  encodeBase58,
  fromBase64,
  treasuryPda,
  treasuryVaultPda,
  type OnChainTreasuryVault,
} from "./devnet.ts";

export const RECORDED_DEPLOYMENT = {
  programId: SOLANA_DEVNET_PROGRAM_ID,
  upgradeSlot: 537435860,
  size: 220240,
  sha256: "114b484d4b4de3d97165d2802dd86b3814068f29188489c149fcbd0398677b34",
} as const;

export const SECURITY_AUCTIONS = [
  { id: 3n, address: "EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s" },
  { id: 4n, address: "9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW" },
] as const;

const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";

interface RpcAccount {
  data: [string, string];
  owner: string;
  executable?: boolean;
}

async function readAccounts(keys: string[], signal?: AbortSignal) {
  const response = await fetch(SOLANA_DEVNET_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "getMultipleAccounts",
      params: [keys, { encoding: "base64", commitment: "confirmed" }],
    }),
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error("Solana Devnet RPC returned HTTP " + response.status);
  const json = await response.json();
  const result = json?.result;
  if (json?.error || !result || !Array.isArray(result.value) || result.value.length !== keys.length || typeof result.context?.slot !== "number") {
    throw new Error("Solana Devnet RPC returned an invalid response.");
  }
  const accounts = (result.value as (RpcAccount | null)[]).map((account, i) => {
    if (!account || !account.data || account.data[1] !== "base64" || typeof account.data[0] !== "string") {
      throw new Error("Devnet account is missing or unreadable: " + keys[i]);
    }
    return { ...account, bytes: fromBase64(account.data[0]) };
  });
  return { slot: result.context.slot as number, accounts };
}

export interface LiveTreasury {
  id: bigint;
  auction: string;
  status: string;
  layoutVersion: number;
  treasury: OnChainTreasuryVault;
  vault: string;
  vaultBalance: bigint;
}

export async function fetchSecurityTreasuries(signal?: AbortSignal): Promise<{ slot: number; items: LiveTreasury[] }> {
  const first = await readAccounts(SECURITY_AUCTIONS.map((a) => a.address), signal);
  const auctions = await Promise.all(first.accounts.map(async (account, i) => {
    const target = SECURITY_AUCTIONS[i];
    if (account.owner !== SOLANA_DEVNET_PROGRAM_ID) throw new Error("Auction #" + target.id + " has an unexpected owner.");
    const auction = decodeAuction(account.bytes, target.address);
    if (auction.id !== target.id || auction.kind !== "forward_launch") throw new Error("Unexpected auction data.");
    const [[treasury], [vault]] = await Promise.all([
      treasuryPda(auction.id, auction.launchMint),
      treasuryVaultPda(auction.id, auction.launchMint),
    ]);
    return { auction, treasury, vault };
  }));
  const second = await readAccounts(auctions.flatMap((a) => [a.treasury, a.vault]), signal);
  const items = auctions.map(({ auction, treasury, vault }, i) => {
    const t = second.accounts[i * 2];
    const v = second.accounts[i * 2 + 1];
    if (t.owner !== SOLANA_DEVNET_PROGRAM_ID) throw new Error("Treasury #" + auction.id + " has an unexpected owner.");
    const decoded = decodeTreasuryVault(t.bytes, treasury);
    const token = decodeSplTokenAccount(v.bytes, v.owner);
    if (decoded.auctionId !== auction.id || decoded.mint !== auction.launchMint || token.mint !== auction.launchMint || token.owner !== treasury) {
      throw new Error("Treasury #" + auction.id + " does not match its auction.");
    }
    return {
      id: auction.id,
      auction: SECURITY_AUCTIONS[i].address,
      status: auction.status,
      layoutVersion: auction.layoutVersion,
      treasury: decoded,
      vault,
      vaultBalance: token.amount,
    };
  });
  return { slot: second.slot, items };
}

export async function fetchProgramBinaryProof(signal?: AbortSignal) {
  const first = await readAccounts([SOLANA_DEVNET_PROGRAM_ID], signal);
  const program = first.accounts[0];
  if (program.owner !== LOADER || !program.executable || program.bytes.length !== 36 ||
      new DataView(program.bytes.buffer, program.bytes.byteOffset, program.bytes.byteLength).getUint32(0, true) !== 2) {
    throw new Error("The Devnet program account could not be verified.");
  }
  const programData = encodeBase58(program.bytes.subarray(4, 36));
  const second = await readAccounts([programData], signal);
  const account = second.accounts[0];
  const data = account.bytes;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (account.owner !== LOADER || data.length <= 45 || view.getUint32(0, true) !== 3) {
    throw new Error("The Devnet program binary could not be verified.");
  }
  const binary = new Uint8Array(data.subarray(45));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", binary));
  const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  const upgradeSlot = Number(view.getBigUint64(4, true));
  return {
    programData,
    slot: second.slot,
    upgradeSlot,
    size: binary.length,
    sha256,
    matches: sha256 === RECORDED_DEPLOYMENT.sha256 && binary.length === RECORDED_DEPLOYMENT.size && upgradeSlot === RECORDED_DEPLOYMENT.upgradeSlot,
  };
}
