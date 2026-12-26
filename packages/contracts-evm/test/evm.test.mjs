// EVM tests for CiphDocks Base contracts on a local EVM (@ethereumjs/vm)
// configured with Base Sepolia chain ID 84532. Uses real Groth16 proofs.
// Includes adversarial cybersecurity exploit-regression tests.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { Common, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "../../../node_modules/.pnpm/@ethereumjs+block@10.2.0/node_modules/@ethereumjs/block/dist/esm/index.js";
import { proveBid, toEvmCalldata, terminateProver } from "../../prover/src/index.ts";
import { createCode } from "../../../node_modules/circomlibjs/src/poseidon_gencontract.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ART = resolve(HERE, "../artifacts");
const CHAIN_ID = 84532n;
const BN254_FR = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const artifact = (n) => JSON.parse(readFileSync(resolve(ART, n + ".json"), "utf8"));

const keys = {
  seller: "0x" + "a1".repeat(32),
  poster: "0x" + "a2".repeat(32),
  alice: "0x" + "b1".repeat(32),
  bob: "0x" + "b2".repeat(32),
  carol: "0x" + "b3".repeat(32),
  agentOwner: "0x" + "c1".repeat(32),
  newOwner: "0x" + "c2".repeat(32),
  stranger: "0x" + "d1".repeat(32),
};
const wallets = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, new ethers.Wallet(v)]));
const addr = Object.fromEntries(Object.entries(wallets).map(([k, w]) => [k, w.address]));

let vm, common;
const caller = createAddressFromString("0x" + "11".repeat(20));

async function deploy(name, args = [], codeOverride) {
  const art = codeOverride ? { abi: [], bytecode: codeOverride } : artifact(name);
  const iface = new ethers.Interface(art.abi);
  const data = art.bytecode + (args.length ? iface.encodeDeploy(args).slice(2) : "");
  const res = await vm.evm.runCall({ caller, data: hexToBytes(data), gasLimit: 30_000_000n, block: currentBlock });
  if (res.execResult.exceptionError) throw new Error("deploy " + name + " failed: " + res.execResult.exceptionError.error);
  return { address: res.createdAddress.toString(), iface, name };
}

async function send(c, fn, args = [], from = "stranger") {
  const data = c.iface.encodeFunctionData(fn, args);
  const res = await vm.evm.runCall({
    caller: createAddressFromString(addr[from] ?? from),
    to: createAddressFromString(c.address),
    data: hexToBytes(data),
    gasLimit: 30_000_000n,
    block: currentBlock,
  });
  if (res.execResult.exceptionError) {
    let reason = res.execResult.exceptionError.error;
    const ret = bytesToHex(res.execResult.returnValue);
    if (ret && ret !== "0x") {
      try { reason = c.iface.parseError(ret)?.name ?? ret; } catch { reason = ret.slice(0, 10); }
    }
    return { ok: false, reason, gas: res.execResult.executionGasUsed };
  }
  const decoded = c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  return { ok: true, value: decoded.length === 1 ? decoded[0] : decoded, gas: res.execResult.executionGasUsed };
}

async function must(c, fn, args = [], from = "stranger") {
  const r = await send(c, fn, args, from);
  assert.equal(r.ok, true, fn + " failed: " + r.reason);
  return r.value;
}

async function expectRevert(c, fn, args, from, reason) {
  const r = await send(c, fn, args, from);
  assert.equal(r.ok, false, fn + " unexpectedly succeeded");
  if (reason) assert.equal(r.reason, reason, fn + " reverted with " + r.reason);
}

let currentTime = 0n;
let currentBlock;
async function setTime(ts) {
  currentTime = BigInt(ts);
  currentBlock = createBlock({ header: { timestamp: currentTime, number: 1n, gasLimit: 30_000_000n } }, { common });
}
async function now() {
  return Number(currentTime);
}

let usdc, launch, seeder, verifier, poseidon, escrow;
const T0 = 1_800_000_000;

