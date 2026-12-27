import * as S from "../packages/web/src/solana/devnet.ts";
import "./devnet-rpc.test.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AUCTION_LEN,
  BID_LEN,
  CONFIG_LEN,
  CREDIT_LEN,
  FAIR_LAUNCH_MIN_AUCTION_BPS,
  I64_MAX,
  MIN_TREASURY_CLIFF_SECS,
  PRICE_SCALE,
  formatClearingPriceUsdc,
  ONE_YEAR_CLIFF_SECS,
  TREASURY_LEN,
  SOLANA_DEVNET_DEPLOYER,
  SOLANA_DEVNET_PROGRAM_ID,
  SOLANA_DEVNET_USDC_DECIMALS,
  SOLANA_DEVNET_USDC_MINT,
  SPL_TOKEN_2022_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TAG_AUCTION,
  TAG_BID,
  TAG_CONFIG,
  TAG_CREDIT,
  TAG_TREASURY,
  Token2022RejectedError,
  U64_MAX,
  ZERO_PUBKEY_BASE58,
  associatedTokenAddress,
  auctionPda,
  bidPda,
  buildClaimIx,
  buildClearAuctionIx,
  buildCommitBidIx,
  buildCreateAccountWithSeedIx,
  buildCreateAtaIdempotentIx,
  buildCreateForwardLaunchIx,
  buildInitializeIx,
  buildInitializeMint2Ix,
  buildMintToIx,
  buildRevealBidIx,
  buildRevokeMintAuthorityIx,
  buildSettleBidIx,
  buildCreateTreasuryVaultIx,
  buildSettleCreatorIx,
  buildTreasuryAgentSpendIx,
  buildUpdateTreasuryAgentIx,
  buildWithdrawTreasuryIx,
  canWalletBidOnLaunch,
  bytesToHex,
  compileLegacyTransaction,
  computeSolanaBidCommitment,
  configPda,
  createWithSeedAddress,
  creditPda,
  decodeAuction,
  decodeBid,
  decodeConfig,
  decodeCredit,
  decodeTreasuryVault,
  decodePubkey,
  decodeSplMint,
  deriveLaunchPhase,
  encodeBase58,
  extractVerifiedSignedTx,
  formatBaseUnits,
  fromBase64,
  generateCanonicalSalt,
  hashToField248,
  isCanonicalFr,
  isNonZeroSolanaAddress,
  isOnCurve,
  launchVaultPda,
  parseCliffDays,
  parseDecimalToBaseUnits,
  treasuryPda,
  treasuryVaultPda,
  validateFairLaunchAllocation,
  validateDeadlines,
  vaultPda,
} from "../packages/web/src/solana/devnet.ts";
import {
  clearPendingBidReceipt,
  exportReceiptJson,
  loadBidReceipt,
  loadPendingBidReceipt,
  parseAndVerifyReceiptJson,
  pendingReceiptStorageKey,
  promotePendingBidReceipt,
  receiptStorageKey,
  saveBidReceipt,
  savePendingBidReceipt,
} from "../packages/web/src/solana/receipts.ts";

// 1. Exact Rust Poseidon commitment vectors from packages/contracts-solana/tests/vectors.rs
test("browser-local Poseidon commitment matches Rust contracts-solana vectors byte-for-byte", async () => {
  const prog = new Uint8Array(32).fill(7);
  const bidder = new Uint8Array(32).fill(9);
  const progBinding = await hashToField248(new TextEncoder().encode("ciphdocks-solana-program-v1"), prog);
  const bidderBinding = await hashToField248(new TextEncoder().encode("ciphdocks-solana-bidder-v1"), bidder);
  assert.equal(
    progBinding.toString(),
    "148808769708353825542025248353270669193266659866425356641315011971975663447",
  );
  assert.equal(
    bidderBinding.toString(),
    "317387491278429216198130219424519284290648827318093500526558772407850133911",
  );

  const salt = new Uint8Array(32);
  new DataView(salt.buffer).setBigUint64(24, 12345n, false);

  const commitment = await computeSolanaBidCommitment({
    programId: encodeBase58(prog),
    auctionId: 1n,
    bidder: encodeBase58(bidder),
    amount: 25_000_000n,
    salt,
  });
  const commitmentBig = BigInt("0x" + bytesToHex(commitment));
  assert.equal(
    commitmentBig.toString(),
    "21822530871292826150048902830250668363214231284177415351035542288538544692271",
  );
});

// 2. Ed25519 isOnCurve & deterministic PDA derivations
test("PDA derivations are off-curve, deterministic, and match canonical bumps", async () => {
  // Known Ed25519 user/program pubkeys are on-curve
  assert.equal(isOnCurve(decodePubkey(SOLANA_DEVNET_DEPLOYER)), true);
  assert.equal(isOnCurve(decodePubkey(SOLANA_DEVNET_PROGRAM_ID)), true);

  const [cfg, cfgBump] = await configPda();
  const [auc, aucBump] = await auctionPda(1n);
  const [vlt, vltBump] = await vaultPda(1n);
  const [lvlt, lvltBump] = await launchVaultPda(1n);
  const [bid, bidBump] = await bidPda(1n, SOLANA_DEVNET_DEPLOYER);
  const [crd, crdBump] = await creditPda(1n, SOLANA_DEVNET_DEPLOYER, SOLANA_DEVNET_USDC_MINT);
  const ata = await associatedTokenAddress(SOLANA_DEVNET_DEPLOYER, SOLANA_DEVNET_USDC_MINT);

  // Exact vectors verified against official solana-cli find-program-derived-address & spl-token address
  assert.equal(cfg, "3kFt3EvKk3Pnnh4GtbJ5q9HYEFtGDwyp9pVvh49BTFHE");
  assert.equal(auc, "EkZ1yGT7HM7WEe8Nd64NBZwhANTxH58DPQEKvaUVM8zD");
  assert.equal(vlt, "7rryhsMQP92ngp5CaBCr21V5BcNFR7xPZ1trqt1TEiid");
  assert.equal(lvlt, "9wuHvsEJbUVC1j55W1Rdz6kyaLVHZJ5FeE8jjB7qJCM5");
  assert.equal(ata, "aBjrDNJJJJr65MD3WvB3vQjg7FviYKXGrxem4jcQqHn");

  for (const addr of [cfg, auc, vlt, lvlt, bid, crd, ata]) {
    assert.equal(isOnCurve(decodePubkey(addr)), false, `PDA ${addr} must be off-curve`);
  }
  for (const b of [cfgBump, aucBump, vltBump, lvltBump, bidBump, crdBump]) {
    assert.ok(b >= 0 && b <= 255);
  }
  // Determinism check
  const [cfg2, cfgBump2] = await configPda();
  assert.equal(cfg, cfg2);
  assert.equal(cfgBump, cfgBump2);

  // CreateAccountWithSeed address derivation
  const seeded = await createWithSeedAddress(SOLANA_DEVNET_DEPLOYER, "cd-0123456789abcdef", SPL_TOKEN_PROGRAM_ID);
  assert.equal(decodePubkey(seeded).length, 32);
  await assert.rejects(() => createWithSeedAddress(SOLANA_DEVNET_DEPLOYER, "", SPL_TOKEN_PROGRAM_ID));
  await assert.rejects(() => createWithSeedAddress(SOLANA_DEVNET_DEPLOYER, "x".repeat(33), SPL_TOKEN_PROGRAM_ID));
});

// 3. Account binary decoders match codec.rs byte-for-byte
test("Config, Auction, Bid, and Credit binary decoders match Rust codec.rs layouts", () => {
  // Config (83 bytes)
  const cfgBuf = new Uint8Array(CONFIG_LEN);
  const cfgDv = new DataView(cfgBuf.buffer);
  cfgBuf[0] = TAG_CONFIG;
  cfgBuf[1] = 254;
  cfgBuf.set(decodePubkey(SOLANA_DEVNET_DEPLOYER), 2);
  cfgBuf.set(decodePubkey(SOLANA_DEVNET_USDC_MINT), 34);
  cfgDv.setBigUint64(66, 900n, true);
  cfgDv.setBigUint64(74, 7n, true);
  cfgBuf[82] = 0;
  const cfg = decodeConfig(cfgBuf);
  assert.equal(cfg.bump, 254);
  assert.equal(cfg.pauseAuthority, SOLANA_DEVNET_DEPLOYER);
  assert.equal(cfg.usdcMint, SOLANA_DEVNET_USDC_MINT);
  assert.equal(cfg.chainId, 900n);
  assert.equal(cfg.nextId, 7n);
  assert.equal(cfg.pausedNew, false);
  assert.throws(() => decodeConfig(cfgBuf.slice(0, 82)));

  // Auction (2235 bytes)
  const aucBuf = new Uint8Array(AUCTION_LEN);
  const aucDv = new DataView(aucBuf.buffer);
  aucBuf[0] = TAG_AUCTION;
  aucDv.setBigUint64(1, 3n, true);
  aucBuf[9] = 0; // ForwardLaunch
  aucBuf[10] = 1; // Cleared
  aucBuf.set(decodePubkey(SOLANA_DEVNET_DEPLOYER), 11);
  aucBuf.set(decodePubkey(SOLANA_DEVNET_PROGRAM_ID), 43);
  aucDv.setBigUint64(75, 50_000_000n, true);
  aucDv.setBigUint64(83, 1_000_000_000n, true);
  aucDv.setBigInt64(91, 1_700_000_100n, true);
  aucDv.setBigInt64(99, 1_700_000_200n, true);
  aucDv.setBigInt64(107, 1_700_086_600n, true);
  aucDv.setBigUint64(115, 250_000n, true);
  aucDv.setBigUint64(123, 40_000_000n, true);
  aucDv.setBigUint64(131, 160n, true);
  aucBuf[179] = 253;
  aucBuf[180] = 252;
  aucDv.setUint32(181, 1, true);
  aucBuf[185] = 0;
  aucBuf[186] = 1;
  aucBuf.set(decodePubkey(SOLANA_DEVNET_DEPLOYER), 187);
  const auc = decodeAuction(aucBuf, "TestAuctionPda");
  assert.equal(auc.id, 3n);
  assert.equal(auc.kind, "forward_launch");
  assert.equal(auc.status, "cleared");
  assert.equal(auc.maxBudget, 50_000_000n);
  assert.equal(auc.saleSupply, 1_000_000_000n);
  assert.equal(auc.clearingPrice, 250_000n);
  assert.equal(auc.bidders.length, 1);
  assert.equal(auc.bidders[0], SOLANA_DEVNET_DEPLOYER);

  // Bid (108 bytes)
  const bidBuf = new Uint8Array(BID_LEN);
  const bidDv = new DataView(bidBuf.buffer);
  bidBuf[0] = TAG_BID;
  bidDv.setBigUint64(1, 3n, true);
  bidBuf.set(decodePubkey(SOLANA_DEVNET_DEPLOYER), 9);
  bidBuf.fill(0x11, 41, 73);
  bidDv.setBigUint64(73, 50_000_000n, true);
  bidBuf[81] = 1;
  bidDv.setBigUint64(82, 250_000n, true);
  bidDv.setBigUint64(90, 200n, true);
  bidDv.setBigUint64(98, 50_000_000n, true);
  bidBuf[106] = 0;
  bidBuf[107] = 250;
  const bid = decodeBid(bidBuf, "TestBidPda");
  assert.equal(bid.auctionId, 3n);
  assert.equal(bid.revealed, true);
  assert.equal(bid.allocation, 200n);
  assert.equal(bid.settled, false);

  // Credit (82 bytes)
  const crdBuf = new Uint8Array(CREDIT_LEN);
  const crdDv = new DataView(crdBuf.buffer);
  crdBuf[0] = TAG_CREDIT;
  crdDv.setBigUint64(1, 3n, true);
  crdBuf.set(decodePubkey(SOLANA_DEVNET_DEPLOYER), 9);
  crdBuf.set(decodePubkey(SOLANA_DEVNET_USDC_MINT), 41);
  crdDv.setBigUint64(73, 10_000_000n, true);
  crdBuf[81] = 249;
  const crd = decodeCredit(crdBuf, "TestCreditPda");
  assert.equal(crd.amount, 10_000_000n);
  assert.equal(crd.mint, SOLANA_DEVNET_USDC_MINT);
});

