import { useEffect, useState } from "react";
import type { ChainId } from "../dex/quotes";
import type { WalletState } from "./WalletBar";
import { PresetRow } from "./Presets";

interface CommitResult {
  commitment: string;
  commitmentHex: string;
  nullifier: string;
  publicSignals: string[];
  publicSignalOrder: string[];
  chainId: number;
  network: string;
  auctionContract: string | null;
  contractDeployed: boolean;
  usdcSac: string | null;
  usdcMint?: string | null;
  verified: boolean;
}

interface Deployments {
  stellarTestnet?: {
    usdcSac?: string;
    usdcAsset?: string;
    contracts?: Record<string, { contractId?: string }>;
  };
  baseSepolia?: { deployed?: boolean };
  solanaDevnet?: { status?: string; programId?: string | null; usdcMint?: string; explorer?: string };
}

const DEMO_BIDDERS: Record<ChainId, string> = {
  base: "0x000000000000000000000000000000000000dEaD",
  stellar: "GAEJS2HNZSTCZO6EKZB7SW2XBHXYYCBRJRHTFIGLCUWM7OZQYUINSNL7",
  solana: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
};

const CHAIN_IDS: Record<ChainId, number> = { base: 84532, stellar: 2001, solana: 900 };
const DECIMALS: Record<ChainId, number> = { base: 6, stellar: 7, solana: 6 };

const DEFAULT_CAP: Record<ChainId, string> = { base: "2500", stellar: "1000", solana: "1000" };

const CHAIN_LABEL: Record<ChainId, string> = {
  base: "Base Sepolia · chain 84532",
  stellar: "Stellar Testnet · chain 2001",
  solana: "Solana Devnet · chain 900",
};

/** Convert a human USDC amount ("12.5") to integer base units without floating point. */
export function usdcToBaseUnits(input: string, decimals: number): string | null {
  const text = input.trim();
  if (!/^(0|[1-9][0-9]{0,15})(\.[0-9]{1,18})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals && /[1-9]/.test(frac.slice(decimals))) return null;
  const padded = (frac.slice(0, decimals) + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole + padded).toString();
}

function randomSalt(): string {
  const bytes = new Uint8Array(31); // 248-bit, always a canonical field element
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  const salt = BigInt("0x" + hex);
  return (salt === 0n ? 1n : salt).toString();
}

const ERROR_TEXT: Record<string, string> = {
  bid_exceeds_max_budget: "Bid amount is above the per-bidder cap.",
  bid_amount_not_positive: "Bid amount must be greater than zero.",
  rate_limited: "Too many requests. Please wait a minute and try again.",
};