test.before(async () => {
  common = new Common({ chain: { ...((await import("@ethereumjs/common")).Sepolia), chainId: 84532, name: "base-sepolia" }, hardfork: Hardfork.Cancun });
  vm = await createVM({ common });
  await setTime(T0);
  usdc = await deploy("MockERC20", ["USDC"]);
  launch = await deploy("MockERC20", ["LAUNCH"]);
  seeder = await deploy("MockLpSeeder");
  verifier = await deploy("CiphDocksBidVerifier");
  const poseidonCode = createCode(6);
  poseidon = await deploy("poseidon6", [], poseidonCode.startsWith("0x") ? poseidonCode : "0x" + poseidonCode);
  escrow = await deploy("CiphDocksAuctionEscrow", [usdc.address, verifier.address, poseidon.address, seeder.address, addr.seller]);

  for (const who of ["alice", "bob", "carol", "poster", "seller", "stranger"]) {
    await must(usdc, "mint", [addr[who], 10_000_000n]);
    await must(usdc, "approve", [escrow.address, ethers.MaxUint256], who);
  }
  await must(launch, "mint", [addr.seller, 10_000_000n]);
  await must(launch, "approve", [escrow.address, ethers.MaxUint256], "seller");
});

test.after(async () => { await terminateProver(); });

function bidderHashOf(who) {
  return BigInt(addr[who] ?? who);
}

async function makeProof(auctionId, who, amount, maxBudget, salt, overrides = {}) {
  const pub = {
    chainId: overrides.chainId ?? CHAIN_ID,
    contractId: overrides.contractId ?? BigInt(escrow.address),
    auctionId: overrides.auctionId ?? BigInt(auctionId),
    maxBudget,
    bidderHash: overrides.bidderHash ?? bidderHashOf(who),
  };
  const p = await proveBid({ bidAmount: amount, salt }, pub);
  const cd = toEvmCalldata(p.proof, p.publicSignals);
  return { commitment: p.commitment, cd, pub };
}

const bal = async (token, who) => must(token, "balanceOf", [addr[who] ?? who]);

// ------------------------------------------------------------ forward launch

let fwd;
const F = { supply: 1_000n, cap: 10_000n, commit: T0 + 100, reveal: T0 + 200 };
const bids = {
  alice: { price: 10n, salt: 111n },
  bob: { price: 8n, salt: 222n },
  carol: { price: 5n, salt: 333n },
};

test("forward: create launch with LP config deposits sale supply + LP reserve", async () => {
  const before = await bal(launch, "seller");
  fwd = await must(escrow, "createForwardLaunch", [
    launch.address, F.supply, F.cap, F.commit, F.reveal, [2000, 500n, 0, 2_000n],
  ], "seller");
  assert.equal(fwd, 1n);
  assert.equal(before - (await bal(launch, "seller")), 1_500n);
});

test("forward: commit with real proof escrows the USDC cap", async () => {
  for (const who of ["alice", "bob", "carol"]) {
    const p = await makeProof(fwd, who, bids[who].price, F.cap, bids[who].salt);
    bids[who].commitment = p.commitment;
    bids[who].proof = p;
    const before = await bal(usdc, who);
    await must(escrow, "commitBid", [fwd, p.commitment, p.cd.pA, p.cd.pB, p.cd.pC], who);
    assert.equal(before - (await bal(usdc, who)), F.cap);
  }
});

test("forward: proof bound to another chain, contract, auction, or bidder is rejected", async () => {
  const other = await makeProof(fwd, "stranger", 7n, F.cap, 9n, { chainId: 8453n });
  await expectRevert(escrow, "commitBid", [fwd, other.commitment, other.cd.pA, other.cd.pB, other.cd.pC], "stranger", "InvalidProof");
  const otherC = await makeProof(fwd, "stranger", 7n, F.cap, 9n, { contractId: 12345n });
  await expectRevert(escrow, "commitBid", [fwd, otherC.commitment, otherC.cd.pA, otherC.cd.pB, otherC.cd.pC], "stranger", "InvalidProof");
  const otherA = await makeProof(fwd, "stranger", 7n, F.cap, 9n, { auctionId: 99n });
  await expectRevert(escrow, "commitBid", [fwd, otherA.commitment, otherA.cd.pA, otherA.cd.pB, otherA.cd.pC], "stranger", "InvalidProof");
  // EXPLOIT REGRESSION (F-01): stranger tries to front-run / replay alice's valid proof
  const stolen = bids.alice.proof;
  await expectRevert(escrow, "commitBid", [fwd, stolen.commitment, stolen.cd.pA, stolen.cd.pB, stolen.cd.pC], "stranger", "InvalidProof");
});