// 4. Token-2022 & non-SPL mint rejection
test("Token-2022 mints and non-SPL accounts are cleanly rejected", () => {
  const validMintBytes = new Uint8Array(82);
  new DataView(validMintBytes.buffer).setBigUint64(36, 1_000_000_000n, true);
  validMintBytes[44] = 6; // decimals
  validMintBytes[45] = 1; // is_initialized

  const ok = decodeSplMint(validMintBytes, SPL_TOKEN_PROGRAM_ID, "ValidMint111");
  assert.equal(ok.decimals, 6);
  assert.equal(ok.supply, 1_000_000_000n);

  // Token-2022 MUST throw Token2022RejectedError with actionable message
  assert.throws(
    () => decodeSplMint(validMintBytes, SPL_TOKEN_2022_PROGRAM_ID, "T22Mint111"),
    (err) => err instanceof Token2022RejectedError && /Token-2022/i.test(err.message),
  );

  // Non-SPL owner (e.g. System Program) rejected
  assert.throws(() => decodeSplMint(validMintBytes, SYSTEM_PROGRAM_ID, "SysAcc111"), /Not a valid standard SPL Token mint/);

  // Uninitialized mint rejected
  const uninit = validMintBytes.slice();
  uninit[45] = 0;
  assert.throws(() => decodeSplMint(uninit, SPL_TOKEN_PROGRAM_ID, "Uninit111"), /not an initialized/);
});

// 5. Integer-only BigInt decimal conversion (zero float precision bugs)
test("parseDecimalToBaseUnits and formatBaseUnits are exact with zero float rounding", () => {
  assert.equal(parseDecimalToBaseUnits("0.000001", 6), 1n);
  assert.equal(parseDecimalToBaseUnits("250.5", 6), 250_500_000n);
  assert.equal(parseDecimalToBaseUnits("1,000,000", 9), 1_000_000_000_000_000n);
  assert.equal(parseDecimalToBaseUnits("18446744073709551615", 0), U64_MAX);
  assert.equal(parseDecimalToBaseUnits("18446744073709.551615", 6), U64_MAX);

  // Overflow beyond u64::MAX must throw
  assert.throws(() => parseDecimalToBaseUnits("18446744073709551616", 0), /u64 maximum/);
  // Excess decimals must throw
  assert.throws(() => parseDecimalToBaseUnits("1.0000001", 6), /Too many decimal places/);
  // Negative, radix-prefixed, or non-decimal strings must throw (escaped decimal dot regression)
  assert.throws(() => parseDecimalToBaseUnits("-5", 6), /valid non-negative decimal/i);
  for (const bad of ["0x10", "0b101", "0o77", "1a2", "1e6", "abc"]) {
    assert.throws(
      () => parseDecimalToBaseUnits(bad, 6),
      /valid non-negative decimal/i,
      `Expected "${bad}" to be rejected`,
    );
  }
  assert.throws(() => parseDecimalToBaseUnits("1", 10), /between 0 and 9/);

  assert.equal(formatBaseUnits(1n, 6), "0.000001");
  assert.equal(formatBaseUnits(250_500_000n, 6), "250.5");
  assert.equal(formatBaseUnits(U64_MAX, 6), "18,446,744,073,709.551615");
});

// 6. Deadline validation & phase transitions
test("deadline validation and auction phase transitions enforce strict ordering", () => {
  assert.equal(validateDeadlines(1000n, 1000n, 2000n).ok, false);
  assert.equal(validateDeadlines(1000n, 999n, 2000n).ok, false);
  assert.equal(validateDeadlines(1000n, 1500n, 1500n).ok, false);
  assert.equal(validateDeadlines(1000n, 1500n, 1400n).ok, false);
  assert.equal(validateDeadlines(1000n, 1500n, 2000n).ok, true);

  assert.equal(deriveLaunchPhase("open", 1500n, 2000n, 1000n), "commit_open");
  assert.equal(deriveLaunchPhase("open", 1500n, 2000n, 1500n), "reveal_open");
  assert.equal(deriveLaunchPhase("open", 1500n, 2000n, 1999n), "reveal_open");
  assert.equal(deriveLaunchPhase("open", 1500n, 2000n, 2000n), "ready_to_clear");
  assert.equal(deriveLaunchPhase("cleared", 1500n, 2000n, 1000n), "cleared");
  assert.equal(deriveLaunchPhase("cancelled", 1500n, 2000n, 1000n), "cancelled");
});

// 7. Instruction builders & legacy transaction compiler
test("instruction builders and legacy transaction compiler match Rust processor.rs", async () => {
  const seller = SOLANA_DEVNET_DEPLOYER;
  const fakeMint = encodeBase58(new Uint8Array(32).fill(42));
  const sellerAta = await associatedTokenAddress(seller, fakeMint);
  const bidderUsdcAta = await associatedTokenAddress(seller, SOLANA_DEVNET_USDC_MINT);

  const initIx = await buildInitializeIx({ payer: seller });
  assert.equal(initIx.data.length, 33);
  assert.equal(initIx.data[0], 0);
  assert.equal(initIx.keys.length, 5);

  const createIx = await buildCreateForwardLaunchIx({
    seller,
    auctionId: 1n,
    launchMint: fakeMint,
    sellerLaunchAta: sellerAta,
    saleSupply: 1_000_000n,
    maxBudget: 50_000_000n,
    commitDeadline: 1_800_000_100n,
    revealDeadline: 1_800_000_200n,
  });
  assert.equal(createIx.data.length, 33);
  assert.equal(createIx.data[0], 2);
  assert.equal(createIx.keys.length, 10);
  assert.equal(createIx.keys[5].isWritable, true); // seller_launch_ata must be writable for SPL transfer

  // Cannot launch Devnet USDC as its own sale token
  await assert.rejects(() =>
    buildCreateForwardLaunchIx({
      seller,
      auctionId: 1n,
      launchMint: SOLANA_DEVNET_USDC_MINT,
      sellerLaunchAta: bidderUsdcAta,
      saleSupply: 1000n,
      maxBudget: 1000n,
      commitDeadline: 2000n,
      revealDeadline: 3000n,
    }),
  );

  const salt = generateCanonicalSalt();
  assert.equal(isCanonicalFr(salt), true);
  const commitment = await computeSolanaBidCommitment({
    auctionId: 1n,
    bidder: seller,
    amount: 400_000n,
    salt,
  });
  const commitIx = await buildCommitBidIx({
    bidder: seller,
    auctionId: 1n,
    commitment,
    bidderUsdcAta,
  });
  assert.equal(commitIx.data.length, 41);
  assert.equal(commitIx.data[0], 4);
  assert.equal(commitIx.keys.length, 9);

  const revealIx = await buildRevealBidIx({ bidder: seller, auctionId: 1n, amount: 400_000n, salt });
  assert.equal(revealIx.data.length, 49);
  assert.equal(revealIx.data[0], 5);
  assert.equal(revealIx.keys.length, 4);

  const clearIx = await buildClearAuctionIx({
    caller: seller,
    auctionId: 1n,
    biddersInCommitOrder: [seller],
  });
  assert.equal(clearIx.data.length, 9);
  assert.equal(clearIx.data[0], 6);
  assert.equal(clearIx.keys.length, 6);
  assert.equal(clearIx.keys[5].isWritable, true);

  const settleBidIx = await buildSettleBidIx({ bidder: seller, auctionId: 1n, launchMint: fakeMint });
  assert.equal(settleBidIx.data[0], 8);
  assert.equal(settleBidIx.keys.length, 7);

  const settleCreatorIx = await buildSettleCreatorIx({ creator: seller, auctionId: 1n, launchMint: fakeMint });
  assert.equal(settleCreatorIx.data[0], 16);
  assert.equal(settleCreatorIx.keys.length, 6);

  const claimUsdcIx = await buildClaimIx({
    owner: seller,
    auctionId: 1n,
    mint: SOLANA_DEVNET_USDC_MINT,
    destinationAta: bidderUsdcAta,
  });
  assert.equal(claimUsdcIx.data[0], 9);
  assert.equal(claimUsdcIx.keys[4].isWritable, true); // vault writable for USDC claim
  assert.equal(claimUsdcIx.keys[5].isWritable, false);

  const claimLaunchIx = await buildClaimIx({
    owner: seller,
    auctionId: 1n,
    mint: fakeMint,
    destinationAta: sellerAta,
  });
  assert.equal(claimLaunchIx.keys[4].isWritable, false);
  assert.equal(claimLaunchIx.keys[5].isWritable, true); // launch_vault writable for launch token claim

  // Compile a multi-instruction Mint-New-SPL transaction
  const mintIxs = [
    buildCreateAccountWithSeedIx({
      payer: seller,
      newAccount: fakeMint,
      base: seller,
      seed: "cd-0011223344556677",
      lamports: 1_461_600n,
      space: 82n,
      owner: SPL_TOKEN_PROGRAM_ID,
    }),
    buildInitializeMint2Ix({ mint: fakeMint, decimals: 6, mintAuthority: seller }),
    buildCreateAtaIdempotentIx({ payer: seller, owner: seller, mint: fakeMint, ata: sellerAta }),
    buildMintToIx({ mint: fakeMint, destination: sellerAta, authority: seller, amount: 1_000_000_000n }),
  ];
  const blockhash = encodeBase58(new Uint8Array(32).fill(5));
  const b64 = compileLegacyTransaction({ feePayer: seller, recentBlockhash: blockhash, instructions: mintIxs });
  const raw = fromBase64(b64);
  assert.equal(raw[0], 1); // 1 signature slot
  assert.equal(raw[65], 1); // numRequiredSignatures = 1
  // Fee payer must be account key 0 (bytes 69..101)
  assert.equal(encodeBase58(raw.subarray(69, 101)), seller);
});

