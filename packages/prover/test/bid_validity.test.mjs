import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  proveBid,
  verifyProofLocally,
  computeCommitment,
  publicSignalsFor,
  toEvmCalldata,
  toSorobanBytes,
  terminateProver,
  randomSalt,
  bytesToHex,
  bytesToBigInt,
  formatSolanaProof,
  negateG1Bytes,
  BN254_FQ_MODULUS,
} from "../src/index.ts";
import { deployVerifier } from "./evm-harness.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// Fixed fixture so the suite is deterministic apart from proof randomness.
const basePublic = {
  chainId: 56n, // BNB Smart Chain
  contractId: 0x1234567890abcdef1234567890abcdef12345678n, // example EVM contract address
  auctionId: 7n,
  maxBudget: 1_000_000n,
  bidderHash: 0x0abcdefn,
};
const basePrivate = { bidAmount: 250_000n, salt: 0xdeadbeefcafen };

let evm;
let valid;

test.before(async () => {
  evm = await deployVerifier(resolve(ROOT, "packages/contracts-evm/contracts/CiphDocksBidVerifier.sol"));
  valid = await proveBid(basePrivate, basePublic);
});

test.after(async () => {
  await terminateProver();
});

async function expectWitnessFailure(priv, pub, label) {
  await assert.rejects(
    () => proveBid(priv, pub),
    (err) => {
      const msg = String(err && err.message ? err.message : err);
      assert.match(msg, /Assert Failed|Error in template|constraint|witness/i, label + " error was: " + msg);
      return true;
    },
  );
}

test("valid bid passes verification (snarkjs, EVM verifier, Soroban encoding)", async () => {
  assert.equal(valid.publicSignals.length, 6);
  const commitment = await computeCommitment(basePublic, basePrivate);
  assert.equal(valid.commitment, commitment);
  assert.deepEqual(valid.publicSignals, publicSignalsFor(commitment, basePublic));

  assert.equal(await verifyProofLocally(valid.proof, valid.publicSignals), true);

  const evmResult = await evm.verify(valid.evm);
  assert.equal(evmResult.reverted, false, "EVM verifier reverted: " + evmResult.error);
  assert.equal(evmResult.ok, true, "EVM verifier rejected a valid proof");

  assert.equal(valid.soroban.proof.length, 256);
  assert.equal(valid.soroban.publicInputs.length, 6);
  for (const input of valid.soroban.publicInputs) assert.equal(input.length, 32);
});

test("bid == 0 fails witness generation", async () => {
  await expectWitnessFailure({ ...basePrivate, bidAmount: 0n }, basePublic, "bid == 0");
});

test("bid > max_budget fails witness generation", async () => {
  await expectWitnessFailure(
    { ...basePrivate, bidAmount: basePublic.maxBudget + 1n },
    basePublic,
    "bid > max_budget",
  );
});

test("bid == max_budget is accepted (upper bound inclusive)", async () => {
  const p = await proveBid({ ...basePrivate, bidAmount: basePublic.maxBudget }, basePublic);
  assert.equal(await verifyProofLocally(p.proof, p.publicSignals), true);
  const evmResult = await evm.verify(p.evm);
  assert.equal(evmResult.ok, true);
});

async function expectReplayRejected(mutatedPublic, label) {
  // Keep the original commitment and proof, but present different public inputs,
  // as a replay into another chain/contract/auction/bidder would.
  const signals = publicSignalsFor(valid.commitment, mutatedPublic);
  assert.equal(await verifyProofLocally(valid.proof, signals), false, label + " accepted by snarkjs");

  const evmCalldata = toEvmCalldata(valid.proof, signals);
  const evmResult = await evm.verify(evmCalldata);
  assert.equal(evmResult.ok, false, label + " accepted by EVM verifier");

  const soroban = toSorobanBytes(valid.proof, signals);
  assert.equal(soroban.proof.length, 256);
  // Soroban public inputs must differ from the proven ones.
  const original = valid.soroban.publicInputs.map(bytesToHex).join("");
  const replayed = soroban.publicInputs.map(bytesToHex).join("");
  assert.notEqual(original, replayed);
}

test("cross-chain replay (changing chain_id) fails verification", async () => {
  await expectReplayRejected({ ...basePublic, chainId: 8453n }, "cross-chain replay");
});

test("cross-contract replay (changing contract_id) fails verification", async () => {
  await expectReplayRejected(
    { ...basePublic, contractId: basePublic.contractId + 1n },
    "cross-contract replay",
  );
});

test("cross-auction replay (changing auction_id) fails verification", async () => {
  await expectReplayRejected({ ...basePublic, auctionId: basePublic.auctionId + 1n }, "cross-auction replay");
});