test("forward: duplicate bid rejected", async () => {
  const p = bids.alice.proof;
  await expectRevert(escrow, "commitBid", [fwd, p.commitment, p.cd.pA, p.cd.pB, p.cd.pC], "alice", "AlreadyBid");
});

test("forward: reveal checks commitment, window, and canonical salt", async () => {
  await expectRevert(escrow, "revealBid", [fwd, bids.alice.price, bids.alice.salt], "alice", "RevealNotOpen");
  await setTime(F.commit + 1);
  // EXPLOIT REGRESSION (F-04): non-canonical salt >= BN254_FR rejected
  await expectRevert(escrow, "revealBid", [fwd, bids.alice.price, bids.alice.salt + BN254_FR], "alice", "InvalidReveal");
  await expectRevert(escrow, "revealBid", [fwd, bids.alice.price + 1n, bids.alice.salt], "alice", "CommitmentMismatch");
  for (const who of ["alice", "bob", "carol"]) {
    await must(escrow, "revealBid", [fwd, bids[who].price, bids[who].salt], who);
  }
});

test("forward: uniform clearing price, pro-rata fill, pull refunds", async () => {
  await expectRevert(escrow, "clear", [fwd], "stranger", "ClearTooEarly");
  await setTime(F.reveal + 1);
  await must(escrow, "clear", [fwd], "stranger");
  const a = await must(escrow, "getAuction", [fwd]);
  assert.equal(a.clearingPrice, 10n);
  assert.equal(a.soldTokens, 1000n);
  assert.equal(a.raisedUsdc, 10_000n);
  assert.equal(a.lpStatus, 1n);
  assert.equal(a.lpUsdcReserved, 2_000n);

  const aliceBefore = await bal(launch, "alice");
  assert.equal(await must(escrow, "claim", [fwd, launch.address], "alice"), 1000n);
  assert.equal((await bal(launch, "alice")) - aliceBefore, 1000n);
  await expectRevert(escrow, "claim", [fwd, usdc.address], "alice", "NothingToClaim");
  assert.equal(await must(escrow, "claim", [fwd, usdc.address], "bob"), 10_000n);
  assert.equal(await must(escrow, "claim", [fwd, usdc.address], "carol"), 10_000n);
  assert.equal(await must(escrow, "claim", [fwd, usdc.address], "seller"), 8_000n);
});

test("LP: seed reserves go to seeder and LP tokens are locked, no withdrawal path", async () => {
  await must(escrow, "seedLp", [fwd], "stranger");
  const a = await must(escrow, "getAuction", [fwd]);
  assert.equal(a.lpStatus, 2n);
  assert.equal(a.lpAmount, 2_500n);
  assert.equal(await must(escrow, "lockedLpBalance", [a.lpToken]), 2_500n);
  const lpToken = { address: a.lpToken, iface: usdc.iface };
  assert.equal(await bal(lpToken, escrow.address), 2_500n);
  await expectRevert(escrow, "seedLp", [fwd], "stranger", "LpAlreadySettled");
  const fns = escrow.iface.fragments.filter((f) => f.type === "function").map((f) => f.name.toLowerCase());
  for (const n of fns) {
    assert.ok(!/(withdraw|sweep|rescue|drain|skim)/.test(n), "unexpected admin function " + n);
  }
});

test("pause blocks only new auctions", async () => {
  await expectRevert(escrow, "setPauseNewAuctions", [true], "stranger", "Unauthorized");
  await must(escrow, "setPauseNewAuctions", [true], "seller");
  await expectRevert(escrow, "createReverseAuction", [1000n, T0 + 10_000, T0 + 20_000], "poster", "Paused");
  await expectRevert(escrow, "createForwardLaunch", [launch.address, 10n, 10n, T0 + 10_000, T0 + 20_000, [0, 0n, 0, 0n]], "seller", "Paused");
  await expectRevert(escrow, "claim", [fwd, usdc.address], "bob", "NothingToClaim");
});

// --------------------------------------------------------- reverse auction

let rev;
const R = {};

