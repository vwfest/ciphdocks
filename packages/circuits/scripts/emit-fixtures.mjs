// Emits JSON fixtures of real CiphDocks bid proofs for the Rust contract tests.
// Usage: node emit-fixtures.mjs <output.json>
import { writeFileSync } from "node:fs";
import {
  proveBid,
  formatSolanaProof,
  toSorobanBytes,
  bytesToHex,
  terminateProver,
} from "../../prover/src/index.ts";

const out = process.argv[2];
if (!out) { console.error("usage: node emit-fixtures.mjs <output.json>"); process.exit(1); }

const cases = [
  { name: "solana_forward", chainId: 1001n, contractId: 0x5151n, auctionId: 1n, maxBudget: 1_000_000n, bidderHash: 0xa11cen, bidAmount: 250_000n, salt: 0x1234567n },
  { name: "solana_reverse", chainId: 1001n, contractId: 0x5151n, auctionId: 2n, maxBudget: 500_000n, bidderHash: 0xb0bn, bidAmount: 120_000n, salt: 0x7654321n },
  { name: "stellar_forward", chainId: 2001n, contractId: 0x5757n, auctionId: 1n, maxBudget: 1_000_000n, bidderHash: 0xa11cen, bidAmount: 400_000n, salt: 0xabcdef1n },
  { name: "stellar_reverse", chainId: 2001n, contractId: 0x5757n, auctionId: 2n, maxBudget: 500_000n, bidderHash: 0xb0bn, bidAmount: 90_000n, salt: 0xfedcba1n },
];

const fixtures = [];
for (const c of cases) {
  const pub = { chainId: c.chainId, contractId: c.contractId, auctionId: c.auctionId, maxBudget: c.maxBudget, bidderHash: c.bidderHash };
  const p = await proveBid({ bidAmount: c.bidAmount, salt: c.salt }, pub);
  const sol = formatSolanaProof(p.proof, p.publicSignals);
  const sor = toSorobanBytes(p.proof, p.publicSignals);
  fixtures.push({
    name: c.name,
    chain_id: c.chainId.toString(),
    contract_id: c.contractId.toString(),
    auction_id: c.auctionId.toString(),
    max_budget: c.maxBudget.toString(),
    bidder_hash: c.bidderHash.toString(),
    bid_amount: c.bidAmount.toString(),
    salt: c.salt.toString(),
    commitment: p.commitment.toString(),
    public_signals: p.publicSignals,
    proof_hex: bytesToHex(sol.proof),
    negated_a_hex: bytesToHex(sol.negatedA),
    public_inputs_hex: sol.publicInputs.map(bytesToHex).join(""),
    soroban_proof_hex: bytesToHex(sor.proof),
  });
}
writeFileSync(out, JSON.stringify(fixtures, null, 2) + "\n");
await terminateProver();
console.log("wrote", out, fixtures.length);
