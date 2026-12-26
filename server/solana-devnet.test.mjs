import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AUCTION_LEN,
  BID_LEN,
  CONFIG_LEN,
  CREDIT_LEN,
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
  Token2022RejectedError,
  U64_MAX,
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
  buildSettleCreatorIx,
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
  isOnCurve,
  launchVaultPda,
  parseDecimalToBaseUnits,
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