test("reverse: poster escrows budget; agents commit proofs and reveal; lowest wins", async () => {
  await must(escrow, "setPauseNewAuctions", [false], "seller");
  const t = await now();
  R.commit = t + 100; R.reveal = t + 200;
  rev = await must(escrow, "createReverseAuction", [5_000n, R.commit, R.reveal], "poster");
  const agents = { alice: { amt: 3_000n, salt: 1n }, bob: { amt: 2_000n, salt: 2n } };
  for (const who of ["alice", "bob"]) {
    const p = await makeProof(rev, who, agents[who].amt, 5_000n, agents[who].salt);
    await must(escrow, "commitBid", [rev, p.commitment, p.cd.pA, p.cd.pB, p.cd.pC], who);
  }
  await setTime(R.commit + 1);
  for (const who of ["alice", "bob"]) await must(escrow, "revealBid", [rev, agents[who].amt, agents[who].salt], who);
  await setTime(R.reveal + 1);
  await must(escrow, "clear", [rev], "stranger");
  const a = await must(escrow, "getAuction", [rev]);
  assert.equal(a.winner.toLowerCase(), addr.bob.toLowerCase());
  assert.equal(a.winningBid, 2_000n);
  assert.equal(await must(escrow, "claim", [rev, usdc.address], "bob"), 2_000n);
  assert.equal(await must(escrow, "claim", [rev, usdc.address], "poster"), 3_000n);
});

test("emergencyCancel is permissionless after timeout and refunds via pull credits", async () => {
  const t = await now();
  const commit = t + 100, reveal = t + 200;
  const id = await must(escrow, "createReverseAuction", [4_000n, commit, reveal], "poster");
  await expectRevert(escrow, "emergencyCancel", [id], "stranger", "CancelTooEarly");
  await setTime(reveal + 24 * 3600 + 1);
  await must(escrow, "emergencyCancel", [id], "stranger");
  assert.equal(await must(escrow, "claim", [id, usdc.address], "poster"), 4_000n);
  await expectRevert(escrow, "emergencyCancel", [id], "stranger", "WrongStatus");
});

test("forward emergencyCancel refunds bidders and seller tokens", async () => {
  const t = await now();
  const commit = t + 100, reveal = t + 200;
  const id = await must(escrow, "createForwardLaunch", [launch.address, 100n, 1_000n, commit, reveal, [0, 0n, 0, 0n]], "seller");
  const p = await makeProof(id, "carol", 5n, 1_000n, 77n);
  await must(escrow, "commitBid", [id, p.commitment, p.cd.pA, p.cd.pB, p.cd.pC], "carol");
  await setTime(reveal + 24 * 3600 + 1);
  await must(escrow, "emergencyCancel", [id], "alice");
  assert.equal(await must(escrow, "claim", [id, usdc.address], "carol"), 1_000n);
  assert.equal(await must(escrow, "claim", [id, launch.address], "seller"), 100n);
});

test("LP release after seed window returns reserved funds to seller", async () => {
  const t = await now();
  const commit = t + 100, reveal = t + 200;
  const id = await must(escrow, "createForwardLaunch", [launch.address, 100n, 1_000n, commit, reveal, [5000, 50n, 1, 10n]], "seller");
  const p = await makeProof(id, "alice", 10n, 1_000n, 78n);
  await must(escrow, "commitBid", [id, p.commitment, p.cd.pA, p.cd.pB, p.cd.pC], "alice");
  await setTime(commit + 1);
  await must(escrow, "revealBid", [id, 10n, 78n], "alice");
  await setTime(reveal + 1);
  await must(escrow, "clear", [id], "stranger");
  await expectRevert(escrow, "releaseUnseededLp", [id], "stranger", "LpWindowOpen");
  await setTime(reveal + 7 * 24 * 3600 + 2);
  await must(escrow, "releaseUnseededLp", [id], "stranger");
  assert.equal(await must(escrow, "claim", [id, usdc.address], "seller"), 1_000n);
  assert.equal(await must(escrow, "claim", [id, launch.address], "seller"), 50n);
});

