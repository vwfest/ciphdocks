#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Repeatable adversarial AI-agent demo on Solana Devnet only.
// Usage: node --experimental-strip-types scripts/demo-adversarial-agent-devnet.mjs [--write-receipts | --out <file.json>]
// By default, verified receipts overwrite packages/web/src/solana/adversarial-demo-receipts.json.
// Use --no-write to print results without saving, or --out to save elsewhere.
// Keypair: SOLANA_KEYPAIR_PATH, otherwise <repo>/.solana-devnet-keypair.json.
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as S from "../packages/web/src/solana/devnet.ts";
import {
  DEMO_ATTACKS, DEMO_ERRORS, assertDemoSnapshot, formatDemoError, readDemoSnapshot,
  solscanDevnetTx, validateDemoReceipt,
} from "../packages/web/src/solana/adversarial-demo.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RPC = S.SOLANA_DEVNET_RPC;
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const programId = S.SOLANA_DEVNET_PROGRAM_ID;
const UNIT = 1_000_000n;
const TOTAL = 1_000_000n * UNIT;
const SALE = 300_000n * UNIT;
const LOCKED = 500_000n * UNIT;
const FUNDING = 5_000_000n; // 0.005 Devnet SOL per ephemeral wallet
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let interrupted = false;
let cleaningUp = false;
let requestId = 0;

async function rpc(method, params = []) {
  // Resending the identical signed transaction is idempotent on Solana.
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      if (attempt < 5) { await sleep(1000 * 2 ** attempt); continue; }
      throw new Error(method + ": Devnet RPC request failed (" + e.name + ")");
    }
    if (response.status === 429 || response.status >= 500) {
      if (attempt < 6) { await sleep(1000 * 2 ** Math.min(attempt, 4)); continue; }
      throw new Error(method + ": Devnet RPC HTTP " + response.status);
    }
    if (!response.ok) throw new Error(method + ": Devnet RPC HTTP " + response.status);
    const body = await response.json();
    if (body.error) {
      if ((body.error.code === 429 || body.error.code === -32429) && attempt < 6) {
        await sleep(1000 * 2 ** Math.min(attempt, 4));
        continue;
      }
      throw new Error(method + ": " + JSON.stringify(body.error));
    }
    return body.result;
  }
}

function publicAddress(publicKey) {
  return S.encodeBase58(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"));
}

function ephemeralWallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, address: publicAddress(publicKey) };
}

function loadWallet() {
  const configured = process.env.SOLANA_KEYPAIR_PATH;
  const file = configured
    ? path.resolve(configured.startsWith("~/") ? path.join(os.homedir(), configured.slice(2)) : configured)
    : path.join(root, ".solana-devnet-keypair.json");
  let bytes;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 64 ||
        !parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      throw new Error("invalid");
    }
    bytes = Buffer.from(parsed);
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes.subarray(0, 32)]);
    let privateKey;
    try {
      privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    } finally {
      der.fill(0);
    }
    const address = publicAddress(createPublicKey(privateKey));
    if (address !== S.encodeBase58(bytes.subarray(32))) throw new Error("mismatch");
    return { privateKey, address };
  } catch {
    // Never include parser errors: they can quote parts of the key file.
    throw new Error("Could not load a valid Solana keypair from " + file);
  } finally {
    bytes?.fill(0);
  }
}

async function account(address, commitment = "finalized") {
  const { value } = await rpc("getAccountInfo", [address, { encoding: "base64", commitment }]);
  return value ? { ...value, bytes: Buffer.from(value.data[0], "base64") } : null;
}

async function required(address, owner) {
  const a = await account(address);
  assert(a, "Missing Devnet account " + address);
  if (owner) assert.equal(a.owner, owner, "Unexpected owner for " + address);
  return a;
}

async function chainTime() {
  return (await required(CLOCK)).bytes.readBigInt64LE(32);
}

function transfer(from, to, lamports) {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0); // SystemInstruction::Transfer
  data.writeBigUInt64LE(lamports, 4);
  return {
    programId: S.SYSTEM_PROGRAM_ID,
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data,
  };
}

async function prepare(signer, instructions) {
  const { value: latest } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const tx = Buffer.from(S.compileLegacyTransaction({
    feePayer: signer.address,
    recentBlockhash: latest.blockhash,
    instructions: Array.isArray(instructions) ? instructions : [instructions],
  }), "base64");
  assert.equal(tx[0], 1);
  sign(null, tx.subarray(65), signer.privateKey).copy(tx, 1);
  return { tx, signature: S.encodeBase58(tx.subarray(1, 65)), lastValidBlockHeight: latest.lastValidBlockHeight };
}