export function CommitmentBuilder({ chain, wallets }: { chain: ChainId; wallets: WalletState }) {
  const [amount, setAmount] = useState("25");
  const [maxBudget, setMaxBudget] = useState(DEFAULT_CAP[chain]);
  const [auctionId, setAuctionId] = useState("1");
  const [result, setResult] = useState<CommitResult | null>(null);
  const [saltUsed, setSaltUsed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [deployments, setDeployments] = useState<Deployments | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/deployments", { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d) setDeployments(d as Deployments);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setResult(null);
    setError(null);
    setSaltUsed(null);
    setMaxBudget(DEFAULT_CAP[chain]);
  }, [chain]);

  const connected =
    chain === "base" ? wallets.base.address : chain === "solana" ? wallets.solana.address : wallets.stellar.address;
  const bidder = connected ?? DEMO_BIDDERS[chain];

  async function generate() {
    setError(null);
    setResult(null);
    const decimals = DECIMALS[chain];
    const bidUnits = usdcToBaseUnits(amount, decimals);
    const budgetUnits = usdcToBaseUnits(maxBudget, decimals);
    if (bidUnits === null || budgetUnits === null) {
      setError("Enter USDC amounts as plain decimals (max " + decimals + " decimal places).");
      return;
    }
    if (!/^[1-9][0-9]{0,18}$/.test(auctionId.trim())) {
      setError("Auction ID must be a positive whole number.");
      return;
    }
    const salt = randomSalt();
    setLoading(true);
    try {
      const res = await fetch("/api/commit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chainId: CHAIN_IDS[chain],
          auctionId: auctionId.trim(),
          bidder,
          bidAmount: bidUnits,
          maxBudget: budgetUnits,
          salt,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data.commitment !== "string") {
        const code = data && typeof data.error === "string" ? data.error : "request_failed";
        setError(ERROR_TEXT[code] ?? "Commitment request rejected (" + code.replace(/[^a-z_]/g, "") + ").");
        return;
      }
      setResult(data as CommitResult);
      setSaltUsed(salt);
    } catch {
      setError("Network error while contacting /api/commit.");
    } finally {
      setLoading(false);
    }
  }

  const stellar = deployments?.stellarTestnet;
  const escrow = stellar?.contracts?.["ciphdocks-auction"]?.contractId;

  return (
    <section className="card" aria-label="Live sealed-bid commitment builder">
      <div className="card-head">
        <h2>Live Sealed-Bid Commitment</h2>
        <span className="pill">{CHAIN_LABEL[chain]}</span>
      </div>
      <p className="muted small">
        Computes the real BN254 Poseidon commitment Poseidon(chain_id, contract_id, auction_id, bidder_hash, bid_amount, salt)
        through <code>POST /api/commit</code>. The random salt is generated in your browser and kept only on this page; save it,
        because you need it to reveal your bid.
      </p>

      <div className="quote-box small">
        <div className="row between">
          <span>Bidder</span>
          <span className="mono">{bidder}</span>
        </div>
        {!connected && (
          <div className="muted small">Demo bidder (wallet not connected). Connect {chain === "base" ? "a Base wallet" : chain === "solana" ? "Phantom or Solflare" : "Freighter"} above to bind your own address.</div>
        )}
        {chain === "stellar" ? (
          <>
            <div className="row between"><span>Auction escrow (live)</span><span className="mono">{escrow ?? "loading…"}</span></div>
            <div className="row between"><span>Circle Testnet USDC SAC</span><span className="mono">{stellar?.usdcSac ?? "loading…"}</span></div>
          </>
        ) : chain === "solana" ? (
          <>
            <div className="row between">
              <span>Program</span>
              <span className="mono">
                {deployments?.solanaDevnet?.status === "deployed" && deployments.solanaDevnet.programId
                  ? (deployments.solanaDevnet.explorer
                      ? <a href={deployments.solanaDevnet.explorer} target="_blank" rel="noreferrer">{deployments.solanaDevnet.programId}</a>
                      : deployments.solanaDevnet.programId)
                  : "Not deployed to Devnet yet (program binding = 0)"}
              </span>
            </div>
            <div className="row between"><span>Circle Devnet USDC mint</span><span className="mono">4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU</span></div>
          </>
        ) : (
          <div className="row between">
            <span>Auction escrow</span>
            <span>{deployments?.baseSepolia?.deployed ? "deployed" : "Not deployed yet (contract binding = 0)"}</span>
          </div>
        )}
      </div>

      <div className="form-row">
        <label>
          Sealed Bid Amount (USDC)
          <input type="text" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label>
          Per-Bidder Cap (USDC)
          <input type="text" inputMode="decimal" autoComplete="off" value={maxBudget} onChange={(e) => setMaxBudget(e.target.value)} />
        </label>
        <label>
          Auction ID
          <input type="text" inputMode="numeric" autoComplete="off" value={auctionId} onChange={(e) => setAuctionId(e.target.value)} />
        </label>
      </div>
      <PresetRow
        label="Bid amount"
        current={amount}
        onPick={setAmount}
        options={[
          { label: "$10", value: "10" },
          { label: "$25", value: "25", recommended: true },
          { label: "$50", value: "50" },
          { label: "$100", value: "100" },
        ]}
      />
      <PresetRow
        label="Per-bidder cap"
        current={maxBudget}
        onPick={setMaxBudget}
        options={
          chain === "base"
            ? [
                { label: "$1,000", value: "1000" },
                { label: "$2,500", value: "2500", recommended: true },
                { label: "$5,000", value: "5000" },
              ]
            : [
                { label: "$500", value: "500" },
                { label: "$1,000", value: "1000", recommended: true },
                { label: "$2,500", value: "2500" },
              ]
        }
      />
      <button className="btn primary" onClick={generate} disabled={loading}>
        {loading ? "Computing…" : "Generate Groth16 Commitment"}
      </button>

      {error && <div className="receipt error" role="alert">{error}</div>}

      {result && (
        <div className="quote-box small" aria-live="polite">
          <div className="row between"><span>Commitment (BN254)</span><span className="mono">{result.commitment}</span></div>
          <div className="row between"><span>Commitment (hex)</span><span className="mono">{result.commitmentHex}</span></div>
          <div className="row between"><span>Nullifier tag</span><span className="mono">{result.nullifier}</span></div>
          <div className="row between"><span>Verified</span><span>{result.verified ? "Yes · constraints and domain binding checked" : "No"}</span></div>
          {result.publicSignals.map((s, i) => (
            <div className="row between" key={i}>
              <span>public[{i}] {result.publicSignalOrder?.[i] ?? ""}</span>
              <span className="mono">{s}</span>
            </div>
          ))}
          {saltUsed && (
            <div className="row between"><span>Your salt (keep secret)</span><span className="mono">{saltUsed}</span></div>
          )}
          <div className="muted small">
            This is the commitment a Groth16 bid-validity proof attests to. No transaction is submitted from this preview.
          </div>
        </div>
      )}
    </section>
  );
}