// 8. Receipt storage, JSON backup export/import round-trip, tamper rejection
test("sealed-bid receipt export/import verifies Poseidon commitment and rejects tampering", async () => {
  const bidder = SOLANA_DEVNET_DEPLOYER;
  const [launchPdaAddr] = await auctionPda(4n);
  const salt = generateCanonicalSalt();
  const amount = 250_000n;
  const commitment = await computeSolanaBidCommitment({
    auctionId: 4n,
    bidder,
    amount,
    salt,
  });

  const receipt = {
    version: 1,
    network: "solana:devnet",
    programId: SOLANA_DEVNET_PROGRAM_ID,
    auctionId: "4",
    launchPda: launchPdaAddr,
    bidder,
    bidAmountBaseUnits: amount.toString(),
    maxBudgetBaseUnits: "50000000",
    saltHex: bytesToHex(salt),
    commitmentHex: "0x" + bytesToHex(commitment),
    savedAt: "2026-12-26T16:00:00.000Z",
  };

  // Mock localStorage
  const store = new Map();
  const storage = {
    setItem: (k, v) => store.set(k, v),
    getItem: (k) => store.get(k) ?? null,
  };
  saveBidReceipt(receipt, storage);
  assert.ok(store.has(receiptStorageKey(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder)));
  const loaded = loadBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage);
  assert.deepEqual(loaded, receipt);

  // Export & import round-trip
  const json = exportReceiptJson(receipt);
  const imported = await parseAndVerifyReceiptJson(json, {
    programId: SOLANA_DEVNET_PROGRAM_ID,
    auctionId: 4n,
    launchPda: launchPdaAddr,
    bidder,
  });
  assert.equal(imported.saltHex, receipt.saltHex);
  assert.equal(imported.commitmentHex, receipt.commitmentHex);

  // Tampered bid amount must fail cryptographic integrity check
  const tampered = JSON.stringify({ ...receipt, bidAmountBaseUnits: "250001" });
  await assert.rejects(
    () => parseAndVerifyReceiptJson(tampered, { auctionId: 4n, bidder }),
    /integrity check failed/i,
  );

  // Wrong bidder must fail
  await assert.rejects(
    () => parseAndVerifyReceiptJson(json, { bidder: SOLANA_DEVNET_PROGRAM_ID }),
    /different bidder wallet/i,
  );
});

// 9. Privacy & hygiene static audit: plaintext bid/salt never hit backend routes or logs
test("Solana Devnet launchpad client never sends bids/salts to backend APIs or logs them", () => {
  const files = [
    "packages/web/src/solana/devnet.ts",
    "packages/web/src/solana/receipts.ts",
    "packages/web/src/components/ForwardLaunchPanel.tsx",
  ];
  for (const rel of files) {
    const src = readFileSync(new URL("../" + rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /\/api\//, `${rel} must not call CiphDocks backend /api/ routes`);
    assert.doesNotMatch(src, /console\.(log|info|debug|warn|error)/, `${rel} must not log sensitive state`);
    assert.doesNotMatch(src, /pump\.fun|cdock|vwfest|mobsters/i, `${rel} must not contain forbidden references`);
  }
});

// 10. Regression (Fix #2): :pending receipt -> promote flow & salt clobber protection
test("pending receipt lifecycle promotes on broadcast and never clobbers an existing committed salt", () => {
  const bidder = SOLANA_DEVNET_DEPLOYER;
  const launchPdaAddr = "EkZ1yGT7HM7WEe8Nd64NBZwhANTxH58DPQEKvaUVM8zD";
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };

  const receipt1 = {
    version: 1,
    network: "solana:devnet",
    programId: SOLANA_DEVNET_PROGRAM_ID,
    auctionId: "1",
    launchPda: launchPdaAddr,
    bidder,
    bidAmountBaseUnits: "400000",
    maxBudgetBaseUnits: "50000000",
    saltHex: "11".repeat(32),
    commitmentHex: "0x" + "22".repeat(32),
    savedAt: "2026-12-26T16:20:00.000Z",
  };

  // Pre-broadcast writes only to :pending, leaving primary empty
  savePendingBidReceipt(receipt1, storage);
  assert.equal(loadBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage), null);
  assert.deepEqual(loadPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage), receipt1);
  assert.ok(store.has(pendingReceiptStorageKey(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder)));

  // Wallet rejection / pre-broadcast failure clears :pending cleanly
  clearPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage);
  assert.equal(loadPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage), null);

  // Re-save :pending and promote after broadcast
  savePendingBidReceipt(receipt1, storage);
  const promoted = promotePendingBidReceipt(
    SOLANA_DEVNET_PROGRAM_ID,
    launchPdaAddr,
    bidder,
    "5MockDevnetSig111",
    storage,
  );
  assert.equal(promoted.commitTxSig, "5MockDevnetSig111");
  assert.equal(loadPendingBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage), null);
  assert.equal(
    loadBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage)?.commitTxSig,
    "5MockDevnetSig111",
  );

  // Attempt to overwrite committed receipt with a different salt MUST throw
  const receipt2 = { ...receipt1, saltHex: "33".repeat(32), commitmentHex: "0x" + "44".repeat(32) };
  assert.throws(() => savePendingBidReceipt(receipt2, storage), /Refusing to overwrite/i);
  assert.throws(() => saveBidReceipt(receipt2, storage), /Refusing to overwrite/i);
  // Original salt remains intact
  assert.equal(
    loadBidReceipt(SOLANA_DEVNET_PROGRAM_ID, launchPdaAddr, bidder, storage)?.saltHex,
    "11".repeat(32),
  );
});

// 11. Regression (Fix #3): SPL Token SetAuthority(MintTokens, None) instruction layout
test("buildRevokeMintAuthorityIx encodes exact SPL Token SetAuthority(MintTokens, None)", () => {
  const mint = encodeBase58(new Uint8Array(32).fill(42));
  const authority = SOLANA_DEVNET_DEPLOYER;
  const ix = buildRevokeMintAuthorityIx({ mint, currentAuthority: authority });
  assert.equal(ix.programId, SPL_TOKEN_PROGRAM_ID);
  assert.deepEqual(Array.from(ix.data), [6, 0, 0]);
  assert.equal(ix.keys.length, 2);
  assert.deepEqual(ix.keys[0], { pubkey: mint, isSigner: false, isWritable: true });
  assert.deepEqual(ix.keys[1], { pubkey: authority, isSigner: true, isWritable: false });
});

// 12. Regression (Fix #5): extractVerifiedSignedTx enforces bytes[0] === 1 signature-count header
test("extractVerifiedSignedTx rejects forged signature-count headers (bytes[0] !== 1)", () => {
  const seller = SOLANA_DEVNET_DEPLOYER;
  const mint = encodeBase58(new Uint8Array(32).fill(42));
  const ix = buildRevokeMintAuthorityIx({ mint, currentAuthority: seller });
  const blockhash = encodeBase58(new Uint8Array(32).fill(5));
  const unsignedBase64 = compileLegacyTransaction({
    feePayer: seller,
    recentBlockhash: blockhash,
    instructions: [ix],
  });

  // Valid signed bytes (bytes[0] === 1, non-zero 64-byte sig, identical message)
  const valid = fromBase64(unsignedBase64);
  valid.fill(0xab, 1, 65);
  assert.equal(extractVerifiedSignedTx(valid, unsignedBase64)[0], 1);

  // Forged bytes[0] !== 1 MUST be rejected
  for (const badCount of [0, 2, 128, 255]) {
    const forged = valid.slice();
    forged[0] = badCount;
    assert.throws(
      () => extractVerifiedSignedTx(forged, unsignedBase64),
      /invalid signature-count header/i,
      `Expected bytes[0]=${badCount} to be rejected`,
    );
  }
});

test("TreasuryVault PDA derivations and 171-byte binary codec match Rust codec.rs byte-for-byte", async () => {
  const auctionId = 7n;
  const mintBytes = new Uint8Array(32).fill(50);
  const ownerBytes = new Uint8Array(32).fill(10);
  const agentBytes = new Uint8Array(32).fill(20);
  const mint = encodeBase58(mintBytes);
  const owner = encodeBase58(ownerBytes);
  const agent = encodeBase58(agentBytes);

  const [trAddr, trBump] = await treasuryPda(auctionId, mint, SOLANA_DEVNET_PROGRAM_ID);
  const [tvAddr, tvBump] = await treasuryVaultPda(auctionId, mint, SOLANA_DEVNET_PROGRAM_ID);
  assert.equal(isOnCurve(decodePubkey(trAddr)), false);
  assert.equal(isOnCurve(decodePubkey(tvAddr)), false);
  assert.notEqual(trAddr, tvAddr);

  const buf = new Uint8Array(TREASURY_LEN);
  const dv = new DataView(buf.buffer);
  buf[0] = TAG_TREASURY;
  dv.setBigUint64(1, auctionId, true);
  buf.set(mintBytes, 9);
  buf.set(ownerBytes, 41);
  buf.set(agentBytes, 73);
  dv.setBigUint64(105, 800_000n, true);
  dv.setBigInt64(113, 1_767_225_600n, true);
  dv.setBigInt64(121, 1_735_689_600n, true);
  dv.setBigInt64(129, 86_400n, true);
  dv.setBigUint64(137, 50_000n, true);
  dv.setBigUint64(145, 2n, true);
  dv.setBigUint64(153, 12_500n, true);
  dv.setBigUint64(161, 112_500n, true);
  buf[169] = trBump;
  buf[170] = tvBump;

  const decoded = decodeTreasuryVault(buf, trAddr);
  assert.equal(decoded.address, trAddr);
  assert.equal(decoded.auctionId, 7n);
  assert.equal(decoded.mint, mint);
  assert.equal(decoded.ownerAuthority, owner);
  assert.equal(decoded.agentSpender, agent);
  assert.equal(decoded.lockedAmount, 800_000n);
  assert.equal(decoded.cliffTs, 1_767_225_600n);
  assert.equal(decoded.createdAt, 1_735_689_600n);
  assert.equal(decoded.epochDurationSecs, 86_400n);
  assert.equal(decoded.epochSpendCap, 50_000n);
  assert.equal(decoded.currentEpochIndex, 2n);
  assert.equal(decoded.currentEpochSpent, 12_500n);
  assert.equal(decoded.totalSpent, 112_500n);
  assert.equal(decoded.bump, trBump);
  assert.equal(decoded.vaultBump, tvBump);

  // Wrong tag or truncated buffer must throw
  assert.throws(() => decodeTreasuryVault(buf.subarray(0, TREASURY_LEN - 1)), /Invalid TreasuryVault/);
  const badTag = buf.slice();
  badTag[0] = TAG_CREDIT;
  assert.throws(() => decodeTreasuryVault(badTag), /Invalid TreasuryVault/);
});

test("TreasuryVault instruction builders (tags 17..20) encode exact little-endian layouts and reject invalid bounds", async () => {
  const owner = encodeBase58(new Uint8Array(32).fill(10));
  const agent = encodeBase58(new Uint8Array(32).fill(20));
  const mint = encodeBase58(new Uint8Array(32).fill(50));
  const ata = encodeBase58(new Uint8Array(32).fill(60));
  const dest = encodeBase58(new Uint8Array(32).fill(70));

  const createIx = await buildCreateTreasuryVaultIx({
    ownerAuthority: owner,
    auctionId: 1n,
    mint,
    ownerTokenAta: ata,
    lockedAmount: 800_000n,
    cliffTs: 1_800_000_000n,
    agentSpender: agent,
    epochDurationSecs: 86_400n,
    epochSpendCap: 50_000n,
  });
  // tag(1) + auction_id(8) + locked_amount(8) + cliff_ts(8) + agent_spender(32) + epoch_duration(8) + epoch_cap(8) = 73
  assert.equal(createIx.data.length, 73);
  assert.equal(createIx.data[0], 17);
  const [expectedCfg] = await configPda(SOLANA_DEVNET_PROGRAM_ID);
  assert.equal(createIx.keys.length, 9);
  assert.equal(createIx.keys[1].pubkey, expectedCfg);
  assert.equal(createIx.keys[7].pubkey, SPL_TOKEN_PROGRAM_ID);
  assert.equal(createIx.keys[8].pubkey, SYSTEM_PROGRAM_ID);

  const spendIx = await buildTreasuryAgentSpendIx({
    agentSpender: agent,
    auctionId: 1n,
    mint,
    destination: dest,
    amount: 25_000n,
  });
  assert.equal(spendIx.data.length, 17);
  assert.equal(spendIx.data[0], 18);
  assert.equal(spendIx.keys.length, 6);
  assert.equal(spendIx.keys[0].isSigner, true);

  const withdrawIx = await buildWithdrawTreasuryIx({
    ownerAuthority: owner,
    auctionId: 1n,
    mint,
    destination: ata,
    amount: 100_000n,
  });
  assert.equal(withdrawIx.data.length, 17);
  assert.equal(withdrawIx.data[0], 19);

  const updateIx = await buildUpdateTreasuryAgentIx({
    ownerAuthority: owner,
    auctionId: 1n,
    mint,
    newAgentSpender: agent,
    newEpochSpendCap: 75_000n,
  });
  assert.equal(updateIx.data.length, 49);
  assert.equal(updateIx.data[0], 20);

  // Adversarial bounds checks
  await assert.rejects(
    buildCreateTreasuryVaultIx({
      ownerAuthority: owner,
      auctionId: 1n,
      mint,
      ownerTokenAta: ata,
      lockedAmount: 0n,
      cliffTs: 1_800_000_000n,
      agentSpender: agent,
      epochDurationSecs: 86_400n,
      epochSpendCap: 50_000n,
    }),
    /lockedAmount/,
  );
  await assert.rejects(
    buildTreasuryAgentSpendIx({
      agentSpender: agent,
      auctionId: 1n,
      mint,
      destination: dest,
      amount: U64_MAX + 1n,
    }),
    /u64::MAX/,
  );
});