test("forward: marginal price is shared pro-rata between tied bids", async () => {
  const t = await now();
  const commit = t + 100, reveal = t + 200;
  const cap = 4_000n;
  const id = await must(escrow, "createForwardLaunch", [launch.address, 1_000n, cap, commit, reveal, [0, 0n, 0, 0n]], "seller");
  const plan = { alice: { price: 10n, salt: 901n }, bob: { price: 8n, salt: 902n }, carol: { price: 8n, salt: 903n } };
  for (const who of ["alice", "bob", "carol"]) {
    const p = await makeProof(id, who, plan[who].price, cap, plan[who].salt);
    await must(escrow, "commitBid", [id, p.commitment, p.cd.pA, p.cd.pB, p.cd.pC], who);
  }
  await setTime(commit + 1);
  for (const who of ["alice", "bob", "carol"]) await must(escrow, "revealBid", [id, plan[who].price, plan[who].salt], who);
  await setTime(reveal + 1);
  await must(escrow, "clear", [id], "stranger");
  const a = await must(escrow, "getAuction", [id]);
  assert.equal(a.clearingPrice, 8n);
  assert.equal(a.soldTokens, 1_000n);
  assert.equal(a.raisedUsdc, 8_000n);
  assert.equal(await must(escrow, "claim", [id, launch.address], "alice"), 400n);
  assert.equal(await must(escrow, "claim", [id, launch.address], "bob"), 300n);
  assert.equal(await must(escrow, "claim", [id, launch.address], "carol"), 300n);
  assert.equal(await must(escrow, "claim", [id, usdc.address], "alice"), 800n);
  assert.equal(await must(escrow, "claim", [id, usdc.address], "bob"), 1_600n);
  assert.equal(await must(escrow, "claim", [id, usdc.address], "carol"), 1_600n);
  assert.equal(await must(escrow, "claim", [id, usdc.address], "seller"), 8_000n);
});

// -------------------------------------------- ADVERSARIAL EXPLOIT REGRESSIONS

test("EXPLOIT (F-04): maxBudget > uint64.max rejected so unbiddable auctions cannot be created", async () => {
  const t = await now();
  const huge = (1n << 64n);
  await expectRevert(escrow, "createForwardLaunch", [launch.address, 100n, huge, t + 100, t + 200, [0, 0n, 0, 0n]], "seller", "InvalidAmount");
  await expectRevert(escrow, "createReverseAuction", [huge, t + 100, t + 200], "poster", "InvalidAmount");
});

test("EXPLOIT (F-06): zero-raised forward launch immediately releases LP token reserve to seller", async () => {
  const t = await now();
  const commit = t + 100, reveal = t + 200;
  const id = await must(escrow, "createForwardLaunch", [launch.address, 100n, 1_000n, commit, reveal, [2000, 50n, 0, 10n]], "seller");
  await setTime(reveal + 1);
  await must(escrow, "clear", [id], "stranger");
  const a = await must(escrow, "getAuction", [id]);
  assert.equal(a.lpStatus, 3n); // Released immediately without 7-day lockup
  assert.equal(await must(escrow, "claim", [id, launch.address], "seller"), 150n); // saleSupply + lpTokenReserve
});

test("EXPLOIT (F-07): fee-on-transfer ERC20 rejected on createForwardLaunch", async () => {
  const fot = await deploy("FeeOnTransferERC20");
  await must(fot, "mint", [addr.seller, 10_000n]);
  await must(fot, "approve", [escrow.address, ethers.MaxUint256], "seller");
  const t = await now();
  await expectRevert(escrow, "createForwardLaunch", [fot.address, 1_000n, 1_000n, t + 100, t + 200, [0, 0n, 0, 0n]], "seller", "TransferFailed");
});

test("EXPLOIT (F-07): reentrant ERC20 cannot double-claim via transfer callback", async () => {
  const reTok = await deploy("ReentrantERC20");
  await must(reTok, "mint", [addr.seller, 10_000n]);
  await must(reTok, "approve", [escrow.address, ethers.MaxUint256], "seller");
  const t = await now();
  const commit = t + 100, reveal = t + 200;
  const id = await must(escrow, "createForwardLaunch", [reTok.address, 100n, 1_000n, commit, reveal, [0, 0n, 0, 0n]], "seller");
  await setTime(reveal + 1);
  await must(escrow, "clear", [id], "stranger");

  // Arm reentrant token to call claim() again during seller's claim transfer
  const attackData = escrow.iface.encodeFunctionData("claim", [id, reTok.address]);
  await must(reTok, "arm", [escrow.address, attackData]);
  const before = await bal(reTok, "seller");
  await must(escrow, "claim", [id, reTok.address], "seller");
  assert.equal((await bal(reTok, "seller")) - before, 100n);
  assert.equal(await must(reTok, "reentered"), false);
});