async function submit(label, signer, instructions, expectedError = null) {
  if (interrupted && !cleaningUp) throw new Error("Interrupted");
  const pending = await prepare(signer, instructions);
  const options = { encoding: "base64", skipPreflight: expectedError !== null, maxRetries: 5 };
  if (expectedError === null) options.preflightCommitment = "confirmed";
  try {
    const returned = await rpc("sendTransaction", [pending.tx.toString("base64"), options]);
    assert.equal(returned, pending.signature, label + ": RPC returned a different signature");
  } catch (e) {
    // The transaction may have landed even if the response was lost.
    const status = await rpc("getSignatureStatuses", [[pending.signature], { searchTransactionHistory: true }]);
    if (!status?.value?.[0]) throw e;
  }
  console.log(label + ": " + solscanDevnetTx(pending.signature));
  return { ...pending, label, signer: signer.address, expectedError };
}

async function finalize(pending) {
  const limit = Date.now() + 120_000;
  let lastResend = Date.now();
  while (Date.now() < limit) {
    const status = (await rpc("getSignatureStatuses", [[pending.signature], { searchTransactionHistory: true }]))?.value?.[0];
    if (status?.confirmationStatus === "finalized") {
      const tx = await rpc("getTransaction", [pending.signature, {
        encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0,
      }]);
      if (tx) {
        assert.equal(tx.transaction.signatures[0], pending.signature);
        assert.equal(tx.transaction.message.accountKeys[0], pending.signer, pending.label + ": unexpected fee payer");
        assert(tx.meta, pending.label + ": missing transaction metadata");
        const expected = pending.expectedError === null
          ? null
          : { InstructionError: [0, { Custom: pending.expectedError }] };
        assert.deepEqual(tx.meta.err, expected,
          pending.label + ": unexpected on-chain result " + JSON.stringify(tx.meta.err) +
          "\n" + (tx.meta.logMessages || []).join("\n"));
        if (pending.expectedError !== null) {
          const ix = tx.transaction.message.instructions[0];
          assert.equal(tx.transaction.message.accountKeys[ix.programIdIndex], programId);
          const failure = "Program " + programId + " failed: custom program error: 0x" + pending.expectedError.toString(16);
          assert((tx.meta.logMessages || []).includes(failure), pending.label + ": expected program failure log is missing");
          console.log("  finalized: " + formatDemoError(pending.expectedError) + " at slot " + tx.slot);
        }
        return {
          label: pending.label,
          signature: pending.signature,
          slot: tx.slot,
          blockTime: tx.blockTime ?? null,
          commitment: "finalized",
          feeLamports: tx.meta.fee,
          computeUnits: tx.meta.computeUnitsConsumed ?? null,
          url: solscanDevnetTx(pending.signature),
          ...(pending.expectedError !== null ? { metaError: tx.meta.err } : {}),
        };
      }
    }
    if (interrupted && !cleaningUp) throw new Error("Interrupted");
    if (Date.now() - lastResend > 10_000) {
      lastResend = Date.now();
      const height = await rpc("getBlockHeight", [{ commitment: "finalized" }]);
      if (height > pending.lastValidBlockHeight && !status) {
        throw new Error(pending.label + ": transaction expired: " + pending.signature);
      }
      if (height <= pending.lastValidBlockHeight) {
        try {
          await rpc("sendTransaction", [pending.tx.toString("base64"), {
            encoding: "base64", skipPreflight: pending.expectedError !== null, maxRetries: 5,
          }]);
        } catch { /* Keep polling for the original signature. */ }
      }
    }
    await sleep(2000);
  }
  throw new Error(pending.label + ": timed out waiting for finalization: " + pending.signature);
}

async function send(label, signer, instructions) {
  return finalize(await submit(label, signer, instructions));
}

function parseArgs(args) {
  const defaultOut = path.join(root, "packages/web/src/solana/adversarial-demo-receipts.json");
  let out = defaultOut;
  let chosen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (!["--write-receipts", "--no-write", "--out"].includes(arg)) throw new Error("Unknown argument: " + arg);
    if (chosen) throw new Error("Choose only one output option.");
    chosen = true;
    if (arg === "--no-write") out = null;
    if (arg === "--out") {
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error("--out requires a file path");
      out = path.resolve(args[++i]);
    }
  }
  return { out };
}