test("Fair-launch allocation validator enforces >=20% auction share, 0% TGE team unlock, and 1-year cliff preset", () => {
  assert.equal(FAIR_LAUNCH_MIN_AUCTION_BPS, 2_000n);
  assert.equal(ONE_YEAR_CLIFF_SECS, 31_536_000n);

  // Exact 20% auction + 80% locked treasury passes
  const ok = validateFairLaunchAllocation({
    auctionSupply: 200_000n,
    liquidityReserve: 0n,
    lockedTreasury: 800_000n,
    teamTgeUnlock: 0n,
    cliffSecs: ONE_YEAR_CLIFF_SECS,
  });
  assert.equal(ok.auctionBps, 2_000n);
  assert.equal(ok.lockedTreasuryBps, 8_000n);
  assert.equal(ok.teamTgeUnlockBps, 0n);

  // 19.99% auction rejected
  assert.throws(
    () =>
      validateFairLaunchAllocation({
        auctionSupply: 199_999n,
        lockedTreasury: 800_001n,
        teamTgeUnlock: 0n,
        cliffSecs: ONE_YEAR_CLIFF_SECS,
      }),
    /at least 20%/i,
  );

  // Non-zero TGE team unlock rejected
  assert.throws(
    () =>
      validateFairLaunchAllocation({
        auctionSupply: 500_000n,
        lockedTreasury: 400_000n,
        teamTgeUnlock: 1n,
        cliffSecs: ONE_YEAR_CLIFF_SECS,
      }),
    /0% team\/investor unlock at TGE/i,
  );

  // Negative cliff rejected
  assert.throws(
    () =>
      validateFairLaunchAllocation({
        auctionSupply: 500_000n,
        lockedTreasury: 500_000n,
        teamTgeUnlock: 0n,
        cliffSecs: -1n,
      }),
    /Cliff duration/i,
  );
});

test("decodeSplMint accurately detects mint authority revoked vs active and rejects invalid options", () => {
  const revoked = new Uint8Array(82);
  const dv0 = new DataView(revoked.buffer);
  dv0.setUint32(0, 0, true); // mintAuthorityOption = None (revoked)
  dv0.setBigUint64(36, 1_000_000_000_000n, true);
  revoked[44] = 6;
  revoked[45] = 1;
  const info0 = decodeSplMint(revoked, SPL_TOKEN_PROGRAM_ID, "MintRevoked11111111111111111111111111111111");
  assert.equal(info0.mintAuthority, null);
  assert.equal(info0.mintAuthorityRevoked, true);

  const authBytes = new Uint8Array(32).fill(9);
  const active = revoked.slice();
  const dv1 = new DataView(active.buffer);
  dv1.setUint32(0, 1, true); // mintAuthorityOption = Some
  active.set(authBytes, 4);
  const info1 = decodeSplMint(active, SPL_TOKEN_PROGRAM_ID, "MintActive111111111111111111111111111111111");
  assert.equal(info1.mintAuthority, encodeBase58(authBytes));
  assert.equal(info1.mintAuthorityRevoked, false);

  const corrupt = revoked.slice();
  new DataView(corrupt.buffer).setUint32(0, 2, true);
  assert.throws(() => decodeSplMint(corrupt, SPL_TOKEN_PROGRAM_ID), /mintAuthorityOption/);
});

test("canWalletBidOnLaunch blocks creator self-bidding and disconnected wallets", () => {
  const creator = encodeBase58(new Uint8Array(32).fill(10));
  const bidder = encodeBase58(new Uint8Array(32).fill(11));

  const disconnected = canWalletBidOnLaunch(null, creator);
  assert.equal(disconnected.allowed, false);

  const selfBid = canWalletBidOnLaunch(creator, creator);
  assert.equal(selfBid.allowed, false);
  assert.match(selfBid.reason ?? "", /CreatorSelfBidForbidden/);

  const ok = canWalletBidOnLaunch(bidder, creator);
  assert.equal(ok.allowed, true);
});

test("TS bounds checks reject I64_MAX overflow, zero agentSpender, NaN/non-positive cliff days, and <365d cliff floor", async () => {
  const owner = encodeBase58(new Uint8Array(32).fill(10));
  const agent = encodeBase58(new Uint8Array(32).fill(20));
  const mint = encodeBase58(new Uint8Array(32).fill(50));
  const ata = encodeBase58(new Uint8Array(32).fill(60));

  assert.equal(MIN_TREASURY_CLIFF_SECS, 365n * 86_400n);
  assert.equal(PRICE_SCALE, 1_000_000_000n);
  assert.equal(formatClearingPriceUsdc(5_000n, 6), "0.000005");
  assert.equal(isNonZeroSolanaAddress(ZERO_PUBKEY_BASE58), false);
  assert.equal(isNonZeroSolanaAddress(agent), true);

  // cliffTs > I64_MAX rejected
  await assert.rejects(
    buildCreateTreasuryVaultIx({
      ownerAuthority: owner,
      auctionId: 1n,
      mint,
      ownerTokenAta: ata,
      lockedAmount: 800_000n,
      cliffTs: I64_MAX + 1n,
      agentSpender: agent,
      epochDurationSecs: 86_400n,
      epochSpendCap: 50_000n,
    }),
    /i64::MAX/,
  );

  // epochDurationSecs > I64_MAX rejected
  await assert.rejects(
    buildCreateTreasuryVaultIx({
      ownerAuthority: owner,
      auctionId: 1n,
      mint,
      ownerTokenAta: ata,
      lockedAmount: 800_000n,
      cliffTs: 1_800_000_000n,
      agentSpender: agent,
      epochDurationSecs: I64_MAX + 1n,
      epochSpendCap: 50_000n,
    }),
    /i64::MAX/,
  );

  // Zero pubkey agentSpender rejected in both create & update
  await assert.rejects(
    buildCreateTreasuryVaultIx({
      ownerAuthority: owner,
      auctionId: 1n,
      mint,
      ownerTokenAta: ata,
      lockedAmount: 800_000n,
      cliffTs: 1_800_000_000n,
      agentSpender: ZERO_PUBKEY_BASE58,
      epochDurationSecs: 86_400n,
      epochSpendCap: 50_000n,
    }),
    /non-zero 32-byte Solana pubkey/,
  );
  await assert.rejects(
    buildUpdateTreasuryAgentIx({
      ownerAuthority: owner,
      auctionId: 1n,
      mint,
      newAgentSpender: ZERO_PUBKEY_BASE58,
      newEpochSpendCap: 50_000n,
    }),
    /non-zero 32-byte Solana pubkey/,
  );

  // parseCliffDays rejects NaN, negative, zero, decimals, non-numeric
  for (const bad of ["", "NaN", "Infinity", "-30", "0", "30.5", "30d"]) {
    assert.throws(() => parseCliffDays(bad));
  }
  assert.equal(parseCliffDays("365"), 365n);

  // < 365-day cliff rejected when lockedTreasury > 0
  assert.throws(
    () =>
      validateFairLaunchAllocation({
        auctionSupply: 200_000n,
        lockedTreasury: 800_000n,
        teamTgeUnlock: 0n,
        cliffSecs: MIN_TREASURY_CLIFF_SECS - 1n,
      }),
    /minimum 365-day hard cliff/i,
  );
});

test("decodeSplMint parses freezeAuthority and freezeAuthorityRevoked accurately", () => {
  const revoked = new Uint8Array(82);
  new DataView(revoked.buffer).setBigUint64(36, 1_000_000_000_000n, true);
  revoked[44] = 6;
  revoked[45] = 1;
  const infoRevoked = decodeSplMint(revoked, SPL_TOKEN_PROGRAM_ID, "MintRevoked");
  assert.equal(infoRevoked.mintAuthorityRevoked, true);
  assert.equal(infoRevoked.freezeAuthorityRevoked, true);
  assert.equal(infoRevoked.freezeAuthority, null);

  const active = new Uint8Array(revoked);
  new DataView(active.buffer).setUint32(46, 1, true);
  active.fill(7, 50, 82);
  const infoActive = decodeSplMint(active, SPL_TOKEN_PROGRAM_ID, "MintActiveFreeze");
  assert.equal(infoActive.freezeAuthorityRevoked, false);
  assert.equal(infoActive.freezeAuthority, encodeBase58(new Uint8Array(32).fill(7)));
});