test("EXPLOIT (F-02): malicious LP seeder cannot alias USDC, spoof 0-mint LP, violate minLpOut, or reenter", async () => {
  const badSeeder = await deploy("MaliciousLpSeeder");
  const badEscrow = await deploy("CiphDocksAuctionEscrow", [usdc.address, verifier.address, poseidon.address, badSeeder.address, addr.seller]);
  await must(usdc, "approve", [badEscrow.address, ethers.MaxUint256], "alice");
  await must(launch, "approve", [badEscrow.address, ethers.MaxUint256], "seller");

  const t = await now();
  const commit = t + 100, reveal = t + 200;
  const id = await must(badEscrow, "createForwardLaunch", [launch.address, 100n, 1_000n, commit, reveal, [5000, 100n, 1, 500n]], "seller");
  const p = await makeProof(id, "alice", 10n, 1_000n, 79n, { contractId: BigInt(badEscrow.address) });
  await must(badEscrow, "commitBid", [id, p.commitment, p.cd.pA, p.cd.pB, p.cd.pC], "alice");
  await setTime(commit + 1);
  await must(badEscrow, "revealBid", [id, 10n, 79n], "alice");
  await setTime(reveal + 1);
  await must(badEscrow, "clear", [id], "stranger");

  // Mode 1: return usdc as lpToken (attempting to burn escrowed USDC!) -> InvalidLpToken
  await must(badSeeder, "setMode", [1]);
  await expectRevert(badEscrow, "seedLp", [id], "stranger", "InvalidLpToken");

  // Mode 2: mint 0 new LP tokens -> LpNoLiquidity
  await must(badSeeder, "setMode", [2]);
  await expectRevert(badEscrow, "seedLp", [id], "stranger", "LpNoLiquidity");

  // Mode 3: mint 1 LP (< minLpOut 500) -> LpSlippage
  await must(badSeeder, "setMode", [3]);
  await expectRevert(badEscrow, "seedLp", [id], "stranger", "LpSlippage");

  // Mode 4: attempt to re-enter seedLp during callback -> inner reentrant call fails (ReentrancyGuard), outer succeeds cleanly
  await must(badSeeder, "setMode", [4]);
  const reData = badEscrow.iface.encodeFunctionData("seedLp", [id]);
  await must(badSeeder, "setReenter", [badEscrow.address, reData]);
  await must(badEscrow, "seedLp", [id], "stranger");
  const a = await must(badEscrow, "getAuction", [id]);
  assert.equal(a.lpStatus, 2n); // Seeded once cleanly
});

// ------------------------------------------------------------ agent wallet

let sigVerifier, wallet;

const personal = async (w, digest) => w.signMessage(ethers.getBytes(digest));

test("agent wallet: per-call and rolling 24h caps, rotation keeps address", async () => {
  sigVerifier = await deploy("EcdsaSignatureVerifier");
  wallet = await deploy("CiphDocksAgentWallet", [usdc.address, sigVerifier.address, addr.agentOwner, 100n, 250n]);
  await must(usdc, "mint", [wallet.address, 10_000n]);
  const savedAddr = wallet.address;

  const spend = async (w, to, amt, nonce) => {
    const d = await must(wallet, "spendDigest", [addr[to], amt, nonce]);
    return [addr[to], amt, nonce, await personal(w, d)];
  };

  await expectRevert(wallet, "spend", await spend(wallets.agentOwner, "alice", 101n, 0n), "stranger", "PerCallCapExceeded");
  await must(wallet, "spend", await spend(wallets.agentOwner, "alice", 100n, 0n), "stranger");
  await must(wallet, "spend", await spend(wallets.agentOwner, "alice", 100n, 1n), "stranger");
  await expectRevert(wallet, "spend", await spend(wallets.agentOwner, "alice", 51n, 2n), "stranger", "DailyCapExceeded");
  await must(wallet, "spend", await spend(wallets.agentOwner, "alice", 50n, 2n), "stranger");
  assert.equal(await must(wallet, "spentLast24h"), 250n);

  const rd = await must(wallet, "rotateDigest", [addr.newOwner, 3n]);
  await must(wallet, "rotateOwner", [addr.newOwner, 3n, await personal(wallets.agentOwner, rd)], "stranger");
  assert.equal(wallet.address, savedAddr);
  assert.equal(await must(wallet, "rotationCount"), 1n);

  await expectRevert(wallet, "spend", await spend(wallets.agentOwner, "alice", 10n, 4n), "stranger", "BadSignature");

  const t = await now();
  await setTime(t + 24 * 3600 - 1);
  assert.equal(await must(wallet, "spentLast24h"), 250n);
  await setTime(t + 25 * 3600 + 1);
  assert.equal(await must(wallet, "spentLast24h"), 0n);
  await must(wallet, "spend", await spend(wallets.newOwner, "alice", 10n, 4n), "stranger");
});

