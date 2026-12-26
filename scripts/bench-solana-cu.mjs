#!/usr/bin/env node
// Reproducible SBF compute-unit benchmark on an isolated local solana-test-validator.
// Usage: node --experimental-strip-types scripts/bench-solana-cu.mjs [--skip-build] [--out <file.json>]
// Uses only Node built-ins and existing repository helpers. Never connects to a public cluster.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as S from "../packages/web/src/solana/devnet.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const crate = path.join(root, "packages/contracts-solana");
const binary = path.join(crate, "target/deploy/ciphdocks_solana.so");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
if (outIndex >= 0 && !args[outIndex + 1]) throw new Error("--out requires a file path");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--skip-build") continue;
  if (args[i] === "--out") { i++; continue; }
  throw new Error("Unknown argument: " + args[i]);
}
const outFile = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, argv, env = process.env) =>
  execFileSync(cmd, argv, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const env = { ...process.env };
const platform = path.join(os.homedir(), ".cache/solana");
if (!env.RUSTC && fs.existsSync(platform)) {
  const versions = fs.readdirSync(platform).filter((v) => fs.existsSync(path.join(platform, v, "platform-tools/rust/bin/rustc")));
  versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (versions.length) {
    env.PATH = path.join(platform, versions.at(-1), "platform-tools/rust/bin") + path.delimiter + env.PATH;
  }
}
if (!args.includes("--skip-build")) {
  execFileSync("cargo-build-sbf", ["--no-rustup-override", "--skip-tools-install", "--features", "sbf"], {
    cwd: crate, env, stdio: ["ignore", "inherit", "inherit"],
  });
}
const programBytes = fs.readFileSync(binary);

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { raw, privateKey, address: S.encodeBase58(raw) };
}
const creator = wallet(), bidder = wallet(), bidder2 = wallet(), agent = wallet(), agent2 = wallet();
const programId = wallet().address;
const usdc = S.SOLANA_DEVNET_USDC_MINT;
const launch = wallet().address;
const atomicLaunch = wallet().address;
const TOKEN = S.SPL_TOKEN_PROGRAM_ID;
const CLOCK = "SysvarC1ock11111111111111111111111111111111";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ciphdocks-cu-"));
const fixtureDir = path.join(tmp, "accounts");
fs.mkdirSync(fixtureDir);
let validator = null;
let cleaning = null;

async function cleanup() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    if (validator && validator.exitCode === null && validator.signalCode === null) {
      const exited = new Promise((r) => validator.once("exit", r));
      validator.kill("SIGTERM");
      const timer = setTimeout(() => validator.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  })();
  return cleaning;
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { cleanup().finally(() => process.exit(130)); });
}

function fixture(pubkey, owner, data, lamports = 10_000_000) {
  fs.writeFileSync(path.join(fixtureDir, pubkey + ".json"), JSON.stringify({
    pubkey,
    account: { lamports, data: [Buffer.from(data).toString("base64"), "base64"], owner, executable: false, rentEpoch: 0, space: data.length },
  }));
}
function mintData(authority, supply) {
  const d = Buffer.alloc(82);
  if (authority) {
    d.writeUInt32LE(1, 0);
    authority.raw.copy(d, 4);
  }
  d.writeBigUInt64LE(supply, 36);
  d[44] = 6;
  d[45] = 1;
  return d;
}
function tokenData(mint, owner, amount = 0n) {
  const d = Buffer.alloc(165);
  Buffer.from(S.decodePubkey(mint)).copy(d, 0);
  Buffer.from(S.decodePubkey(owner)).copy(d, 32);
  d.writeBigUInt64LE(amount, 64);
  d[108] = 1;
  return d;
}
function le(n, signed = false) {
  const b = Buffer.alloc(8);
  if (signed) b.writeBigInt64LE(BigInt(n)); else b.writeBigUInt64LE(BigInt(n));
  return b;
}

async function freePorts() {
  // The websocket RPC uses rpc-port + 1.
  for (let attempt = 0; attempt < 100; attempt++) {
    const base = 18000 + Math.floor(Math.random() * 300) * 10;
    const ports = [base, base + 1, base + 2, base + 3];
    const servers = [];
    try {
      for (const p of ports) {
        await new Promise((resolve, reject) => {
          const s = net.createServer();
          servers.push(s);
          s.on("error", reject);
          s.listen(p, "127.0.0.1", resolve);
        });
      }
      return ports;
    } catch {
      // Try another range.
    } finally {
      await Promise.all(servers.map((s) => new Promise((r) => (s.listening ? s.close(r) : r()))));
    }
  }
  throw new Error("Could not find free local ports");
}

