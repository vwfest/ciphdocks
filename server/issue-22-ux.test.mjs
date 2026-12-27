// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeLaunchAllocationDisplay,
  formatRevealWindowLabel,
  hashedBidSummary,
  receiptWalletMismatchMessage,
  saltBackupFilename,
  shortenedWalletTag,
} from "../packages/web/src/solana/launch-ux.ts";
import { exportReceiptJson, parseAndVerifyReceiptJson } from "../packages/web/src/solana/receipts.ts";
import {
  SOLANA_DEVNET_PROGRAM_ID,
  auctionPda,
  bytesToHex,
  computeSolanaBidCommitment,
  generateCanonicalSalt,
} from "../packages/web/src/solana/devnet.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("Launch #5 allocation divides by total mint supply and renders 60/20/20", () => {
  const unit = 1_000_000n;
  const split = computeLaunchAllocationDisplay({
    auctionEscrow: 600_000n * unit,
    lpReserve: 200_000n * unit,
    lockedTreasury: 200_000n * unit,
    mintSupply: 1_000_000n * unit,
  });
  assert.equal(split.totalMintSupply, 1_000_000n * unit);
  assert.equal(split.auctionPct, "60.0%");
  assert.equal(split.lpPct, "20.0%");
  assert.equal(split.treasuryPct, "20.0%");
  assert.equal(split.totalPct, "100.0%");

  const withoutMint = computeLaunchAllocationDisplay({
    auctionEscrow: 600_000n * unit,
    lpReserve: 200_000n * unit,
    lockedTreasury: 200_000n * unit,
  });
  assert.equal(withoutMint.auctionPct, "60.0%");
  assert.equal(withoutMint.lpPct, "20.0%");
  assert.equal(withoutMint.treasuryPct, "20.0%");

  const buggyEscrowDenom = computeLaunchAllocationDisplay({
    auctionEscrow: 600_000n * unit,
    lpReserve: 0n,
    lockedTreasury: 0n,
    mintSupply: 600_000n * unit,
  });
  assert.equal(buggyEscrowDenom.auctionPct, "100.0%");
});

test("salt backups bind auction ID and shortened bidder wallet", async () => {
  const bidder = "CMU9JQmak15VE2bWAxAWnTGeUSD2zLsrWEao4sWJTkvN";
  assert.equal(shortenedWalletTag(bidder), "CMU9JQ");
  assert.equal(saltBackupFilename(5, bidder), "ciphdocks-salt-auction5-CMU9JQ.json");

  const [launchPda] = await auctionPda(5n);
  const salt = generateCanonicalSalt();
  const amount = 25_000_000n;
  const commitment = await computeSolanaBidCommitment({
    auctionId: 5n,
    bidder,
    amount,
    salt,
  });
  const receipt = {
    version: 1,
    network: "solana:devnet",
    programId: SOLANA_DEVNET_PROGRAM_ID,
    auctionId: "5",
    launchPda,
    bidder,
    bidAmountBaseUnits: amount.toString(),
    maxBudgetBaseUnits: "1000000000",
    saltHex: bytesToHex(salt),
    commitmentHex: "0x" + bytesToHex(commitment),
    savedAt: "2026-12-27T00:00:00.000Z",
  };
  const exported = JSON.parse(exportReceiptJson(receipt));
  assert.equal(exported.bidder, bidder);
  assert.equal(exported.bidderShort, "CMU9JQ");
  assert.equal(exported.auctionId, "5");

  const other = "9GCMaBsQDQSMoYwDAnVH3ccAspuEkT8DPHfVS7iUGb33";
  await assert.rejects(
    () => parseAndVerifyReceiptJson(JSON.stringify(exported), { bidder: other, auctionId: 5n, launchPda }),
    /different bidder wallet/i,
  );
  assert.match(receiptWalletMismatchMessage(bidder, other), /Switch to the wallet that created this salt/);
});

test("reveal window labels and hashed bid summary stay explicit", () => {
  assert.equal(
    formatRevealWindowLabel(1_000n, 1_600n),
    "Reveal window: 10 minutes (commit_end → reveal_end). Bidders must reveal sealed bids in this window.",
  );
  assert.equal(hashedBidSummary("25", "25000000"), "Amount to hash: $25 USDC (25000000 base units).");
});

test("Issue #22 UI copy, spender label, copy buttons, and creator gate are present", () => {
  const launch = read("packages/web/src/components/ForwardLaunchPanel.tsx");
  const commit = read("packages/web/src/components/CommitmentBuilder.tsx");
  const security = read("packages/web/src/components/SecurityPage.tsx");
  const audit = read("SECURITY_AUDIT.md");
  const deployment = JSON.parse(read("deployments/solana-devnet.json"));

  assert.match(launch, /computeLaunchAllocationDisplay/);
  assert.match(launch, /Total mint supply/);
  assert.match(launch, /Post-Lock Spending Wallet is required/);
  assert.doesNotMatch(launch, /AI-Agent Spender Wallet is required/);
  assert.match(launch, /CopyAddress/);
  assert.match(launch, /formatRevealWindowLabel/);
  assert.match(launch, /saltBackupFilename/);
  assert.match(launch, /receiptWalletMismatchMessage/);
  assert.match(launch, /Creator self-bid blocked/);

  assert.match(commit, /Exact amount that will be hashed/);
  assert.match(commit, /current=\{amount\}/);
  assert.match(commit, /bidAmount,/);
  assert.match(commit, /Creator self-bid blocked/);
  assert.match(commit, /disabled=\{loading \|\| selfBidBlocked\}/);
  assert.match(commit, /saltBackupFilename/);

  assert.match(security, /119 Solana program tests, 7 CPI crate tests, and 271 JS\/TS tests/);
  assert.match(audit, /archived legacy prototypes/i);
  assert.match(audit, /zero custom post-quantum cryptography/i);
  assert.doesNotMatch(audit, /post_quantum_policy_hook_enforced_when_required/);
  assert.equal(deployment.localVerification.nativeTests, "119 passed, 0 failed");
  assert.equal(deployment.programId, "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm");
  assert.equal(deployment.onchainVerification.onchainSha256, "2ad3445ca0f23f2439c78461cd6c06b33d0acaee65bc7c08e5d7c57c051a9894");
});