test("wrong bidder_hash fails verification", async () => {
  await expectReplayRejected({ ...basePublic, bidderHash: basePublic.bidderHash + 1n }, "wrong bidder_hash");
});

test("changing max_budget fails verification", async () => {
  await expectReplayRejected({ ...basePublic, maxBudget: basePublic.maxBudget + 1n }, "changed max_budget");
});

test("tampered proof bytes fail verification", async () => {
  const tampered = structuredClone(valid.proof);
  tampered.pi_a[0] = (BigInt(tampered.pi_a[0]) ^ 1n).toString();
  let snarkOk = false;
  try {
    snarkOk = await verifyProofLocally(tampered, valid.publicSignals);
  } catch {
    snarkOk = false;
  }
  assert.equal(snarkOk, false);
  const evmResult = await evm.verify(toEvmCalldata(tampered, valid.publicSignals));
  assert.equal(evmResult.ok, false);
});

test("Soroban proof bytes match AgentVault BN254 big-endian layout", async () => {
  const { proof } = valid.soroban;
  const hex = bytesToHex(proof);
  const be = (n) => BigInt(n).toString(16).padStart(64, "0");
  const expected =
    be(valid.proof.pi_a[0]) + be(valid.proof.pi_a[1]) +
    be(valid.proof.pi_b[0][1]) + be(valid.proof.pi_b[0][0]) +
    be(valid.proof.pi_b[1][1]) + be(valid.proof.pi_b[1][0]) +
    be(valid.proof.pi_c[0]) + be(valid.proof.pi_c[1]);
  assert.equal(hex, expected);
});

test("exported Soroban vk.rs matches verification_key.soroban.json", async () => {
  const rust = readFileSync(resolve(ROOT, "packages/contracts-stellar/src/vk.rs"), "utf8");
  const json = JSON.parse(readFileSync(resolve(ROOT, "packages/contracts-stellar/src/verification_key.soroban.json"), "utf8"));
  const extract = (name) => {
    const m = rust.match(new RegExp("pub const " + name + ": \\[u8; \\d+\\] = \\[([\\s\\S]*?)\\];"));
    assert.ok(m, "missing " + name);
    return [...m[1].matchAll(/0x([0-9a-f]{2})/g)].map((x) => x[1]).join("");
  };
  assert.equal(extract("VK_ALPHA_G1"), json.alpha_g1);
  assert.equal(extract("VK_BETA_G2"), json.beta_g2);
  assert.equal(extract("VK_GAMMA_G2"), json.gamma_g2);
  assert.equal(extract("VK_DELTA_G2"), json.delta_g2);
  json.ic.forEach((h, i) => assert.equal(extract("VK_IC_" + i), h));
  assert.match(rust, /pub const VK_IC_LEN: u32 = 7;/);
});

test("randomSalt stays inside the 248-bit circuit range", () => {
  const s = randomSalt();
  assert.ok(s >= 0n && s < (1n << 248n));
});

const be32 = (n) => BigInt(n).toString(16).padStart(64, "0");

test("Solana proof bytes use alt_bn128 big-endian layout", () => {
  const s = formatSolanaProof(valid.proof, valid.publicSignals);
  assert.equal(s.proof.length, 256);
  const expected =
    be32(valid.proof.pi_a[0]) + be32(valid.proof.pi_a[1]) +
    be32(valid.proof.pi_b[0][1]) + be32(valid.proof.pi_b[0][0]) +
    be32(valid.proof.pi_b[1][1]) + be32(valid.proof.pi_b[1][0]) +
    be32(valid.proof.pi_c[0]) + be32(valid.proof.pi_c[1]);
  assert.equal(bytesToHex(s.proof), expected);
  assert.equal(s.publicInputs.length, 6);
  s.publicInputs.forEach((b, i) => {
    assert.equal(b.length, 32);
    assert.equal(bytesToBigInt(b).toString(), valid.publicSignals[i]);
  });
});

test("Solana negated A is (x, q - y) and negating twice restores A", () => {
  const s = formatSolanaProof(valid.proof, valid.publicSignals);
  const a = s.proof.subarray(0, 64);
  assert.equal(s.negatedA.length, 64);
  assert.equal(bytesToBigInt(s.negatedA.subarray(0, 32)), BigInt(valid.proof.pi_a[0]));
  const y = BigInt(valid.proof.pi_a[1]);
  assert.notEqual(y, 0n);
  assert.equal(bytesToBigInt(s.negatedA.subarray(32, 64)), BN254_FQ_MODULUS - y);
  assert.equal(bytesToHex(negateG1Bytes(s.negatedA)), bytesToHex(a));
  assert.notEqual(bytesToHex(s.negatedA), bytesToHex(a));
});
