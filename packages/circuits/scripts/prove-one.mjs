// Prints one CiphDocks bid proof as JSON for Rust tests.
// Args: chain_id contract_id auction_id max_budget bidder_hash bid_amount salt
import { proveBid, formatSolanaProof, bytesToHex, terminateProver } from "../../prover/src/index.ts";

const [chainId, contractId, auctionId, maxBudget, bidderHash, bidAmount, salt] = process.argv.slice(2).map((x) => BigInt(x));
const pub = { chainId, contractId, auctionId, maxBudget, bidderHash };
const p = await proveBid({ bidAmount, salt }, pub);
const s = formatSolanaProof(p.proof, p.publicSignals);
const hex = bytesToHex(s.proof);
process.stdout.write(JSON.stringify({
  commitment: p.commitment.toString(),
  a: hex.slice(0, 128),
  b: hex.slice(128, 384),
  c: hex.slice(384, 512),
}) + "\n");
await terminateProver();