test("buildCreateFairLaunchAtomicIx encodes tag 21 (97 bytes, 12 accounts) and enforces input guards", async () => {
  const seller = "9GCMaBsQDQSMoYwDAnVH3ccAspuEkT8DPHfVS7iUGb33";
  const agent = "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm";
  const launchMint = "So11111111111111111111111111111111111111112";
  const sellerAta = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

  const ix = await S.buildCreateFairLaunchAtomicIx({
    seller,
    auctionId: 7n,
    launchMint,
    sellerLaunchAta: sellerAta,
    saleSupply: 300_000_000_000n,
    maxBudget: 50_000_000n,
    commitDeadline: 1_800_000_000n,
    revealDeadline: 1_800_003_600n,
    lockedAmount: 700_000_000_000n,
    cliffTs: 1_831_536_000n,
    agentSpender: agent,
    epochDurationSecs: 86_400n,
    epochSpendCap: 10_000_000_000n,
  });

  assert.equal(ix.programId, S.SOLANA_DEVNET_PROGRAM_ID);
  assert.equal(ix.keys.length, 12);
  assert.equal(ix.keys[0].pubkey, seller);
  assert.equal(ix.keys[0].isSigner, true);
  assert.equal(ix.keys[0].isWritable, true);
  assert.equal(ix.keys[8].pubkey, launchMint);
  assert.equal(ix.keys[9].pubkey, S.SOLANA_DEVNET_USDC_MINT);
  assert.equal(ix.keys[10].pubkey, S.SPL_TOKEN_PROGRAM_ID);
  assert.equal(ix.keys[11].pubkey, S.SYSTEM_PROGRAM_ID);
  assert.equal(ix.data.length, 97);
  assert.equal(ix.data[0], 21);

  const dv = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  assert.equal(dv.getBigUint64(1, true), 300_000_000_000n);
  assert.equal(dv.getBigUint64(9, true), 50_000_000n);
  assert.equal(dv.getBigInt64(17, true), 1_800_000_000n);
  assert.equal(dv.getBigInt64(25, true), 1_800_003_600n);
  assert.equal(dv.getBigUint64(33, true), 700_000_000_000n);
  assert.equal(dv.getBigInt64(41, true), 1_831_536_000n);
  assert.equal(S.encodeBase58(ix.data.subarray(49, 81)), agent);
  assert.equal(dv.getBigInt64(81, true), 86_400n);
  assert.equal(dv.getBigUint64(89, true), 10_000_000_000n);

  // Rejects USDC as launch mint, zero lockedAmount, and zero agentSpender
  await assert.rejects(
    () =>
      S.buildCreateFairLaunchAtomicIx({
        seller,
        auctionId: 7n,
        launchMint: S.SOLANA_DEVNET_USDC_MINT,
        sellerLaunchAta: sellerAta,
        saleSupply: 300_000n,
        maxBudget: 1_000_000n,
        commitDeadline: 1_800_000_000n,
        revealDeadline: 1_800_003_600n,
        lockedAmount: 700_000n,
        cliffTs: 1_831_536_000n,
        agentSpender: agent,
        epochDurationSecs: 86_400n,
        epochSpendCap: 10_000n,
      }),
    /Devnet USDC/,
  );
  await assert.rejects(
    () =>
      S.buildCreateFairLaunchAtomicIx({
        seller,
        auctionId: 7n,
        launchMint,
        sellerLaunchAta: sellerAta,
        saleSupply: 300_000n,
        maxBudget: 1_000_000n,
        commitDeadline: 1_800_000_000n,
        revealDeadline: 1_800_003_600n,
        lockedAmount: 0n,
        cliffTs: 1_831_536_000n,
        agentSpender: agent,
        epochDurationSecs: 86_400n,
        epochSpendCap: 10_000n,
      }),
    /lockedAmount/,
  );
  await assert.rejects(
    () =>
      S.buildCreateFairLaunchAtomicIx({
        seller,
        auctionId: 7n,
        launchMint,
        sellerLaunchAta: sellerAta,
        saleSupply: 300_000n,
        maxBudget: 1_000_000n,
        commitDeadline: 1_800_000_000n,
        revealDeadline: 1_800_003_600n,
        lockedAmount: 700_000n,
        cliffTs: 1_831_536_000n,
        agentSpender: S.ZERO_PUBKEY_BASE58,
        epochDurationSecs: 86_400n,
        epochSpendCap: 10_000n,
      }),
    /agentSpender/,
  );

  // ComputeBudget helper
  const cuIx = S.buildSetComputeUnitLimitIx(300_000);
  assert.equal(cuIx.programId, S.COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(cuIx.keys.length, 0);
  assert.equal(cuIx.data.length, 5);
  assert.equal(cuIx.data[0], 2);
  assert.equal(new DataView(cuIx.data.buffer).getUint32(1, true), 300_000);
  assert.throws(() => S.buildSetComputeUnitLimitIx(0), RangeError);
  assert.throws(() => S.buildSetComputeUnitLimitIx(1_500_000), RangeError);
});

test("formatClearingPriceUsdc handles 0..18 decimals and extreme u64 values with zero overflow or zero-truncation", () => {
  // Zero price
  for (let dec = 0; dec <= 18; dec++) {
    assert.equal(S.formatClearingPriceUsdc(0n, dec), "0");
  }

  // Non-zero tiny price (1n) must NEVER truncate to "0" across 0..18 decimals
  assert.equal(S.formatClearingPriceUsdc(1n, 0), "0.000000000000001");
  assert.equal(S.formatClearingPriceUsdc(1n, 5), "0.0000000001");
  assert.equal(S.formatClearingPriceUsdc(1n, 6), "0.000000001");
  assert.equal(S.formatClearingPriceUsdc(1n, 9), "0.000001");
  assert.equal(S.formatClearingPriceUsdc(1n, 15), "1");
  assert.equal(S.formatClearingPriceUsdc(1n, 18), "1,000");
  for (let dec = 0; dec <= 18; dec++) {
    assert.notEqual(S.formatClearingPriceUsdc(1n, dec), "0", "non-zero price truncated to 0 at decimals=" + dec);
  }

  // Standard 6-decimal and 9-decimal prices
  assert.equal(S.formatClearingPriceUsdc(1_000_000_000n, 6), "1");
  assert.equal(S.formatClearingPriceUsdc(1_250_000_000n, 6), "1.25");
  assert.equal(S.formatClearingPriceUsdc(1_000_000_000n, 9), "1,000");

  // Extreme u64::MAX values across 0, 6, 9, 15, 18 decimals (zero overflow)
  assert.equal(S.formatClearingPriceUsdc(S.U64_MAX, 0), "18,446.744073709551615");
  assert.equal(S.formatClearingPriceUsdc(S.U64_MAX, 6), "18,446,744,073.709551615");
  assert.equal(S.formatClearingPriceUsdc(S.U64_MAX, 9), "18,446,744,073,709.551615");
  assert.equal(S.formatClearingPriceUsdc(S.U64_MAX, 15), "18,446,744,073,709,551,615");
  assert.equal(S.formatClearingPriceUsdc(S.U64_MAX, 18), "18,446,744,073,709,551,615,000");

  // Out-of-range / invalid decimals rejected cleanly
  assert.throws(() => S.formatClearingPriceUsdc(1n, -1), RangeError);
  assert.throws(() => S.formatClearingPriceUsdc(1n, 19), RangeError);
  assert.throws(() => S.formatClearingPriceUsdc(1n, 1.5), RangeError);
  assert.throws(() => S.formatClearingPriceUsdc(1n, Number.NaN), RangeError);
  assert.throws(() => S.formatBaseUnits(1n, -1), RangeError);
});

test("SOLANA_PROGRAM_ERRORS matches error.rs 1-to-1 for Custom(1)..Custom(58) and formats plain-English copy", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const errRs = fs.readFileSync(
    path.resolve(process.cwd(), "packages/contracts-solana/src/error.rs"),
    "utf8",
  );
  const matches = [...errRs.matchAll(/^\s+([A-Z][A-Za-z0-9]+)\s*=\s*(\d+),$/gm)];
  assert.equal(matches.length, 58, "Expected 58 error variants in error.rs");
  assert.equal(Object.keys(S.SOLANA_PROGRAM_ERRORS).length, 58);

  for (const [, variant, codeStr] of matches) {
    const code = Number(codeStr);
    const entry = S.SOLANA_PROGRAM_ERRORS[code];
    assert.ok(entry, "Missing TS error entry for Custom(" + code + ") " + variant);
    assert.equal(entry.code, code);
    assert.equal(entry.name, variant);
    assert.ok(entry.message.length >= 15, "Plain-English copy too short for Custom(" + code + ")");
  }

  // Specific parsing tests for JSON, decimal, and hex Solana error formats
  assert.equal(S.parseSolanaCustomErrorCode('{"InstructionError":[0,{"Custom":53}]}'), 53);
  assert.equal(S.parseSolanaCustomErrorCode("Transaction failed: custom program error: 0x35"), 53);
  assert.equal(S.parseSolanaCustomErrorCode("Custom(54) FullSupplyNotLocked"), 54);
  assert.equal(S.parseSolanaCustomErrorCode("custom program error: 0x36"), 54);

  const formatted53 = S.formatSolanaProgramError('{"InstructionError":[0,{"Custom":53}]}');
  assert.match(formatted53, /FreezeAuthorityNotRevoked/);
  assert.match(formatted53, /Custom\(53\)/);
  assert.match(formatted53, /freeze authority/i);

  const formatted54 = S.formatSolanaProgramError("custom program error: 0x36");
  assert.match(formatted54, /FullSupplyNotLocked/);
  assert.match(formatted54, /Custom\(54\)/);
  assert.match(formatted54, /100% of non-auction supply/i);
});

test("describeTreasuryStatus returns clean plain-English copy for missing, locked, and post-cliff treasuries", () => {
  const missing = S.describeTreasuryStatus(null, 1_800_000_000n);
  assert.equal(missing.state, "missing");
  assert.equal(missing.badgeTone, "warn");
  assert.equal(missing.badgeLabel, "No On-Chain Treasury Lock");
  assert.match(missing.summary, /No on-chain TreasuryVault PDA exists/i);

  const fakeTreasury = {
    address: "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm",
    auctionId: 1n,
    mint: "So11111111111111111111111111111111111111112",
    ownerAuthority: "9GCMaBsQDQSMoYwDAnVH3ccAspuEkT8DPHfVS7iUGb33",
    agentSpender: "9GCMaBsQDQSMoYwDAnVH3ccAspuEkT8DPHfVS7iUGb33",
    lockedAmount: 700_000n,
    cliffTs: 1_900_000_000n,
    createdAt: 1_800_000_000n,
    epochDurationSecs: 86_400n,
    epochSpendCap: 10_000n,
    currentEpochIndex: 0n,
    currentEpochSpent: 0n,
    totalSpent: 0n,
    bump: 255,
    vaultBump: 254,
  };
  const locked = S.describeTreasuryStatus(fakeTreasury, 1_850_000_000n);
  assert.equal(locked.state, "locked_pre_cliff");
  assert.equal(locked.badgeTone, "ok");

  const postCliff = S.describeTreasuryStatus(fakeTreasury, 1_900_000_000n);
  assert.equal(postCliff.state, "post_cliff_capped");
  assert.equal(postCliff.badgeTone, "ok");
});

test("computeSubmissionCliffTs uses max(localNow, chainNow) + buffer so 365d launches survive signing delay", () => {
  const localNow = 1_800_000_000n;

  // 1. Default 365-day launch with null chainNow falls back to localNow + 120s buffer
  const fallback = S.computeSubmissionCliffTs(365n, localNow, null);
  assert.equal(fallback, localNow + S.MIN_TREASURY_CLIFF_SECS + 120n);
  // Even after a 90s wallet-signing delay, cliffTs >= executionNow + MIN_TREASURY_CLIFF_SECS
  assert.ok(fallback >= localNow + 90n + S.MIN_TREASURY_CLIFF_SECS);

  // 2. Faster Devnet chain clock (ahead by 45s) dominates localNow
  const fasterChain = localNow + 45n;
  const fromChain = S.computeSubmissionCliffTs(365n, localNow, fasterChain);
  assert.equal(fromChain, fasterChain + S.MIN_TREASURY_CLIFF_SECS + 120n);
  assert.ok(fromChain >= fasterChain + 120n + S.MIN_TREASURY_CLIFF_SECS);

  // 3. Slower Devnet chain clock (behind by 30s) uses localNow
  const slowerChain = localNow - 30n;
  const fromLocal = S.computeSubmissionCliffTs(365n, localNow, slowerChain);
  assert.equal(fromLocal, localNow + S.MIN_TREASURY_CLIFF_SECS + 120n);

  // 4. Undefined chainNow and custom buffer work cleanly; invalid inputs throw
  assert.equal(S.computeSubmissionCliffTs(730n, localNow, undefined, 300n), localNow + 730n * 86_400n + 300n);
  assert.throws(() => S.computeSubmissionCliffTs(0n, localNow, null), /greater than zero/);
  assert.throws(() => S.computeSubmissionCliffTs(365n, -1n, null), /negative/);
  assert.throws(() => S.computeSubmissionCliffTs(365n, localNow, null, -5n), /negative/);
});