test("agent wallet: owner withdraw is not capped but needs owner signature", async () => {
  const d = await must(wallet, "withdrawDigest", [addr.seller, 5_000n, 5n]);
  await expectRevert(wallet, "ownerWithdraw", [addr.seller, 5_000n, 5n, await personal(wallets.agentOwner, d)], "stranger", "BadSignature");
  await must(wallet, "ownerWithdraw", [addr.seller, 5_000n, 5n, await personal(wallets.newOwner, d)], "stranger");
});

test("EXPLOIT (F-03, F-07): high-s malleability, zero-owner rotation, self-spend, and 1-wei spend spam DoS", async () => {
  // 1. High-s malleable signature rejected
  const d = await must(wallet, "spendDigest", [addr.alice, 1n, 6n]);
  const validSig = ethers.Signature.from(await personal(wallets.newOwner, d));
  const malleableS = ethers.toBeHex(SECP256K1_N - BigInt(validSig.s), 32);
  const flippedV = validSig.v === 27 ? 28 : 27;
  const badSig = ethers.concat([validSig.r, malleableS, new Uint8Array([flippedV])]);
  await expectRevert(wallet, "spend", [addr.alice, 1n, 6n, badSig], "stranger", "BadSignature");

  // 2. Rotating to zero address or same owner rejected
  const zeroAddr = "0x" + "00".repeat(20);
  const zd = await must(wallet, "rotateDigest", [zeroAddr, 6n]);
  await expectRevert(wallet, "rotateOwner", [zeroAddr, 6n, await personal(wallets.newOwner, zd)], "stranger", "InvalidConfig");
  const sd = await must(wallet, "rotateDigest", [addr.newOwner, 6n]);
  await expectRevert(wallet, "rotateOwner", [addr.newOwner, 6n, await personal(wallets.newOwner, sd)], "stranger", "InvalidConfig");

  // 3. Self-spend rejected
  const selfD = await must(wallet, "spendDigest", [wallet.address, 1n, 6n]);
  await expectRevert(wallet, "spend", [wallet.address, 1n, 6n, await personal(wallets.newOwner, selfD)], "stranger", "InvalidAmount");

  // 4. 50 tiny 1-wei spends in the same hour stay constant O(24) gas (no array DoS)
  let gas1 = 0n, gas50 = 0n;
  for (let i = 0; i < 50; i++) {
    const n = 6n + BigInt(i);
    const sd2 = await must(wallet, "spendDigest", [addr.alice, 1n, n]);
    const res = await send(wallet, "spend", [addr.alice, 1n, n, await personal(wallets.newOwner, sd2)], "stranger");
    assert.equal(res.ok, true);
    if (i === 1) gas1 = res.gas;
    if (i === 49) gas50 = res.gas;
  }
  assert.ok(gas50 <= gas1 + 5_000n, "gas grew with spend count: " + gas1 + " vs " + gas50);
  assert.equal(await must(wallet, "spentLast24h"), 60n); // 10 + 50

  // 5. ABI check: no approve / arbitrary execute / call surface that could bypass caps
  const fns = wallet.iface.fragments.filter((f) => f.type === "function").map((f) => f.name.toLowerCase());
  for (const n of fns) {
    assert.ok(!/^(approve|execute|call|delegatecall|transferfrom|increaseallowance)$/.test(n), "cap bypass surface: " + n);
  }
});