let rpcUrl;
async function rpc(method, params = []) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(method + ": " + JSON.stringify(body.error));
  return body.result;
}
async function account(address) {
  const { value } = await rpc("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
  if (!value) return null;
  return { owner: value.owner, data: Buffer.from(value.data[0], "base64") };
}
async function data(address) {
  const a = await account(address);
  assert(a, "Missing account " + address);
  return a.data;
}
async function balance(address) { return (await data(address)).readBigUInt64LE(64); }
async function chainTime() { return (await data(CLOCK)).readBigInt64LE(32); }
async function waitUntil(ts) {
  const limit = Date.now() + 120_000;
  while ((await chainTime()) < ts) {
    if (Date.now() > limit) throw new Error("Timed out waiting for local chain clock");
    await sleep(500);
  }
}

const results = [];
async function send(label, signer, instructions, { measure = false, expectedError = null, scenario = "" } = {}) {
  const list = Array.isArray(instructions) ? instructions : [instructions];
  const { value: latest } = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
  const tx = Buffer.from(S.compileLegacyTransaction({
    feePayer: signer.address, recentBlockhash: latest.blockhash, instructions: list,
  }), "base64");
  sign(null, tx.subarray(65), signer.privateKey).copy(tx, 1);
  const signature = await rpc("sendTransaction", [
    tx.toString("base64"), { encoding: "base64", skipPreflight: expectedError !== null, preflightCommitment: "confirmed" },
  ]);
  const limit = Date.now() + 60_000;
  let confirmed = null;
  while (Date.now() < limit) {
    confirmed = await rpc("getTransaction", [signature, {
      encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0,
    }]);
    if (confirmed) break;
    await sleep(250);
  }
  assert(confirmed, label + ": transaction was not confirmed");
  const meta = confirmed.meta;
  if (expectedError === null) {
    assert.equal(meta.err, null, label + " failed: " + JSON.stringify(meta.err) + "\n" + (meta.logMessages || []).join("\n"));
  } else {
    assert.deepEqual(meta.err, { InstructionError: [0, { Custom: expectedError }] }, label + ": unexpected result");
  }
  if (measure) {
    const cu = meta.computeUnitsConsumed;
    assert(Number.isInteger(cu) && cu > 0, label + ": no compute units reported");
    const line = (meta.logMessages || []).find((l) => l.startsWith("Program " + programId + " consumed "));
    assert(line, label + ": missing program compute log");
    const logged = Number(line.match(/consumed (\d+) of/)[1]);
    assert.equal(logged, cu, label + ": transaction and instruction compute units differ");
    results.push({
      instruction: label,
      computeUnits: cu,
      percentOf200k: Number((cu / 2000).toFixed(2)),
      outcome: expectedError === null ? "success" : "Custom(" + expectedError + ")",
      scenario,
      signature,
    });
    console.error(label.padEnd(34) + String(cu).padStart(7) + " CU  " + results.at(-1).outcome);
  }
  return confirmed;
}

async function main() {
  const tokens = new Map();
  for (const w of [creator, bidder, bidder2, agent, agent2]) {
    fixture(w.address, S.SYSTEM_PROGRAM_ID, Buffer.alloc(0), 10_000_000_000);
    const u = wallet().address, l = wallet().address;
    fixture(u, TOKEN, tokenData(usdc, w.address));
    fixture(l, TOKEN, tokenData(launch, w.address));
    tokens.set(w, { u, l });
  }
  // The program pins this mint address. Locally it is a fresh test mint controlled
  // by an ephemeral key; no public-network account is cloned or contacted.
  fixture(usdc, TOKEN, mintData(creator, 0n));
  fixture(launch, TOKEN, mintData(creator, 0n));
  fixture(atomicLaunch, TOKEN, mintData(creator, 0n));
  const creatorAtomicAta = wallet().address;
  fixture(creatorAtomicAta, TOKEN, tokenData(atomicLaunch, creator.address));

  // Auction 2 gets a post-cliff treasury fixture. The real 365-day cliff remains
  // unchanged in the program. Tokens are minted below into this fixture vault.
  const id = 1n, fixtureId = 2n;
  const [ft, ftBump] = await S.treasuryPda(fixtureId, launch, programId);
  const [fv, fvBump] = await S.treasuryVaultPda(fixtureId, launch, programId);
  const wall = BigInt(Math.floor(Date.now() / 1000));
  const pastCliff = wall - 10n;
  const pastCreated = pastCliff - S.MIN_TREASURY_CLIFF_SECS;
  const treasuryFixture = Buffer.concat([
    Buffer.from([S.TAG_TREASURY]), le(fixtureId),
    Buffer.from(S.decodePubkey(launch)), creator.raw, agent.raw,
    le(100_000), le(pastCliff, true), le(pastCreated, true), le(86_400, true),
    le(10_000), le(0), le(0), le(0), Buffer.from([ftBump, fvBump]),
  ]);
  assert.equal(treasuryFixture.length, S.TREASURY_LEN);
  fixture(ft, programId, treasuryFixture);
  fixture(fv, TOKEN, tokenData(launch, ft));

  const [rpcPort, , faucetPort, gossipPort] = await freePorts();
  rpcUrl = "http://127.0.0.1:" + rpcPort;
  const logPath = path.join(tmp, "validator.log");
  const log = fs.openSync(logPath, "w");
  validator = spawn("solana-test-validator", [
    "--ledger", path.join(tmp, "ledger"), "--reset", "--quiet",
    "--bind-address", "127.0.0.1",
    "--rpc-port", String(rpcPort), "--faucet-port", String(faucetPort), "--gossip-port", String(gossipPort),
    "--mint", creator.address,
    "--bpf-program", programId, binary,
    "--account-dir", fixtureDir,
  ], { cwd: tmp, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  let spawnError = null;
  validator.on("error", (e) => { spawnError = e; });
  const startLimit = Date.now() + 90_000;
  for (;;) {
    if (spawnError) throw spawnError;
    if (validator.exitCode !== null) throw new Error("Validator exited:\n" + fs.readFileSync(logPath, "utf8").slice(-4000));
    try {
      await rpc("getHealth");
      if (await account(programId)) break;
    } catch { /* still starting */ }
    if (Date.now() > startLimit) throw new Error("Validator did not start:\n" + fs.readFileSync(logPath, "utf8").slice(-4000));
    await sleep(500);
  }

  const deployed = await account(programId);
  let loadedBytes = deployed.data;
  if (deployed.owner === "BPFLoaderUpgradeab1e11111111111111111111111") {
    assert.equal(deployed.data.readUInt32LE(0), 2);
    const programData = await account(S.encodeBase58(deployed.data.subarray(4, 36)));
    assert(programData);
    assert.equal(programData.data.readUInt32LE(0), 3);
    loadedBytes = programData.data.subarray(45);
  }
  assert(loadedBytes.subarray(0, programBytes.length).equals(programBytes), "Loaded program differs from the built SBF binary");
  assert(loadedBytes.subarray(programBytes.length).every((b) => b === 0), "Unexpected extra program bytes");

  // Wait until the validator has produced confirmed blocks and built-in programs are active.
  const readyLimit = Date.now() + 60_000;
  while ((await rpc("getSlot", [{ commitment: "confirmed" }])) < 2) {
    if (Date.now() > readyLimit) throw new Error("Validator did not produce confirmed slots");
    await sleep(500);
  }

  const mintTo = (mint, destination, amount) => S.buildMintToIx({ mint, destination, authority: creator.address, amount });
  await send("mint USDC", creator, [bidder, bidder2].map((w) => mintTo(usdc, tokens.get(w).u, 10_000_000n)));
  await send("mint launch tokens", creator, [
    mintTo(launch, tokens.get(creator).l, 900_000n),
    mintTo(launch, fv, 100_000n),
    S.buildRevokeMintAuthorityIx({ mint: launch, currentAuthority: creator.address }),
    mintTo(atomicLaunch, creatorAtomicAta, 1_000_000n),
    S.buildRevokeMintAuthorityIx({ mint: atomicLaunch, currentAuthority: creator.address }),
  ]);
  assert.equal((await data(launch)).readUInt32LE(0), 0);
  await send("initialize", creator, await S.buildInitializeIx({ payer: creator.address, pauseAuthority: creator.address, programId }));

  const now = await chainTime();
  const commitDeadline = now + 30n;
  const revealDeadline = now + 60n;
  const create = (auctionId, saleSupply) => S.buildCreateForwardLaunchIx({
    seller: creator.address, auctionId, launchMint: launch, sellerLaunchAta: tokens.get(creator).l,
    saleSupply, maxBudget: 1_000_000n, commitDeadline, revealDeadline, programId,
  });
  await send("CreateAuction", creator, await create(id, 300_000n), {
    measure: true, scenario: "Forward launch; 300,000 of 1,000,000 tokens",
  });
  await send("CreateAuction (fixture auction)", creator, await create(fixtureId, 200_000n));

  await send("CreateTreasuryVault", creator, await S.buildCreateTreasuryVaultIx({
    ownerAuthority: creator.address, auctionId: id, mint: launch, ownerTokenAta: tokens.get(creator).l,
    lockedAmount: 400_000n, cliffTs: (await chainTime()) + S.MIN_TREASURY_CLIFF_SECS + 5n,
    agentSpender: agent.address, epochDurationSecs: 86_400n, epochSpendCap: 10_000n, programId,
  }), { measure: true, scenario: "New treasury; 365-day cliff; 400,000 tokens locked" });

  const atomicId = 3n;
  await send("CreateFairLaunchAtomic", creator, await S.buildCreateFairLaunchAtomicIx({
    seller: creator.address, auctionId: atomicId, launchMint: atomicLaunch, sellerLaunchAta: creatorAtomicAta,
    saleSupply: 300_000n, maxBudget: 1_000_000n, commitDeadline, revealDeadline,
    lockedAmount: 700_000n, cliffTs: (await chainTime()) + S.MIN_TREASURY_CLIFF_SECS + 5n,
    agentSpender: agent.address, epochDurationSecs: 86_400n, epochSpendCap: 10_000n, programId,
  }), { measure: true, scenario: "Atomic auction + 365d treasury; 300k sale + 700k locked (0 unlocked)" });
  assert.equal(await balance(creatorAtomicAta), 0n, "Creator must end with 0 unlocked tokens after atomic launch");

  const spend = (auctionId, amount) => S.buildTreasuryAgentSpendIx({
    agentSpender: agent.address, auctionId, mint: launch, destination: tokens.get(agent).l, amount, programId,
  });
  const withdraw = (auctionId, amount) => S.buildWithdrawTreasuryIx({
    ownerAuthority: creator.address, auctionId, mint: launch, destination: tokens.get(creator).l, amount, programId,
  });
  await send("TreasuryAgentSpend (pre-cliff)", agent, await spend(id, 1_000n), {
    measure: true, expectedError: 46, scenario: "Rejected before the real 365-day cliff",
  });
  await send("WithdrawTreasury (pre-cliff)", creator, await withdraw(id, 1_000n), {
    measure: true, expectedError: 46, scenario: "Rejected before the real 365-day cliff",
  });

  const bids = [[bidder, 400_000n], [bidder2, 300_000n]];
  for (const [i, [w, amount]] of bids.entries()) {
    const salt = randomBytes(32);
    salt[0] = 0; // Keep the salt canonical in the BN254 scalar field.
    w.salt = salt;
    const commitment = await S.computeSolanaBidCommitment({ auctionId: id, bidder: w.address, amount, salt, programId });
    await send(i === 0 ? "CommitBid" : "CommitBid (second bidder)", w, await S.buildCommitBidIx({
      bidder: w.address, auctionId: id, commitment, bidderUsdcAta: tokens.get(w).u, programId,
    }), { measure: true, scenario: (i === 0 ? "First" : "Second") + " bidder; escrows 1,000,000 USDC base units" });
  }

  await send("UpdateTreasuryAgent", creator, await S.buildUpdateTreasuryAgentIx({
    ownerAuthority: creator.address, auctionId: id, mint: launch,
    newAgentSpender: agent2.address, newEpochSpendCap: 20_000n, programId,
  }), { measure: true, scenario: "Owner rotates agent and changes cap before the cliff" });

  await send("TreasuryAgentSpend", agent, await spend(fixtureId, 1_000n), {
    measure: true, scenario: "Successful post-cliff spend from local fixture treasury",
  });
  await send("WithdrawTreasury", creator, await withdraw(fixtureId, 2_000n), {
    measure: true, scenario: "Successful post-cliff owner withdrawal from local fixture treasury",
  });
  assert.equal(await balance(fv), 97_000n);
  assert.equal(await balance(tokens.get(agent).l), 1_000n);

  await waitUntil(commitDeadline);
  for (const [i, [w, amount]] of bids.entries()) {
    await send(i === 0 ? "RevealBid" : "RevealBid (second bidder)", w, await S.buildRevealBidIx({
      bidder: w.address, auctionId: id, amount, salt: w.salt, programId,
    }), { measure: true, scenario: (i === 0 ? "First" : "Second") + " bidder reveals correct amount and salt" });
  }

  await waitUntil(revealDeadline);
  await send("ClearAuction", creator, await S.buildClearAuctionIx({
    caller: creator.address, auctionId: id, biddersInCommitOrder: [bidder.address, bidder2.address], programId,
  }), { measure: true, scenario: "Two revealed bids" });

  await send("SettleBid", bidder, await S.buildSettleBidIx({
    bidder: bidder.address, auctionId: id, launchMint: launch, programId,
  }), { measure: true, scenario: "First winning bidder; creates USDC refund and launch-token credits" });
  await send("SettleBid (second bidder)", bidder2, await S.buildSettleBidIx({
    bidder: bidder2.address, auctionId: id, launchMint: launch, programId,
  }), { measure: true, scenario: "Second winning bidder; creates two credits" });

  await send("SettleCreator", creator, await S.buildSettleCreatorIx({
    creator: creator.address, auctionId: id, launchMint: launch, programId,
  }), { measure: true, scenario: "Creates USDC proceeds and unsold-token credits" });

  await send("Claim", bidder, await S.buildClaimIx({
    owner: bidder.address, auctionId: id, mint: launch, destinationAta: tokens.get(bidder).l, programId,
  }), { measure: true, scenario: "Bidder claims allocated launch tokens" });
  await send("Claim (USDC)", bidder, await S.buildClaimIx({
    owner: bidder.address, auctionId: id, mint: usdc, destinationAta: tokens.get(bidder).u, programId,
  }), { measure: true, scenario: "Bidder claims USDC refund" });

  for (const [w, mints] of [[bidder2, [launch, usdc]], [creator, [launch, usdc]]]) {
    for (const mint of mints) {
      await send("remaining claim", w, await S.buildClaimIx({
        owner: w.address, auctionId: id, mint, destinationAta: mint === launch ? tokens.get(w).l : tokens.get(w).u, programId,
      }));
    }
  }
  const [v] = await S.vaultPda(id, programId);
  const [lv] = await S.launchVaultPda(id, programId);
  const [tv] = await S.treasuryVaultPda(id, launch, programId);
  assert.equal(await balance(v), 0n);
  assert.equal(await balance(lv), 0n);
  assert.equal(await balance(tv), 400_000n);
  // Uniform pro-rata allocation on 300,000 tokens (bids: 400,000 + 300,000 = 700,000):
  // floor(300,000 * 400,000 / 700,000) = 171,428; floor(300,000 * 300,000 / 700,000) = 128,571.
  assert.equal(await balance(tokens.get(bidder).l), 171_428n);
  assert.equal(await balance(tokens.get(bidder2).l), 128_571n);

  const order = ["CreateAuction", "CommitBid", "RevealBid", "ClearAuction", "SettleBid", "SettleCreator",
    "Claim", "CreateTreasuryVault", "TreasuryAgentSpend", "WithdrawTreasury", "UpdateTreasuryAgent"];
  const primary = order.map((name) => {
    const row = results.find((r) => r.instruction === name);
    assert(row, "Missing measurement for " + name);
    return row;
  });
  const additional = results.filter((r) => !primary.includes(r));
  const version = (cmd, argv = ["--version"], e = process.env) => {
    try { return run(cmd, argv, e).split("\n").filter((l) => !l.startsWith("warning:")).join(" "); }
    catch { return "unavailable"; }
  };
  const report = {
    binary: {
      bytes: programBytes.length,
      sha256: createHash("sha256").update(programBytes).digest("hex"),
    },
    toolchain: {
      solana: version("solana"),
      testValidator: version("solana-test-validator"),
      cargoBuildSbf: version("cargo-build-sbf"),
      sbfRustc: version(env.RUSTC || "rustc", ["--version"], env),
      cargo: version("cargo"),
      node: process.version,
    },
    primary,
    additional,
  };
  const table = (rows) => [
    "| Instruction | CU | % of 200,000 CU | Result | Scenario |",
    "| --- | ---: | ---: | --- | --- |",
    ...rows.map((r) => "| " + [r.instruction, r.computeUnits.toLocaleString("en-US"), r.percentOf200k.toFixed(2) + "%", r.outcome, r.scenario].join(" | ") + " |"),
  ].join("\n");
  console.log(table(primary));
  console.log("");
  console.log(table(additional));
  console.log("");
  console.log(JSON.stringify({ binary: report.binary, toolchain: report.toolchain }, null, 2));
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n");
}

try {
  await main();
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await cleanup();
}
