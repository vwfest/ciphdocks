/**
 * CiphDocks prover helpers for the universal bid-validity circuit.
 * Generates Groth16 proofs and formats them for EVM calldata and Soroban bytes.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPoseidon } from "circomlibjs";
import * as snarkjs from "snarkjs";

export const BN254_FR_MODULUS =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

export type Groth16ProofJson = {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
  protocol: string;
  curve: string;
};

export type BidPrivateInputs = {
  bidAmount: bigint;
  salt: bigint;
};

export type BidPublicInputs = {
  chainId: bigint;
  contractId: bigint;
  auctionId: bigint;
  maxBudget: bigint;
  bidderHash: bigint;
};

export type BidProof = {
  proof: Groth16ProofJson;
  commitment: bigint;
  publicSignals: string[];
  evm: EvmCalldata;
  soroban: SorobanProofBytes;
};

export type EvmCalldata = {
  pA: [string, string];
  pB: [[string, string], [string, string]];
  pC: [string, string];
  pubSignals: [string, string, string, string, string, string];
};

export type SorobanProofBytes = {
  proof: Uint8Array; // 256 bytes: A || B || C
  publicInputs: Uint8Array[]; // each 32 bytes, big-endian
};

const ARTIFACTS = resolve(dirname(fileURLToPath(import.meta.url)), "../../circuits/artifacts");

let poseidonPromise: Promise<Awaited<ReturnType<typeof buildPoseidon>>> | null = null;
async function poseidon() {
  if (!poseidonPromise) poseidonPromise = buildPoseidon();
  return poseidonPromise;
}

export function artifactsDir(): string {
  return ARTIFACTS;
}

export function wasmPath(): string {
  return resolve(ARTIFACTS, "bid_validity.wasm");
}

export function zkeyPath(): string {
  return resolve(ARTIFACTS, "bid_validity.zkey");
}

export function verificationKeyPath(): string {
  return resolve(ARTIFACTS, "verification_key.json");
}

export function randomSalt(): bigint {
  // 31 random bytes, always inside the 248-bit range checked by the circuit.
  return BigInt("0x" + randomBytes(31).toString("hex"));
}

export function assertFieldElement(value: bigint, label: string): void {
  if (value < 0n || value >= BN254_FR_MODULUS) {
    throw new Error(`${label} must be a canonical BN254 field element`);
  }
}

/** Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt). */
export async function computeCommitment(
  pub: BidPublicInputs,
  priv: BidPrivateInputs,
): Promise<bigint> {
  const h = await poseidon();
  const out = h([
    pub.chainId,
    pub.contractId,
    pub.auctionId,
    pub.bidderHash,
    priv.bidAmount,
    priv.salt,
  ]);
  return BigInt(h.F.toString(out));
}

/** Public signal order expected by both verifiers. */
export function publicSignalsFor(commitment: bigint, pub: BidPublicInputs): string[] {
  return [
    commitment.toString(),
    pub.chainId.toString(),
    pub.contractId.toString(),
    pub.auctionId.toString(),
    pub.maxBudget.toString(),
    pub.bidderHash.toString(),
  ];
}

export async function proveBid(
  priv: BidPrivateInputs,
  pub: BidPublicInputs,
): Promise<BidProof> {
  const commitment = await computeCommitment(pub, priv);
  const input = {
    bid_amount: priv.bidAmount.toString(),
    salt: priv.salt.toString(),
    chain_id: pub.chainId.toString(),
    contract_id: pub.contractId.toString(),
    auction_id: pub.auctionId.toString(),
    max_budget: pub.maxBudget.toString(),
    bidder_hash: pub.bidderHash.toString(),
  };

  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    input,
    wasmPath(),
    zkeyPath(),
  );

  const expected = publicSignalsFor(commitment, pub);
  if (publicSignals.length !== expected.length || publicSignals.some((s, i) => s !== expected[i])) {
    throw new Error("circuit public signals do not match local commitment/public inputs");
  }

  const vkey = JSON.parse(readFileSync(verificationKeyPath(), "utf8"));
  const ok = await snarkjs.groth16.verify(vkey, publicSignals, proof);
  if (!ok) throw new Error("generated proof failed local snarkjs verification");

  return {
    proof,
    commitment,
    publicSignals,
    evm: toEvmCalldata(proof, publicSignals),
    soroban: toSorobanBytes(proof, publicSignals),
  };
}

export async function verifyProofLocally(
  proof: Groth16ProofJson,
  publicSignals: string[],
): Promise<boolean> {
  const vkey = JSON.parse(readFileSync(verificationKeyPath(), "utf8"));
  return snarkjs.groth16.verify(vkey, publicSignals, proof);
}

