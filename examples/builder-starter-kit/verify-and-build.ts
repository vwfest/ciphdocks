// SPDX-License-Identifier: Apache-2.0
/**
 * CiphDocks 5-Minute Builder Starter Kit (Solana Devnet, Read-Only + Unsigned Tx Builder).
 *
 * Zero private keys. Zero secrets. Zero real money. Zero external npm dependencies.
 *
 * What this script does:
 *   1. Connects to Solana Devnet (https://api.devnet.solana.com) and verifies that
 *      the live CiphDocks program (8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm) is executable.
 *   2. Fetches live Auctions #3 and #4 on Devnet, decodes their on-chain state, derives and
 *      verifies their keyless 365-day TreasuryVault PDAs (500,000 tokens locked, 0 spent).
 *   3. Builds two UNSIGNED compliant 60/20/20 Solana legacy transactions using deterministic
 *      public-only placeholder keys (never reads or writes any keypair/secret):
 *        - CreateForwardLaunch (V2, tag 2) with min_raise_quote_amount graduation floor
 *        - CreateFairLaunchAtomicWithLp (V3, tag 22) with 60% public auction / 20% Raydium CPMM
 *          Auto-LP reserve / 20% 365-day keyless TreasuryVault cliff (0% TGE unlock)
 */

import {
  SOLANA_DEVNET_PROGRAM_ID,
  SOLANA_DEVNET_RPC,
  SOLANA_DEVNET_USDC_MINT,
  RAYDIUM_CPMM_DEVNET_PROGRAM_ID,
  MIN_TREASURY_CLIFF_SECS,
  associatedTokenAddress,
  auctionPda,
  buildCreateFairLaunchAtomicWithLpIx,
  buildCreateForwardLaunchIx,
  compileLegacyTransaction,
  configPda,
  decodeAuction,
  decodeConfig,
  decodeTreasuryVault,
  devnetRpc,
  encodeBase58,
  formatBaseUnits,
  fromBase64,
  lpAuthorityPda,
  lpReservePda,
  treasuryPda,
  treasuryVaultPda,
  validateFairLaunchAllocation,
} from "../../packages/web/src/solana/devnet.ts";

const LIVE_AUCTIONS = [
  {
    id: 3n,
    expectedAuctionPda: "EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s",
    expectedTreasuryPda: "9qtdXU8YLmEiLoUyte7LeWKLUBFttCBk2QemawcdEnY9",
    expectedLockedTokens: 500_000_000_000n, // 500,000 tokens (6 decimals)
  },
  {
    id: 4n,
    expectedAuctionPda: "9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW",
    expectedTreasuryPda: "DozU61aKU2xSHgxXF1bg75pjrtNzU8VmJY76Wr2G2GJk",
    expectedLockedTokens: 500_000_000_000n, // 500,000 tokens (6 decimals)
  },
] as const;

function resolveRpcUrl(): string {
  const raw = process.env.SOLANA_RPC_URL?.trim();
  if (!raw) return SOLANA_DEVNET_RPC;
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("SOLANA_RPC_URL must use https:// (or localhost for local validator).");
  }
  return parsed.toString();
}

function deterministicPlaceholderPubkey(fillByte: number): string {
  const bytes = new Uint8Array(32);
  bytes.fill(fillByte);
  return encodeBase58(bytes);
}

async function fetchAccountBytes(rpcUrl: string, pubkey: string): Promise<{
  executable: boolean;
  owner: string;
  lamports: number;
  data: Uint8Array;
}> {
  const res = await devnetRpc<{
    value: {
      executable: boolean;
      owner: string;
      lamports: number;
      data: [string, string];
    } | null;
  }>("getAccountInfo", [pubkey, { encoding: "base64", commitment: "confirmed" }], rpcUrl);

  if (!res?.value) {
    throw new Error(`Account not found on Solana Devnet: ${pubkey}`);
  }
  return {
    executable: res.value.executable,
    owner: res.value.owner,
    lamports: res.value.lamports,
    data: fromBase64(res.value.data[0]),
  };
}