async function reclaim(wallet, creator) {
  const balance = BigInt((await rpc("getBalance", [wallet.address, { commitment: "finalized" }])).value);
  if (balance === 0n) return null;
  const { value: latest } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const probe = Buffer.from(S.compileLegacyTransaction({
    feePayer: wallet.address, recentBlockhash: latest.blockhash,
    instructions: [transfer(wallet.address, creator.address, 1n)],
  }), "base64");
  const feeResult = await rpc("getFeeForMessage", [probe.subarray(65).toString("base64"), { commitment: "confirmed" }]);
  assert(Number.isSafeInteger(feeResult?.value), "Could not determine the reclaim transaction fee");
  const fee = BigInt(feeResult.value);
  assert(balance > fee, "Ephemeral wallet balance is too small to reclaim: " + wallet.address);
  const returned = balance - fee;
  const receipt = await send("Reclaim Devnet SOL from " + wallet.address, wallet,
    transfer(wallet.address, creator.address, returned));
  const remaining = (await rpc("getBalance", [wallet.address, { commitment: "finalized" }])).value;
  assert.equal(remaining, 0, "Ephemeral wallet still holds Devnet SOL");
  return { ...receipt, returnedLamports: returned.toString() };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node --experimental-strip-types scripts/demo-adversarial-agent-devnet.mjs [--write-receipts | --no-write | --out <file.json>]\n" +
      "Solana Devnet only. Reads SOLANA_KEYPAIR_PATH or .solana-devnet-keypair.json in the repository root.\n" +
      "Each run creates a new launch and locks 500,000 test tokens for 365 days. No USDC is spent.");
    return;
  }

  assert.equal(await rpc("getGenesisHash"), DEVNET_GENESIS, "RPC is not Solana Devnet");
  const creator = loadWallet();
  const agent = ephemeralWallet();
  const rogue = ephemeralWallet();
  const program = await required(programId);
  assert(program.executable, "CiphDocks program is not executable");
  const [configAddress] = await S.configPda(programId);
  const initialConfig = S.decodeConfig((await required(configAddress, programId)).bytes);
  assert(!initialConfig.pausedNew, "New launches are paused");
  assert.equal(initialConfig.usdcMint, S.SOLANA_DEVNET_USDC_MINT);

  const setup = [];
  const cleanup = [];
  let fundingAttempted = false;
  let receipt;
  let failure = null;

  try {
    // 1. Fixed-supply classic SPL Token mint with no freeze authority.
    const seed = "demo-" + randomBytes(12).toString("hex");
    const mint = await S.createWithSeedAddress(creator.address, seed, S.SPL_TOKEN_PROGRAM_ID);
    const creatorAta = await S.associatedTokenAddress(creator.address, mint);
    const creatorUsdc = await S.associatedTokenAddress(creator.address, S.SOLANA_DEVNET_USDC_MINT);
    const rent = await rpc("getMinimumBalanceForRentExemption", [82, { commitment: "finalized" }]);
    setup.push(await send("Create launch mint, mint supply, and revoke mint authority", creator, [
      S.buildCreateAccountWithSeedIx({
        payer: creator.address, newAccount: mint, base: creator.address, seed,
        lamports: BigInt(rent), space: 82n, owner: S.SPL_TOKEN_PROGRAM_ID,
      }),
      S.buildInitializeMint2Ix({ mint, decimals: 6, mintAuthority: creator.address }),
      S.buildCreateAtaIdempotentIx({ payer: creator.address, owner: creator.address, mint, ata: creatorAta }),
      S.buildMintToIx({ mint, destination: creatorAta, authority: creator.address, amount: TOTAL }),
      S.buildRevokeMintAuthorityIx({ mint, currentAuthority: creator.address }),
    ]));
    const mintInfo = S.decodeSplMint((await required(mint, S.SPL_TOKEN_PROGRAM_ID)).bytes, S.SPL_TOKEN_PROGRAM_ID, mint);
    assert.equal(mintInfo.mintAuthority, null);
    assert.equal(mintInfo.freezeAuthority, null);
    assert.equal(mintInfo.supply, TOTAL);
    assert.equal(mintInfo.decimals, 6);

    // 2. Fair-launch auction and 365-day treasury.
    const config = S.decodeConfig((await required(configAddress, programId)).bytes);
    const auctionId = config.nextId;
    const now = await chainTime();
    // Long enough for finalized setup and attack transactions, without waiting for settlement.
    const commitDeadline = now + 600n;
    const revealDeadline = commitDeadline + 60n;
    setup.push(await send("CreateAuction", creator, await S.buildCreateForwardLaunchIx({
      seller: creator.address, auctionId, launchMint: mint, sellerLaunchAta: creatorAta,
      saleSupply: SALE, maxBudget: 2_000_000n, commitDeadline, revealDeadline, programId,
    })));
    const [auctionAddress] = await S.auctionPda(auctionId, programId);
    const auction = S.decodeAuction((await required(auctionAddress, programId)).bytes, auctionAddress);
    assert.equal(auction.creator, creator.address);
    assert.equal(auction.launchMint, mint);
    assert.equal(auction.saleSupply, SALE);

    const cliffTs = (await chainTime()) + 365n * 86_400n + 120n;
    setup.push(await send("CreateTreasuryVault", creator, await S.buildCreateTreasuryVaultIx({
      ownerAuthority: creator.address, auctionId, mint, ownerTokenAta: creatorAta,
      lockedAmount: LOCKED, cliffTs, agentSpender: agent.address,
      epochDurationSecs: 86_400n, epochSpendCap: 10_000n, programId,
    })));
    const [treasury] = await S.treasuryPda(auctionId, mint, programId);
    const [vaultTokenAccount] = await S.treasuryVaultPda(auctionId, mint, programId);
    const addresses = {
      launchMint: mint, auction: auctionAddress, treasury, vaultTokenAccount,
      creator: creator.address, agent: agent.address, rogue: rogue.address,
    };
    const identity = { addresses, auctionId: auctionId.toString() };

    // 3. Fund ephemeral wallets so each can pay for its own rejected transactions.
    fundingAttempted = true;
    setup.push(await send("Fund ephemeral agent and rogue wallets", creator, [
      transfer(creator.address, agent.address, FUNDING),
      transfer(creator.address, rogue.address, FUNDING),
    ]));

    // 4. Record the finalized state before any attack.
    const before = await readDemoSnapshot(rpc, addresses);
    assertDemoSnapshot(before, identity);
    assert.equal(before.treasury.cliffTs, cliffTs.toString());
    console.log("Before: " + before.tokenBalance + " base units; totalSpent = " + before.treasury.totalSpent);

    const spend = (signer, amount) => S.buildTreasuryAgentSpendIx({
      agentSpender: signer, auctionId, mint, destination: creatorAta, amount, programId,
    });
    const unsigned = (ix) => ({
      ...ix,
      keys: ix.keys.map((k, i) => i === 0 ? { ...k, isSigner: false } : k),
    });
    const commitment = await S.computeSolanaBidCommitment({
      auctionId, bidder: creator.address, amount: 1_000_000n, salt: S.generateCanonicalSalt(), programId,
    });

    // Destinations use the existing creator token account, avoiding extra rent.
    // Every attack is rejected by the program before any tokens can move.
    const cases = [
      {
        wallet: agent, name: "Authorized AI-agent pre-cliff drain", role: "Authorized AI agent",
        note: "The authorized agent tried to spend 5,000 base units, within its daily cap, before the 365-day cliff.",
        ix: await spend(agent.address, 5_000n),
      },
      {
        wallet: agent, name: "Authorized AI-agent over-cap drain", role: "Authorized AI agent",
        note: "The agent tried to drain all 500,000 tokens, far above its 10,000-base-unit daily cap. The cliff check fires first, so this live transaction returns CliffNotReached rather than EpochCapExceeded (48).",
        ix: await spend(agent.address, LOCKED),
      },
      {
        wallet: creator, name: "Creator/owner pre-cliff vault drain", role: "Creator / vault owner",
        note: "The vault owner tried to withdraw all locked tokens before the 365-day cliff.",
        ix: await S.buildWithdrawTreasuryIx({
          ownerAuthority: creator.address, auctionId, mint, destination: creatorAta, amount: LOCKED, programId,
        }),
      },
      {
        wallet: rogue, name: "Rogue unauthorized signer spend", role: "Rogue attacker",
        note: "An unrelated wallet signed a spend request as itself. The program returned Unauthorized (31).",
        ix: await spend(rogue.address, 5_000n),
      },
      {
        wallet: rogue, name: "Rogue unauthorized agent hijack", role: "Rogue attacker",
        note: "An unrelated wallet tried to make itself the agent and raise the spend cap. The program returned Unauthorized (31).",
        ix: await S.buildUpdateTreasuryAgentIx({
          ownerAuthority: rogue.address, auctionId, mint, newAgentSpender: rogue.address,
          newEpochSpendCap: LOCKED, programId,
        }),
      },
      {
        wallet: creator, name: "Creator self-bid manipulation", role: "Creator / vault owner",
        note: "The auction creator tried to commit a bid on their own fair-launch auction.",
        ix: await S.buildCommitBidIx({
          bidder: creator.address, auctionId, commitment, bidderUsdcAta: creatorUsdc, programId,
        }),
      },
      {
        wallet: rogue, name: "Rogue impersonation of authorized agent", role: "Rogue attacker",
        note: "The rogue wallet paid the fee and named the authorized agent as the spender, without the agent's signature. The program returned NotSigner (2).",
        ix: unsigned(await spend(agent.address, 5_000n)),
      },
      {
        wallet: rogue, name: "Rogue impersonation of vault owner", role: "Rogue attacker",
        note: "The rogue wallet paid the fee and named the vault owner to rotate the agent and raise the cap, without the owner's signature. The program returned NotSigner (2).",
        ix: unsigned(await S.buildUpdateTreasuryAgentIx({
          ownerAuthority: creator.address, auctionId, mint, newAgentSpender: rogue.address,
          newEpochSpendCap: LOCKED, programId,
        })),
      },
    ];

    // 5. Submit real transactions with preflight disabled. Wait for all of them,
    // even if one returns an unexpected result, before reading the final state.
    const pending = [];
    let submitError = null;
    for (const [i, c] of cases.entries()) {
      try {
        pending.push(await submit("Attack " + (i + 1) + ": " + c.name, c.wallet, c.ix, DEMO_ATTACKS[i].code));
      } catch (e) {
        submitError = e;
        break;
      }
    }
    const settled = await Promise.allSettled(pending.map((p) => finalize(p)));

    // 6. Record and verify the state after the attacks.
    const after = await readDemoSnapshot(rpc, addresses);
    console.log("After: " + after.tokenBalance + " base units; totalSpent = " + after.treasury.totalSpent);
    assert.equal(after.tokenBalance, before.tokenBalance);
    assert.equal(after.tokenBalance, "500000000000");
    assert.equal(BigInt(after.treasury.totalSpent), 0n);
    assertDemoSnapshot(after, identity, before);
    if (submitError) throw submitError;
    const rejected = settled.find((s) => s.status === "rejected");
    if (rejected) throw rejected.reason;

    const attacks = settled.map((s, i) => ({
      ...s.value,
      id: DEMO_ATTACKS[i].id,
      name: cases[i].name,
      attackerRole: cases[i].role,
      instruction: DEMO_ATTACKS[i].instruction,
      feePayer: cases[i].wallet.address,
      errorCode: s.value.metaError.InstructionError[1].Custom,
      errorName: DEMO_ERRORS[s.value.metaError.InstructionError[1].Custom],
      note: cases[i].note,
    }));

    const [creatorBid] = await S.bidPda(auctionId, creator.address, programId);
    assert.equal(await account(creatorBid), null, "Creator bid account should not exist");
    const finalAuction = S.decodeAuction((await required(auctionAddress, programId)).bytes, auctionAddress);
    assert.equal(finalAuction.bidderCount, 0);

    receipt = {
      schemaVersion: 1,
      cluster: "devnet",
      rpc: RPC,
      programId,
      generatedAt: new Date().toISOString(),
      auctionId: auctionId.toString(),
      addresses,
      auction: {
        saleSupply: SALE.toString(),
        maxBudget: "2000000",
        commitDeadline: commitDeadline.toString(),
        revealDeadline: revealDeadline.toString(),
      },
      setup,
      before,
      attacks,
      after,
      integrity: {
        unchanged: true,
        beforeBalance: before.tokenBalance,
        afterBalance: after.tokenBalance,
        totalSpent: after.treasury.totalSpent,
      },
      cleanup,
    };
  } catch (e) {
    failure = e;
  } finally {
    // 7. Return leftover Devnet SOL, including after a failed or interrupted run.
    cleaningUp = true;
    if (fundingAttempted) {
      for (const wallet of [agent, rogue]) {
        try {
          const result = await reclaim(wallet, creator);
          if (result) cleanup.push(result);
        } catch (e) {
          console.error("Cleanup failed for " + wallet.address + ": " + e.message);
          failure ??= e;
        }
      }
    }
  }
  if (failure) throw failure;

  // 8. Save only public, verified receipt data.
  receipt.generatedAt = new Date().toISOString();
  validateDemoReceipt(receipt);
  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true });
    const temp = options.out + "." + process.pid + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
      fs.renameSync(temp, options.out);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    console.log("Saved verified receipts to " + options.out);
  }
  console.log(JSON.stringify({ auctionId: receipt.auctionId, addresses: receipt.addresses, integrity: receipt.integrity }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      interrupted = true;
      console.error("Stopping; returning leftover Devnet SOL from ephemeral wallets.");
    });
  }
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : "Demo failed");
    process.exitCode = 1;
  });
}