import {
  computeCliffCountdown,
  devnetExplorerAccountUrl,
  solscanDevnetAccountUrl,
} from "../packages/web/src/solana/cliff-badge.ts";

test("decodeAuction supports both V1 (2235 bytes) and V2 (2243 bytes) layouts with minRaiseQuoteAmount", () => {
  const v1 = new Uint8Array(S.AUCTION_LEN);
  v1[0] = S.TAG_AUCTION;
  const dv1 = new DataView(v1.buffer);
  dv1.setBigUint64(1, 3n, true);
  v1[9] = 0; // forward_launch
  v1[10] = 1; // cleared
  const decodedV1 = S.decodeAuction(v1, "EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s");
  assert.equal(decodedV1.id, 3n);
  assert.equal(decodedV1.layoutVersion, 1);
  assert.equal(decodedV1.minRaiseQuoteAmount, 0n);

  const v2 = new Uint8Array(S.AUCTION_LEN_V2);
  v2.set(v1, 0);
  const dv2 = new DataView(v2.buffer);
  dv2.setBigUint64(S.AUCTION_LEN, 250_000_000n, true);
  const decodedV2 = S.decodeAuction(v2, "AuctionV2Addr");
  assert.equal(decodedV2.id, 3n);
  assert.equal(decodedV2.layoutVersion, 2);
  assert.equal(decodedV2.minRaiseQuoteAmount, 250_000_000n);

  assert.throws(() => S.decodeAuction(new Uint8Array(S.AUCTION_LEN + 4)), /Invalid Auction/);
});

test("buildCreateFairLaunchAtomicIx and buildCreateForwardLaunchIx encode optional V2 minRaiseQuoteAmount", async () => {
  const seller = S.SOLANA_DEVNET_DEPLOYER;
  const agent = S.SOLANA_DEVNET_PROGRAM_ID;
  const launchMint = S.SPL_TOKEN_PROGRAM_ID;
  const ata = S.ASSOCIATED_TOKEN_PROGRAM_ID;

  const atomicV2 = await S.buildCreateFairLaunchAtomicIx({
    seller,
    auctionId: 9n,
    launchMint,
    sellerLaunchAta: ata,
    saleSupply: 300_000n,
    maxBudget: 100_000n,
    commitDeadline: 1_800_000_100n,
    revealDeadline: 1_800_000_200n,
    lockedAmount: 700_000n,
    cliffTs: 1_831_536_200n,
    agentSpender: agent,
    epochDurationSecs: 86_400n,
    epochSpendCap: 10_000n,
    minRaiseQuoteAmount: 500_000n,
  });
  assert.equal(atomicV2.data.length, 105);
  assert.equal(atomicV2.data[0], 21);
  const dvAtomic = new DataView(atomicV2.data.buffer, atomicV2.data.byteOffset, atomicV2.data.byteLength);
  assert.equal(dvAtomic.getBigUint64(97, true), 500_000n);

  const fwdV2 = await S.buildCreateForwardLaunchIx({
    seller,
    auctionId: 9n,
    launchMint,
    sellerLaunchAta: ata,
    saleSupply: 300_000n,
    maxBudget: 100_000n,
    commitDeadline: 1_800_000_100n,
    revealDeadline: 1_800_000_200n,
    minRaiseQuoteAmount: 750_000n,
  });
  assert.equal(fwdV2.data.length, 41);
  assert.equal(fwdV2.data[0], 2);
  const dvFwd = new DataView(fwdV2.data.buffer, fwdV2.data.byteOffset, fwdV2.data.byteLength);
  assert.equal(dvFwd.getBigUint64(33, true), 750_000n);

  await assert.rejects(
    () =>
      S.buildCreateFairLaunchAtomicIx({
        seller,
        auctionId: 9n,
        launchMint,
        sellerLaunchAta: ata,
        saleSupply: 300_000n,
        maxBudget: 100_000n,
        commitDeadline: 1_800_000_100n,
        revealDeadline: 1_800_000_200n,
        lockedAmount: 700_000n,
        cliffTs: 1_831_536_200n,
        agentSpender: agent,
        epochDurationSecs: 86_400n,
        epochSpendCap: 10_000n,
        minRaiseQuoteAmount: -1n,
      }),
    /minRaiseQuoteAmount/,
  );
});

test("buildSettleBidIx and buildClaimIx support permissionless third-party payer/caller while keeping bidder PDAs", async () => {
  const bidder = S.SOLANA_DEVNET_DEPLOYER;
  const crank = S.SOLANA_DEVNET_PROGRAM_ID;
  const launchMint = S.SPL_TOKEN_PROGRAM_ID;
  const bidderAta = S.ASSOCIATED_TOKEN_PROGRAM_ID;

  const selfSettle = await S.buildSettleBidIx({ bidder, auctionId: 5n, launchMint });
  const pushSettle = await S.buildSettleBidIx({ bidder, payer: crank, auctionId: 5n, launchMint });
  assert.equal(pushSettle.keys[0].pubkey, crank);
  assert.equal(pushSettle.keys[0].isSigner, true);
  assert.equal(pushSettle.keys[0].isWritable, true);
  // Bid & Credit PDAs remain strictly bound to bidder, identical to self-service settle.
  assert.equal(pushSettle.keys[3].pubkey, selfSettle.keys[3].pubkey);
  assert.equal(pushSettle.keys[4].pubkey, selfSettle.keys[4].pubkey);
  assert.equal(pushSettle.keys[5].pubkey, selfSettle.keys[5].pubkey);

  const selfClaim = await S.buildClaimIx({
    owner: bidder,
    auctionId: 5n,
    mint: S.SOLANA_DEVNET_USDC_MINT,
    destinationAta: bidderAta,
  });
  const pushClaim = await S.buildClaimIx({
    owner: bidder,
    caller: crank,
    auctionId: 5n,
    mint: S.SOLANA_DEVNET_USDC_MINT,
    destinationAta: bidderAta,
  });
  assert.equal(pushClaim.keys[0].pubkey, crank);
  assert.equal(pushClaim.keys[0].isSigner, true);
  assert.equal(pushClaim.keys[3].pubkey, selfClaim.keys[3].pubkey);
  assert.equal(pushClaim.keys[6].pubkey, bidderAta);
});

test("computeFairLaunchAllocation enforces >=20% auction share and cleanly reserves future LP allocation", () => {
  const standard = S.computeFairLaunchAllocation({ mintSupply: 1_000_000n, saleSupply: 300_000n });
  assert.equal(standard.auctionSupply, 300_000n);
  assert.equal(standard.lockedTreasurySupply, 700_000n);
  assert.equal(standard.lpReserveSupply, 0n);
  assert.equal(standard.auctionShareBps, 3_000n);

  const withLp = S.computeFairLaunchAllocation({
    mintSupply: 1_000_000n,
    saleSupply: 250_000n,
    lpReserveSupply: 150_000n,
  });
  assert.equal(withLp.lockedTreasurySupply, 600_000n);
  assert.equal(withLp.lpReserveSupply, 150_000n);

  assert.throws(
    () => S.computeFairLaunchAllocation({ mintSupply: 1_000_000n, saleSupply: 199_999n }),
    /at least 20%/,
  );
  assert.throws(
    () =>
      S.computeFairLaunchAllocation({
        mintSupply: 1_000_000n,
        saleSupply: 500_000n,
        lpReserveSupply: 500_000n,
      }),
    /greater than 0/,
  );
});

test("computeCliffCountdown produces strictly read-only pre-cliff, post-cliff, and spent verification states", () => {
  const cliffTs = 1_800_000_000n;
  const nowPre = cliffTs - (365n * 86_400n + 3n * 3_600n + 15n * 60n + 42n);
  const pre = computeCliffCountdown({
    cliffTs,
    nowUnixSecs: nowPre,
    totalSpent: 0n,
    lockedAmount: 500_000_000_000n,
    liveVaultBalance: 500_000_000_000n,
    decimals: 6,
  });
  assert.equal(pre.isLocked, true);
  assert.equal(pre.days, 365);
  assert.equal(pre.hours, 3);
  assert.equal(pre.minutes, 15);
  assert.equal(pre.seconds, 42);
  assert.equal(pre.countdownLabel, "365d 03h 15m remaining");
  assert.equal(pre.zeroSpentVerified, true);
  assert.equal(pre.spentStatusLabel, "0 spent on-chain · Immutable 365-day cliff");
  assert.equal(pre.lockedDisplay, "500,000");
  assert.ok(pre.unlockUtc.endsWith(" UTC"));

  const postUnspent = computeCliffCountdown({
    cliffTs,
    nowUnixSecs: cliffTs,
    totalSpent: 0n,
    lockedAmount: 500_000_000_000n,
    decimals: 6,
  });
  assert.equal(postUnspent.isLocked, false);
  assert.equal(postUnspent.remainingSecs, 0n);
  assert.equal(postUnspent.countdownLabel, "Cliff reached (unlocked)");
  assert.equal(postUnspent.zeroSpentVerified, true);
  assert.equal(postUnspent.spentStatusLabel, "0 spent on-chain");

  const postSpent = computeCliffCountdown({
    cliffTs,
    nowUnixSecs: cliffTs + 1000n,
    totalSpent: 1_500_000n,
    lockedAmount: 500_000_000_000n,
    decimals: 6,
  });
  assert.equal(postSpent.zeroSpentVerified, false);
  assert.equal(postSpent.spentStatusLabel, "1.5 tokens spent post-cliff");

  assert.equal(
    devnetExplorerAccountUrl("9qtdExamplePda"),
    "https://explorer.solana.com/address/9qtdExamplePda?cluster=devnet",
  );
  assert.equal(
    solscanDevnetAccountUrl("9qtdExamplePda"),
    "https://solscan.io/account/9qtdExamplePda?cluster=devnet",
  );
});


test("Raydium CPMM Devnet constants and sha256('global:initialize')[0..8] discriminator", async () => {
  const { createHash } = await import("node:crypto");
  assert.equal(S.RAYDIUM_CPMM_DEVNET_PROGRAM_ID, "CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW");
  assert.equal(S.RAYDIUM_CPMM_DEVNET_AMM_CONFIG, "9zSzfkYy6awexsHvmggeH36pfVUdDGyCcwmjT3AQPBj6");
  assert.equal(S.RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE, "G11FKBRaAkHAKuLCgLM6K6NUc9rTjPAznRCjZifrTQe2");
  const expectedDisc = new Uint8Array(createHash("sha256").update("global:initialize").digest().subarray(0, 8));
  assert.deepEqual(Array.from(S.RAYDIUM_CPMM_INIT_DISCRIMINATOR), Array.from(expectedDisc));
  assert.deepEqual(Array.from(S.RAYDIUM_CPMM_INIT_DISCRIMINATOR), [175, 175, 109, 31, 13, 152, 155, 237]);
});

test("SOLANA_PROGRAM_ERRORS includes Raydium Auto-LP error codes 55..58", () => {
  assert.equal(S.SOLANA_PROGRAM_ERRORS[55].name, "InvalidRaydiumProgram");
  assert.equal(S.SOLANA_PROGRAM_ERRORS[56].name, "LpAlreadySeeded");
  assert.equal(S.SOLANA_PROGRAM_ERRORS[57].name, "InvalidLpRecipient");
  assert.equal(S.SOLANA_PROGRAM_ERRORS[58].name, "InvalidLpConfig");
  assert.match(S.formatSolanaProgramError({ InstructionError: [0, { Custom: 55 }] }), /Raydium CPMM Devnet/i);
  assert.match(S.formatSolanaProgramError({ InstructionError: [0, { Custom: 57 }] }), /lp_authority PDA/i);
});