async function main(): Promise<void> {
  const rpcUrl = resolveRpcUrl();
  console.log("=== CiphDocks 5-Minute Builder Starter Kit (Solana Devnet) ===");
  console.log(`RPC Endpoint        : ${rpcUrl}`);
  console.log(`CiphDocks Program ID: ${SOLANA_DEVNET_PROGRAM_ID}`);
  console.log(`Circle Devnet USDC  : ${SOLANA_DEVNET_USDC_MINT}`);
  console.log(`Raydium CPMM Devnet : ${RAYDIUM_CPMM_DEVNET_PROGRAM_ID}`);
  console.log("");

  // 1. Verify live Devnet program is executable
  const programAcct = await fetchAccountBytes(rpcUrl, SOLANA_DEVNET_PROGRAM_ID);
  if (!programAcct.executable) {
    throw new Error("CiphDocks Devnet program account is not marked executable.");
  }
  const [derivedConfigPda] = await configPda(SOLANA_DEVNET_PROGRAM_ID);
  const configAcct = await fetchAccountBytes(rpcUrl, derivedConfigPda);
  const config = decodeConfig(configAcct.data);
  console.log("[1/3] Live Devnet Program & Config Verified");
  console.log(`  Program Executable : ${programAcct.executable} (loader: ${programAcct.owner})`);
  console.log(`  Config PDA         : ${derivedConfigPda}`);
  console.log(`  Chain ID / Next ID : ${config.chainId} / next_auction_id=${config.nextId} (paused_new=${config.pausedNew})`);
  console.log("");

  // 2. Verify live Devnet Auctions #3 & #4 and their keyless 365-day TreasuryVault PDAs
  console.log("[2/3] Live Devnet Auctions #3 & #4 + Keyless 365-Day TreasuryVault Proofs");
  for (const target of LIVE_AUCTIONS) {
    const [derivedAuction] = await auctionPda(target.id, SOLANA_DEVNET_PROGRAM_ID);
    if (derivedAuction !== target.expectedAuctionPda) {
      throw new Error(`Auction #${target.id} PDA mismatch: got ${derivedAuction}`);
    }
    const auctionAcct = await fetchAccountBytes(rpcUrl, derivedAuction);
    const auction = decodeAuction(auctionAcct.data, derivedAuction);

    const [derivedTreasury] = await treasuryPda(target.id, auction.launchMint, SOLANA_DEVNET_PROGRAM_ID);
    const [derivedVault] = await treasuryVaultPda(target.id, auction.launchMint, SOLANA_DEVNET_PROGRAM_ID);
    if (derivedTreasury !== target.expectedTreasuryPda) {
      throw new Error(`TreasuryVault state PDA #${target.id} mismatch: got ${derivedTreasury}`);
    }

    const treasuryAcct = await fetchAccountBytes(rpcUrl, derivedTreasury);
    const treasury = decodeTreasuryVault(treasuryAcct.data);
    const cliffDurationSecs = treasury.cliffTs - treasury.createdAt;
    if (treasury.lockedAmount !== target.expectedLockedTokens) {
      throw new Error(`Auction #${target.id} lockedAmount mismatch: got ${treasury.lockedAmount}`);
    }
    if (treasury.totalSpent !== 0n) {
      throw new Error(`Auction #${target.id} expected 0 totalSpent, got ${treasury.totalSpent}`);
    }
    if (cliffDurationSecs < MIN_TREASURY_CLIFF_SECS) {
      throw new Error(`Auction #${target.id} cliff duration < 365 days: ${cliffDurationSecs}s`);
    }

    const unlockIso = new Date(Number(treasury.cliffTs) * 1000).toISOString();
    console.log(`  Auction #${target.id}: ${derivedAuction}`);
    console.log(`    Launch Mint      : ${auction.launchMint}`);
    console.log(`    Status / Layout  : ${auction.status} (${auctionAcct.data.length} bytes, V1/V2/V3 backward-compatible)`);
    console.log(`    TreasuryVault PDA: ${derivedTreasury} (keyless state PDA)`);
    console.log(`    Token Vault PDA  : ${derivedVault} (SPL Token escrow)`);
    console.log(`    Locked / Spent   : ${formatBaseUnits(treasury.lockedAmount, 6)} tokens locked / ${treasury.totalSpent} spent`);
    console.log(`    Hard Cliff Unlock: ${unlockIso} (${Number(cliffDurationSecs / 86_400n)} days >= 365d)`);
  }
  console.log("");

  // 3. Build UNSIGNED compliant 60/20/20 fair-launch transactions (zero private keys!)
  const nowUnix = BigInt(Math.floor(Date.now() / 1000));
  const commitDeadline = nowUnix + 3_600n; // +1h sealed commit window
  const revealDeadline = nowUnix + 7_200n; // +2h reveal window
  const cliffTs = nowUnix + MIN_TREASURY_CLIFF_SECS + 120n; // 365d + 120s buffer (0% TGE unlock)

  const totalSupply = 1_000_000_000_000n; // 1,000,000 tokens (6 decimals)
  const saleSupply = 600_000_000_000n; // 60% public sealed-bid auction (>= 20% Toly floor)
  const lpReserveAmount = 200_000_000_000n; // 20% Raydium CPMM Auto-LP reserve
  const lockedAmount = 200_000_000_000n; // 20% 365-day keyless TreasuryVault team cliff
  const maxBudget = 50_000_000_000n; // 50,000 USDC max per-bidder cap
  const minRaiseQuoteAmount = 10_000_000_000n; // 10,000 USDC graduation floor
  const lpQuoteBps = 5_000; // 50% of raised USDC paired into Raydium CPMM pool

  validateFairLaunchAllocation({
    auctionSupply: saleSupply,
    liquidityReserve: lpReserveAmount,
    lockedTreasury: lockedAmount,
    teamTgeUnlock: 0n,
    cliffSecs: MIN_TREASURY_CLIFF_SECS + 120n,
  });
  if (saleSupply + lpReserveAmount + lockedAmount !== totalSupply) {
    throw new Error("60/20/20 allocation must sum to 100% of total supply (0 unlocked creator tokens).");
  }

  // Public-only deterministic placeholder keys (zero private keys or keypair files used)
  const placeholderSeller = deterministicPlaceholderPubkey(0x11);
  const placeholderLaunchMint = deterministicPlaceholderPubkey(0x22);
  const placeholderAgentSpender = deterministicPlaceholderPubkey(0x33);
  const placeholderSellerAta = await associatedTokenAddress(placeholderSeller, placeholderLaunchMint);
  const placeholderBlockhash = encodeBase58(new Uint8Array(32).fill(0x44));
  const nextAuctionId = config.nextId;

  const ixCreateAuctionV2 = await buildCreateForwardLaunchIx({
    seller: placeholderSeller,
    auctionId: nextAuctionId,
    launchMint: placeholderLaunchMint,
    sellerLaunchAta: placeholderSellerAta,
    saleSupply,
    maxBudget,
    commitDeadline,
    revealDeadline,
    minRaiseQuoteAmount,
    programId: SOLANA_DEVNET_PROGRAM_ID,
  });

  const ixCreateAtomicWithLp = await buildCreateFairLaunchAtomicWithLpIx({
    seller: placeholderSeller,
    auctionId: nextAuctionId,
    launchMint: placeholderLaunchMint,
    sellerLaunchAta: placeholderSellerAta,
    saleSupply,
    maxBudget,
    commitDeadline,
    revealDeadline,
    lockedAmount,
    cliffTs,
    agentSpender: placeholderAgentSpender,
    epochDurationSecs: 86_400n,
    epochSpendCap: 5_000_000_000n,
    minRaiseQuoteAmount,
    lpReserveAmount,
    lpQuoteBps,
    programId: SOLANA_DEVNET_PROGRAM_ID,
  });

  const unsignedV2 = compileLegacyTransaction({
    feePayer: placeholderSeller,
    recentBlockhash: placeholderBlockhash,
    instructions: [ixCreateAuctionV2],
  });
  const unsignedAtomicLp = compileLegacyTransaction({
    feePayer: placeholderSeller,
    recentBlockhash: placeholderBlockhash,
    instructions: [ixCreateAtomicWithLp],
  });

  const [nextAuctionPda] = await auctionPda(nextAuctionId, SOLANA_DEVNET_PROGRAM_ID);
  const [nextLpReservePda] = await lpReservePda(nextAuctionId, placeholderLaunchMint, SOLANA_DEVNET_PROGRAM_ID);
  const [nextLpAuthorityPda] = await lpAuthorityPda(nextAuctionId, placeholderLaunchMint, SOLANA_DEVNET_PROGRAM_ID);

  if (ixCreateAuctionV2.data[0] !== 2 || ixCreateAuctionV2.data.length !== 41) {
    throw new Error("CreateAuctionV2 wire format verification failed.");
  }
  if (ixCreateAtomicWithLp.data[0] !== 22 || ixCreateAtomicWithLp.data.length !== 115) {
    throw new Error("CreateFairLaunchAtomicWithLp wire format verification failed.");
  }

  console.log("[3/3] Unsigned Compliant 60/20/20 Transactions Built & Verified (Zero Keys / Zero Broadcast)");
  console.log(`  Next Auction ID    : #${nextAuctionId} -> PDA ${nextAuctionPda}`);
  console.log("  Allocation Split   : 60% Public Auction / 20% Raydium LP Reserve / 20% 365-Day Cliff (0% Creator Unlocked)");
  console.log(`  Graduation Floor   : ${formatBaseUnits(minRaiseQuoteAmount, 6)} USDC (Circle Devnet USDC)`);
  const unsignedV2Bytes = fromBase64(unsignedV2);
  const unsignedAtomicLpBytes = fromBase64(unsignedAtomicLp);
  console.log(`  CreateAuctionV2    : tag=${ixCreateAuctionV2.data[0]}, payload=${ixCreateAuctionV2.data.length}B, accounts=${ixCreateAuctionV2.keys.length}, unsignedTx=${unsignedV2Bytes.length}B`);
  console.log(`    Base64 preview   : ${unsignedV2.slice(0, 64)}...`);
  console.log(`  AtomicWithLp (V3)  : tag=${ixCreateAtomicWithLp.data[0]}, payload=${ixCreateAtomicWithLp.data.length}B, accounts=${ixCreateAtomicWithLp.keys.length}, unsignedTx=${unsignedAtomicLpBytes.length}B`);
  console.log(`    LP Reserve PDA   : ${nextLpReservePda}`);
  console.log(`    LP Authority PDA : ${nextLpAuthorityPda} (keyless permanent LP-token lock)`);
  console.log(`    Base64 preview   : ${unsignedAtomicLp.slice(0, 64)}...`);
  console.log("");
  console.log("PASS: Live Devnet state verified and unsigned 60/20/20 transactions compiled cleanly.");
}

main().catch((err) => {
  console.error("Starter kit verification failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