export function toEvmCalldata(proof: Groth16ProofJson, publicSignals: string[]): EvmCalldata {
  if (publicSignals.length !== 6) throw new Error("expected 6 public signals");
  const pB: [[string, string], [string, string]] = [
    [proof.pi_b[0][1], proof.pi_b[0][0]],
    [proof.pi_b[1][1], proof.pi_b[1][0]],
  ];
  return {
    pA: [proof.pi_a[0], proof.pi_a[1]],
    pB,
    pC: [proof.pi_c[0], proof.pi_c[1]],
    pubSignals: publicSignals as EvmCalldata["pubSignals"],
  };
}

export function toSorobanBytes(proof: Groth16ProofJson, publicSignals: string[]): SorobanProofBytes {
  const a = g1ToBytes(proof.pi_a);
  const b = g2ToBytes(proof.pi_b);
  const c = g1ToBytes(proof.pi_c);
  const bytes = new Uint8Array(256);
  bytes.set(a, 0);
  bytes.set(b, 64);
  bytes.set(c, 192);
  return {
    proof: bytes,
    publicInputs: publicSignals.map((s) => bigIntToBytes32(BigInt(s))),
  };
}

export const BN254_FQ_MODULUS =
  21888242871839275222246405745257275088696311157297823662689037894645226208583n;

export type SolanaProofBytes = {
  /** 256 bytes: A || B || C, with A as produced by the prover (not negated). */
  proof: Uint8Array;
  /** 64 bytes: -A, the value the alt_bn128 pairing check consumes as its first G1. */
  negatedA: Uint8Array;
  /** Each 32 bytes, big-endian: [commitment, chain_id, contract_id, auction_id, max_budget, bidder_hash]. */
  publicInputs: Uint8Array[];
};

/**
 * Format a proof for the Solana alt_bn128 syscalls.
 * G1 = be32(x) || be32(y). G2 = be32(x_im) || be32(x_re) || be32(y_im) || be32(y_re).
 * The verifier checks e(-A, B) * e(alpha, beta) * e(vk_x, gamma) * e(C, delta) == 1,
 * so `negatedA` is provided for callers that pass -A explicitly.
 */
export function formatSolanaProof(
  proof: Groth16ProofJson,
  publicSignals: string[],
): SolanaProofBytes {
  if (publicSignals.length !== 6) throw new Error("expected 6 public signals");
  const base = toSorobanBytes(proof, publicSignals);
  return {
    proof: base.proof,
    negatedA: negateG1Bytes(base.proof.subarray(0, 64)),
    publicInputs: base.publicInputs,
  };
}

/** Negate a G1 point in Solana/alt_bn128 big-endian encoding: (x, y) -> (x, q - y). */
export function negateG1Bytes(g1: Uint8Array): Uint8Array {
  if (g1.length !== 64) throw new Error("G1 point must be 64 bytes");
  const x = bytesToBigInt(g1.subarray(0, 32));
  const y = bytesToBigInt(g1.subarray(32, 64));
  if (x >= BN254_FQ_MODULUS || y >= BN254_FQ_MODULUS) {
    throw new Error("G1 coordinate is not a canonical base-field element");
  }
  const negY = y === 0n ? 0n : BN254_FQ_MODULUS - y;
  const out = new Uint8Array(64);
  out.set(bigIntToBytes32(x), 0);
  out.set(bigIntToBytes32(negY), 32);
  return out;
}

export function g1ToBytes(coords: string[]): Uint8Array {
  const out = new Uint8Array(64);
  out.set(bigIntToBytes32(BigInt(coords[0])), 0);
  out.set(bigIntToBytes32(BigInt(coords[1])), 32);
  return out;
}

export function g2ToBytes(coords: string[][]): Uint8Array {
  // snarkjs Fp2 is [c0, c1]; Soroban host encoding is c1 || c0.
  const out = new Uint8Array(128);
  out.set(bigIntToBytes32(BigInt(coords[0][1])), 0);
  out.set(bigIntToBytes32(BigInt(coords[0][0])), 32);
  out.set(bigIntToBytes32(BigInt(coords[1][1])), 64);
  out.set(bigIntToBytes32(BigInt(coords[1][0])), 96);
  return out;
}

export function bigIntToBytes32(value: bigint): Uint8Array {
  if (value < 0n) throw new Error("negative field element");
  const hex = value.toString(16).padStart(64, "0");
  if (hex.length > 64) throw new Error("field element exceeds 32 bytes");
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

export function bytesToBigInt(bytes: Uint8Array): bigint {
  return BigInt("0x" + (Buffer.from(bytes).toString("hex") || "0"));
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Hash arbitrary bytes into a 248-bit field element (first 31 bytes of SHA-256). */
export function hashToField248(data: Uint8Array): bigint {
  return bytesToBigInt(createHash("sha256").update(data).digest().subarray(0, 31));
}

export async function terminateProver(): Promise<void> {
  const curves = (snarkjs as {
    curves?: { getCurveFromName?: (name: string) => Promise<{ terminate: () => Promise<void> }> };
  }).curves;
  if (!curves?.getCurveFromName) return;
  const curve = await curves.getCurveFromName("bn128");
  await curve.terminate();
}