test("sortRaydiumTokenPair orders lexicographically by 32-byte pubkey and computeLpUsdcAmount matches on-chain floor", () => {
  const mintLow = S.encodeBase58(new Uint8Array(32).fill(1));
  const mintHigh = S.encodeBase58(new Uint8Array(32).fill(255));
  const p1 = S.sortRaydiumTokenPair(mintLow, mintHigh);
  assert.equal(p1.token0Mint, mintLow);
  assert.equal(p1.token1Mint, mintHigh);
  assert.equal(p1.aIsToken0, true);
  const p2 = S.sortRaydiumTokenPair(mintHigh, mintLow);
  assert.equal(p2.token0Mint, mintLow);
  assert.equal(p2.token1Mint, mintHigh);
  assert.equal(p2.aIsToken0, false);
  assert.throws(() => S.sortRaydiumTokenPair(mintLow, mintLow), /distinct/i);

  assert.equal(S.computeLpUsdcAmount(80_000_000n, 5_000), 40_000_000n);
  assert.equal(S.computeLpUsdcAmount(99_999n, 3_333), 33_329n);
  assert.equal(S.computeLpUsdcAmount(50_000n, 0), 0n);
  assert.throws(() => S.computeLpUsdcAmount(50_000n, 10_001), /lpQuoteBps/);
});

test("decodeAuction V3 (2245 bytes) and decodeLpReserve (137 bytes) preserve backward compatibility", () => {
  const v3 = new Uint8Array(S.AUCTION_LEN_V3);
  v3[0] = S.TAG_AUCTION;
  const dv = new DataView(v3.buffer);
  dv.setBigUint64(1, 9n, true);
  v3[9] = 0; // forward_launch
  v3[10] = 1; // cleared
  dv.setBigUint64(S.AUCTION_LEN, 25_000_000n, true);
  dv.setUint16(S.AUCTION_LEN_V2, 5_000, true);
  const a = S.decodeAuction(v3, "AuctionV3Addr");
  assert.equal(a.layoutVersion, 3);
  assert.equal(a.minRaiseQuoteAmount, 25_000_000n);
  assert.equal(a.lpQuoteBps, 5_000);

  const lpBytes = new Uint8Array(S.LP_RESERVE_LEN);
  lpBytes[0] = S.TAG_LP_RESERVE;
  const ldv = new DataView(lpBytes.buffer);
  ldv.setBigUint64(1, 9n, true);
  ldv.setBigUint64(73, 200_000_000n, true);
  ldv.setUint16(81, 5_000, true);
  lpBytes[83] = 1; // seeded
  lpBytes[84] = 0; // reclaimed
  ldv.setBigUint64(117, 40_000_000n, true);
  ldv.setBigUint64(125, 1_750_000_000n, true);
  const lp = S.decodeLpReserve(lpBytes, "LpResAddr");
  assert.equal(lp.auctionId, 9n);
  assert.equal(lp.lpTokenAmount, 200_000_000n);
  assert.equal(lp.lpQuoteBps, 5_000);
  assert.equal(lp.seeded, true);
  assert.equal(lp.reclaimed, false);
  assert.equal(lp.usdcSeeded, 40_000_000n);
  assert.equal(lp.openTime, 1_750_000_000n);
});

test("buildCreateFairLaunchAtomicWithLpIx, buildSeedRaydiumCpmmLpIx, and buildReclaimCancelledLpReserveIx encode exact layouts", async () => {
  const seller = S.SOLANA_DEVNET_DEPLOYER;
  const launchMint = S.encodeBase58(new Uint8Array(32).fill(7));
  const ata = await S.associatedTokenAddress(seller, launchMint);
  const ix22 = await S.buildCreateFairLaunchAtomicWithLpIx({
    seller,
    auctionId: 5n,
    launchMint,
    sellerLaunchAta: ata,
    saleSupply: 300_000n,
    maxBudget: 100_000n,
    commitDeadline: 1_800_001_000n,
    revealDeadline: 1_800_002_000n,
    lockedAmount: 500_000n,
    cliffTs: 1_831_536_200n,
    agentSpender: seller,
    epochDurationSecs: 86_400n,
    epochSpendCap: 10_000n,
    minRaiseQuoteAmount: 25_000n,
    lpReserveAmount: 200_000n,
    lpQuoteBps: 5_000,
  });
  assert.equal(ix22.keys.length, 15);
  assert.equal(ix22.data[0], 22);
  assert.equal(ix22.data.length, 1 + 8 + 8 + 8 + 8 + 8 + 8 + 32 + 8 + 8 + 8 + 8 + 2);

  const lpMint = S.encodeBase58(new Uint8Array(32).fill(9));
  const [lpAuth] = await S.lpAuthorityPda(5n, launchMint);
  const expectedLpAta = await S.associatedTokenAddress(lpAuth, lpMint);
  const ix23 = await S.buildSeedRaydiumCpmmLpIx({
    caller: seller,
    auctionId: 5n,
    launchMint,
    poolState: S.encodeBase58(new Uint8Array(32).fill(10)),
    lpMint,
    token0Vault: S.encodeBase58(new Uint8Array(32).fill(11)),
    token1Vault: S.encodeBase58(new Uint8Array(32).fill(12)),
    observationState: S.encodeBase58(new Uint8Array(32).fill(13)),
    raydiumAuthority: S.encodeBase58(new Uint8Array(32).fill(14)),
  });
  assert.equal(ix23.keys.length, 24);
  assert.equal(ix23.data[0], 23);
  assert.equal(ix23.data.length, 17);
  assert.equal(ix23.keys[10].pubkey, S.RAYDIUM_CPMM_DEVNET_PROGRAM_ID);
  assert.equal(ix23.keys[11].pubkey, S.RAYDIUM_CPMM_DEVNET_AMM_CONFIG);
  assert.equal(ix23.keys[15].pubkey, expectedLpAta);
  assert.equal(ix23.keys[18].pubkey, S.RAYDIUM_CPMM_DEVNET_CREATE_POOL_FEE);
  const dv23 = new DataView(ix23.data.buffer, ix23.data.byteOffset, ix23.data.byteLength);
  assert.equal(dv23.getBigUint64(9, true), S.RAYDIUM_CPMM_DEVNET_DEFAULT_FUND_LAMPORTS);

  const ix24 = await S.buildReclaimCancelledLpReserveIx({
    caller: seller,
    auctionId: 5n,
    launchMint,
    creatorDestinationAta: ata,
  });
  assert.equal(ix24.keys.length, 8);
  assert.equal(ix24.data[0], 24);
  assert.equal(ix24.data.length, 9);
});


// Wallet-modified signed transactions: only bounded ComputeBudget additions and blockhash refreshes.
{
  const key = (n) => S.encodeBase58(new Uint8Array(32).fill(n));
  const user = key(11), writable = key(12), readonly = key(13), attacker = key(14);
  const program = key(15), cb = S.COMPUTE_BUDGET_PROGRAM_ID;
  const blockhash = key(16);
  const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  const u32 = (tag, value) => {
    const b = Buffer.alloc(5); b[0] = tag; b.writeUInt32LE(value, 1); return b;
  };
  const price = (value) => {
    const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(value), 1); return b;
  };
  const budget = (data) => ({ programId: cb, accounts: [], data });
  const limitIx = () => budget(u32(2, 200_000));
  const priceIx = (v = 10_000) => budget(price(v));
  const compact = (n) => {
    const out = [];
    do {
      const b = n & 127; n >>= 7;
      out.push(n ? b | 128 : b);
    } while (n);
    return Buffer.from(out);
  };

  function decode(b64) {
    const tx = Buffer.from(b64, "base64");
    let o = 1 + 64 * tx[0];
    const take = (n) => { const v = tx.subarray(o, o + n); o += n; return v; };
    const len = () => {
      let n = 0;
      for (let i = 0; ; i++) {
        const b = take(1)[0]; n |= (b & 127) << (7 * i);
        if (!(b & 128)) return n;
      }
    };
    const required = take(1)[0], roSigned = take(1)[0], roUnsigned = take(1)[0];
    const count = len();
    const accounts = [];
    for (let i = 0; i < count; i++) accounts.push({
      pubkey: S.encodeBase58(take(32)),
      signer: i < required,
      writable: i < required ? i < required - roSigned : i < count - roUnsigned,
    });
    const hash = S.encodeBase58(take(32));
    const instructions = [];
    const ixCount = len();
    for (let i = 0; i < ixCount; i++) {
      const programId = accounts[take(1)[0]].pubkey;
      const indices = [...take(len())];
      instructions.push({
        programId,
        accounts: indices.map((j) => accounts[j].pubkey),
        data: Buffer.from(take(len())),
      });
    }
    return { accounts, blockhash: hash, instructions };
  }

  function encode(m, signatureCount = m.accounts.filter((a) => a.signer).length) {
    const signers = m.accounts.filter((a) => a.signer);
    const index = (p) => {
      const i = m.accounts.findIndex((a) => a.pubkey === p);
      assert.notEqual(i, -1, "test account must exist");
      return i;
    };
    const parts = [
      compact(signatureCount), Buffer.alloc(64 * signatureCount, 0xab),
      Buffer.from([
        signers.length,
        signers.filter((a) => !a.writable).length,
        m.accounts.filter((a) => !a.signer && !a.writable).length,
      ]),
      compact(m.accounts.length),
      ...m.accounts.map((a) => S.decodePubkey(a.pubkey)),
      S.decodePubkey(m.blockhash),
      compact(m.instructions.length),
    ];
    for (const ix of m.instructions) {
      parts.push(Buffer.from([index(ix.programId)]), compact(ix.accounts.length),
        Buffer.from(ix.accounts.map(index)), compact(ix.data.length), Buffer.from(ix.data));
    }
    return new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))));
  }

  function addBudget(m, prefix = [limitIx(), priceIx()], suffix = []) {
    if (!m.accounts.some((a) => a.pubkey === cb)) {
      m.accounts.push({ pubkey: cb, signer: false, writable: false });
    }
    m.instructions = [...prefix, ...m.instructions, ...suffix];
    return m;
  }

  const fixture = (extra = []) => S.compileLegacyTransaction({
    feePayer: user,
    recentBlockhash: blockhash,
    instructions: [
      ...extra,
      { programId: program, keys: [meta(user, true, true), meta(writable, true), meta(readonly)], data: new Uint8Array([1, 2, 3]) },
      { programId: program, keys: [meta(readonly), meta(user, true, true)], data: new Uint8Array([4, 5]) },
    ],
  });
  const accept = (original, signed) => {
    assert.deepEqual(S.extractVerifiedSignedTx({ signedTransaction: signed }, original), signed);
  };
  const reject = (original, signed) => {
    assert.throws(() => S.extractVerifiedSignedTx({ signedTransaction: signed }, original), /Broadcast aborted|invalid signature-count|did not populate/i);
  };
  const mutate = (original, fn) => {
    const m = decode(original); fn(m); return encode(m);
  };

  test("wallet verification accepts unchanged transactions through every supported return format", () => {
    const original = fixture();
    const signed = S.fromBase64(original);
    signed.fill(0xab, 1, 65);
    accept(original, signed);
    assert.deepEqual(S.extractVerifiedSignedTx(signed, original), signed);
    assert.deepEqual(S.extractVerifiedSignedTx({ serialize: () => signed }, original), signed);
    assert.deepEqual(S.extractVerifiedSignedTx({ signature: S.encodeBase58(signed.slice(1, 65)) }, original), signed);
    assert.deepEqual(encode(decode(original)), signed);
  });

  test("wallet verification accepts Solflare/Phantom priority fees, remapped accounts, and refreshed blockhash", () => {
    const original = fixture();
    const signed = mutate(original, (m) => {
      addBudget(m);
      m.blockhash = key(99);
      // Reverse readonly non-signers to exercise resolved-key comparison.
      const start = m.accounts.findIndex((a) => !a.signer && !a.writable);
      m.accounts.splice(start, m.accounts.length - start, ...m.accounts.slice(start).reverse());
    });
    assert.notEqual(signed.length, S.fromBase64(original).length);
    accept(original, signed);
    accept(original, mutate(original, (m) => { m.blockhash = key(98); }));
    accept(original, mutate(original, (m) => {
      addBudget(m, [limitIx(), priceIx(50_000_000)], [
        budget(u32(1, 65_536)), budget(u32(4, 1024 * 1024)),
      ]);
    }));
  });

  test("wallet verification preserves existing launch ComputeBudget instructions", () => {
    const original = fixture([S.buildSetComputeUnitLimitIx(300_000)]);
    accept(original, mutate(original, (m) => { addBudget(m, [], [priceIx()]); }));
    reject(original, mutate(original, (m) => { m.instructions[0].data = u32(2, 400_000); }));
    reject(original, mutate(original, (m) => { m.instructions.shift(); }));
    reject(original, mutate(original, (m) => { addBudget(m, [limitIx()]); }));
  });

  test("wallet verification supports the single-signer seeded Mint a New SPL Token flow", async () => {
    const mint = await S.createWithSeedAddress(user, "cd-test", S.SPL_TOKEN_PROGRAM_ID);
    const ata = await S.associatedTokenAddress(user, mint);
    const original = S.compileLegacyTransaction({
      feePayer: user, recentBlockhash: blockhash,
      instructions: [
        S.buildCreateAccountWithSeedIx({ payer: user, newAccount: mint, base: user, seed: "cd-test", lamports: 1_461_600n, space: 82n, owner: S.SPL_TOKEN_PROGRAM_ID }),
        S.buildInitializeMint2Ix({ mint, decimals: 6, mintAuthority: user }),
        S.buildCreateAtaIdempotentIx({ payer: user, owner: user, mint, ata }),
        S.buildMintToIx({ mint, destination: ata, authority: user, amount: 1000n }),
        S.buildRevokeMintAuthorityIx({ mint, currentAuthority: user }),
      ],
    });
    assert.equal(S.fromBase64(original)[0], 1);
    assert.deepEqual(decode(original).accounts.filter((a) => a.signer).map((a) => a.pubkey), [user]);
    accept(original, mutate(original, (m) => { addBudget(m); m.blockhash = key(97); }));
    reject(original, mutate(original, (m) => { addBudget(m); m.instructions.pop(); }));
  });

  test("wallet verification rejects extra transfers, memos, unknown programs, and Lighthouse instructions", () => {
    const original = fixture();
    reject(original, mutate(original, (m) => {
      addBudget(m);
      m.accounts.push({ pubkey: S.SYSTEM_PROGRAM_ID, signer: false, writable: false });
      const data = Buffer.alloc(12); data.writeUInt32LE(2, 0); data.writeBigUInt64LE(1_000_000_000n, 4);
      m.instructions.push({ programId: S.SYSTEM_PROGRAM_ID, accounts: [user, writable], data });
    }));
    for (const extraProgram of [
      "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
      "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95",
      key(80),
    ]) {
      reject(original, mutate(original, (m) => {
        addBudget(m);
        m.accounts.push({ pubkey: extraProgram, signer: false, writable: false });
        m.instructions.push({ programId: extraProgram, accounts: [], data: Buffer.from([1]) });
      }));
    }
    reject(original, mutate(original, (m) => {
      addBudget(m);
      m.instructions.push({ ...m.instructions.at(-1) });
    }));
  });

  test("wallet verification rejects malformed, duplicate, privileged, or excessive ComputeBudget instructions", () => {
    const original = fixture();
    const bad = [
      budget(price(50_000_001)),
      budget(price((1n << 64n) - 1n)),
      budget(Buffer.alloc(0)),
      budget(Buffer.from([0])),
      budget(u32(0, 1)),
      budget(u32(5, 1)),
      budget(Buffer.from([2, 1, 0, 0])),
      budget(Buffer.concat([u32(2, 1), Buffer.from([0])])),
      budget(Buffer.from([3, 1, 0, 0, 0])),
      budget(u32(2, 0)),
      budget(u32(2, 1_400_001)),
      budget(u32(1, 1)),
      budget(u32(1, 32_769)),
      budget(u32(1, 262_144 + 1024)),
      budget(u32(4, 0)),
      { ...limitIx(), accounts: [user] },
    ];
    for (const ix of bad) reject(original, mutate(original, (m) => { addBudget(m, [ix]); }));
    reject(original, mutate(original, (m) => { addBudget(m, [limitIx(), limitIx()]); }));
    reject(original, mutate(original, (m) => { addBudget(m, [priceIx()], [priceIx()]); }));
    reject(original, mutate(original, (m) => {
      addBudget(m, []);
      m.instructions.splice(1, 0, priceIx());
    }));
    reject(original, mutate(original, (m) => { addBudget(m, []); })); // unused added account
    reject(original, mutate(original, (m) => {
      addBudget(m);
      m.accounts = m.accounts.filter((a) => a.pubkey !== cb);
      m.accounts.splice(2, 0, { pubkey: cb, signer: false, writable: true });
    }));
    reject(original, mutate(original, (m) => {
      addBudget(m);
      m.accounts = m.accounts.filter((a) => a.pubkey !== cb);
      m.accounts.splice(1, 0, { pubkey: cb, signer: true, writable: true });
    }));
  });

  test("wallet verification rejects changed instruction data, accounts, order, privileges, and signers", () => {
    const original = fixture();
    const attacks = [
      (m) => { m.instructions.at(-1).data[0] ^= 1; },
      (m) => { m.instructions.at(-2).accounts[1] = readonly; },
      (m) => { m.instructions.at(-1).accounts.reverse(); },
      (m) => { m.instructions.at(-1).programId = readonly; },
      (m) => { [m.instructions[2], m.instructions[3]] = [m.instructions[3], m.instructions[2]]; },
      (m) => { m.instructions.pop(); },
      (m) => {
        const a = m.accounts.find((x) => x.pubkey === readonly);
        m.accounts = m.accounts.filter((x) => x !== a);
        a.writable = true;
        m.accounts.splice(1, 0, a);
      },
      (m) => {
        const a = m.accounts.find((x) => x.pubkey === writable);
        m.accounts = m.accounts.filter((x) => x !== a);
        a.writable = false;
        m.accounts.push(a);
      },
      (m) => {
        m.accounts[0].pubkey = attacker;
        for (const ix of m.instructions) ix.accounts = ix.accounts.map((a) => a === user ? attacker : a);
      },
      (m) => { m.accounts.splice(1, 0, { pubkey: attacker, signer: true, writable: true }); },
      (m) => { m.accounts.splice(2, 0, { pubkey: attacker, signer: false, writable: true }); },
      (m) => { m.accounts.push({ pubkey: attacker, signer: false, writable: false }); },
      (m) => { m.accounts.push({ ...m.accounts[1] }); },
      (m) => { m.accounts = m.accounts.filter((a) => a.pubkey !== readonly); m.instructions.forEach((ix) => {
        ix.accounts = ix.accounts.map((a) => a === readonly ? writable : a);
      }); },
    ];
    for (const [i, attack] of attacks.entries()) {
      const signed = mutate(original, (m) => { addBudget(m); attack(m); });
      assert.throws(() => S.extractVerifiedSignedTx(signed, original), /Broadcast aborted/i, "attack " + i);
    }
  });

  test("wallet verification rejects versioned, truncated, non-canonical, and out-of-bounds messages", () => {
    const original = fixture();
    const signed = mutate(original, (m) => addBudget(m));
    const versioned = new Uint8Array(Buffer.concat([signed.slice(0, 65), Buffer.from([0x80]), signed.slice(65)]));
    reject(original, versioned);
    const highBit = signed.slice(); highBit[65] |= 0x80;
    reject(original, highBit);
    reject(original, new Uint8Array(Buffer.concat([signed, Buffer.from([0])])));
    for (let n = 66; n < signed.length; n++) reject(original, signed.slice(0, n));

    // Non-canonical account-count encoding:  n -> [n | 0x80, 0].
    const countOffset = 65 + 3;
    reject(original, new Uint8Array(Buffer.concat([
      signed.slice(0, countOffset), Buffer.from([signed[countOffset] | 0x80, 0]), signed.slice(countOffset + 1),
    ])));
    for (const badLength of [[0xff, 0xff, 0x04], [0x80, 0x80, 0x80, 0], [0xff, 0x7f]]) {
      const copy = new Uint8Array(Buffer.concat([signed.slice(0, countOffset), Buffer.from(badLength), signed.slice(countOffset + 1)]));
      reject(original, copy);
    }

    const accountCount = signed[countOffset];
    const ixOffset = countOffset + 1 + accountCount * 32 + 32;
    const badProgram = signed.slice(); badProgram[ixOffset + 1] = 255;
    reject(original, badProgram);
    const badAccount = signed.slice();
    // Last instruction references accounts; its first account follows program index and count.
    let last = ixOffset + 1;
    const m = decode(S.toBase64(signed));
    for (const ix of m.instructions.slice(0, -1)) last += 3 + ix.accounts.length + ix.data.length;
    badAccount[last + 2] = 255;
    reject(original, badAccount);

    const badHeader = signed.slice(); badHeader[66] = 1; // fee payer marked readonly
    reject(original, badHeader);
    const badReadonly = signed.slice(); badReadonly[67] = 255;
    reject(original, badReadonly);

    const unsigned = signed.slice(); unsigned.fill(0, 1, 65);
    assert.throws(() => S.extractVerifiedSignedTx(unsigned, original), /did not populate/i);
    const mismatch = signed.slice(); mismatch[65] = 2;
    reject(original, mismatch);
  });

  test("wallet verification continues to reject multi-signer transactions because Devnet compiles single-signer flows only", () => {
    const original = fixture();
    const m = decode(original);
    m.accounts.splice(1, 0, { pubkey: attacker, signer: true, writable: true });
    const multi = encode(m);
    reject(original, multi);
    const unsignedMulti = multi.slice(); unsignedMulti.fill(0, 1, 129);
    reject(S.toBase64(unsignedMulti), multi);
    reject(S.toBase64(unsignedMulti), encode(addBudget(m)));
    const mismatched = mutate(original, (x) => addBudget(x));
    const two = encode(decode(S.toBase64(mismatched)), 2);
    reject(original, two);
    assert.throws(() => S.compileLegacyTransaction({
      feePayer: user, recentBlockhash: blockhash,
      instructions: [{ programId: program, keys: [meta(attacker, true, true)], data: new Uint8Array([1]) }],
    }), /single wallet signer/i);
  });

  test("wallet verification handles multi-byte compact lengths in modified messages", () => {
    const original = S.compileLegacyTransaction({
      feePayer: user, recentBlockhash: blockhash,
      instructions: [{ programId: program, keys: [meta(user, true, true)], data: new Uint8Array(300).fill(7) }],
    });
    accept(original, mutate(original, (m) => addBudget(m)));
    reject(original, mutate(original, (m) => { addBudget(m); m.instructions.at(-1).data[299] = 8; }));
  });
}
