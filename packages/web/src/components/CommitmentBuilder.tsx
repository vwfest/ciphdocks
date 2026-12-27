import { useEffect, useMemo, useState } from "react";
import type { ChainId } from "../dex/quotes";
import type { WalletState } from "./WalletBar";
import { PresetRow } from "./Presets";
import {
  buildBrowserCommitment,
  BrowserCommitError,
  type BrowserCommitResult,
  type DeploymentRecords,
} from "../zk/commitment.ts";
import { canWalletBidOnLaunch, fetchDevnetProgramState, type OnChainAuction } from "../solana/devnet.ts";
import { hashedBidSummary, saltBackupFilename, shortenedWalletTag } from "../solana/launch-ux.ts";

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

export function usdcToBaseUnits(input: string, decimals: number): string | null {
  const text = input.trim();
  if (!/^(0|[1-9][0-9]{0,15})(\.[0-9]{1,18})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals && /[1-9]/.test(frac.slice(decimals))) return null;
  const padded = (frac.slice(0, decimals) + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole + padded).toString();
}

function randomSalt(): string {
  const bytes = new Uint8Array(31);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  const salt = BigInt("0x" + hex);
  return (salt === 0n ? 1n : salt).toString();
}

const ERROR_TEXT: Record<string, string> = {
  bid_exceeds_max_budget: "Bid amount is above the per-bidder cap.",
  bid_amount_not_positive: "Bid amount must be greater than zero.",
  invalid_bid_amount: "Enter a valid positive USDC bid amount.",
  invalid_max_budget: "Enter a valid positive per-bidder cap.",
  invalid_auction_id: "Auction ID must be a positive whole number.",
  invalid_bidder: "Connected wallet address is not valid for the selected chain.",
  mainnet_zk_disabled: "ZK auctions are strictly disabled on mainnet until the multi-party ceremony is complete.",
};

export function CommitmentBuilder({ chain, wallets }: { chain: ChainId; wallets: WalletState }) {
  const [amount, setAmount] = useState("25");
  const [maxBudget, setMaxBudget] = useState(DEFAULT_CAP[chain]);
  const [auctionId, setAuctionId] = useState("1");
  const [result, setResult] = useState<BrowserCommitResult | null>(null);
  const [saltUsed, setSaltUsed] = useState<string | null>(null);
  const [hashedAmount, setHashedAmount] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [deployments, setDeployments] = useState<DeploymentRecords | null>(null);
  const [solanaAuctions, setSolanaAuctions] = useState<OnChainAuction[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/deployments", { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d) setDeployments(d as DeploymentRecords);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (chain !== "solana") {
      setSolanaAuctions([]);
      return;
    }
    let cancelled = false;
    fetchDevnetProgramState()
      .then((state) => {
        if (!cancelled) setSolanaAuctions(state.auctions);
      })
      .catch(() => {
        if (!cancelled) setSolanaAuctions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [chain]);

  const connected =
    chain === "base" ? wallets.base.address : chain === "solana" ? wallets.solana.address : wallets.stellar.address;
  const bidder = connected ?? DEMO_BIDDERS[chain];
  const decimals = DECIMALS[chain];
  const hashedBidBaseUnits = usdcToBaseUnits(amount, decimals);
  const selectedSolanaAuction = useMemo(() => {
    if (chain !== "solana" || !/^[1-9][0-9]{0,18}$/.test(auctionId.trim())) return null;
    return solanaAuctions.find((a) => a.id.toString() === auctionId.trim()) ?? null;
  }, [chain, auctionId, solanaAuctions]);
  const creatorSelfBid =
    chain === "solana" && selectedSolanaAuction
      ? canWalletBidOnLaunch(connected, selectedSolanaAuction.creator)
      : { allowed: true as const };

  useEffect(() => {
    setMaxBudget(DEFAULT_CAP[chain]);
  }, [chain]);

  useEffect(() => {
    setResult(null);
    setSaltUsed(null);
    setHashedAmount(null);
    setError(null);
    setCopiedKey(null);
  }, [chain, amount, maxBudget, auctionId, bidder]);

  function pickBidPreset(value: string) {
    setAmount(value);
  }

  async function generate() {
    setError(null);
    setResult(null);
    setCopiedKey(null);
    if (chain === "solana" && selectedSolanaAuction && connected && !creatorSelfBid.allowed) {
      setError(creatorSelfBid.reason ?? "Launch creator cannot bid on their own auction. Use a separate bidder wallet.");
      return;
    }
    const bidAmount = hashedBidBaseUnits;
    const cap = usdcToBaseUnits(maxBudget, decimals);
    if (!bidAmount || bidAmount === "0") {
      setError("Enter a valid positive USDC bid amount.");
      return;
    }
    if (!cap || cap === "0") {
      setError("Enter a valid positive per-bidder cap.");
      return;
    }
    if (!/^[1-9][0-9]{0,18}$/.test(auctionId.trim())) {
      setError("Auction ID must be a positive whole number.");
      return;
    }
    const salt = randomSalt();
    setLoading(true);
    try {
      const data = await buildBrowserCommitment({
        chainId: CHAIN_IDS[chain],
        auctionId: auctionId.trim(),
        bidder,
        bidAmount,
        maxBudget: cap,
        salt,
        deployments,
      });
      setSaltUsed(salt);
      setHashedAmount(amount.trim());
      setResult(data);
    } catch (e) {
      if (e instanceof BrowserCommitError) {
        setError(ERROR_TEXT[e.code] ?? e.code);
      } else {
        setError("Could not compute the browser commitment.");
      }
    } finally {
      setLoading(false);
    }
  }

  async function copyValue(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
    } catch {
      setError("Clipboard copy was blocked by the browser.");
    }
  }

  function downloadSaltBackup() {
    if (!saltUsed || !result) return;
    const payload = {
      warning: "KEEP PRIVATE — Required to reveal your sealed bid. Never share this file.",
      chainId: result.chainId,
      network: result.network,
      auctionId: auctionId.trim(),
      bidder,
      bidderShort: shortenedWalletTag(bidder),
      bidUsdc: (hashedAmount ?? amount).trim(),
      maxBudgetUsdc: maxBudget.trim(),
      salt: saltUsed,
      commitment: result.commitment,
      commitmentHex: result.commitmentHex,
      nullifier: result.nullifier,
      createdAt: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = saltBackupFilename(auctionId.trim(), bidder);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const selfBidBlocked = chain === "solana" && Boolean(connected) && Boolean(selectedSolanaAuction) && !creatorSelfBid.allowed;

  return (
    <section className="card" aria-label="Browser sealed-bid commitment builder">
      <div className="card-head">
        <h2>Sealed-Bid Commitment Builder</h2>
        <span className="badge ok">100% Browser-Computed</span>
      </div>
      <p className="notice warn">
        <strong>Testnet-only ZK auctions:</strong> Commitments compute locally in your browser using BN254 Poseidon — your bid amount and secret salt <strong>never leave this device</strong>. Mainnet ZK auctions remain disabled until <code>packages/circuits/setup.sh</code> dev keys are replaced with a multi-party trusted setup ceremony.
      </p>

      <div className="grid-2">
        <label className="field">
          <span>Sealed bid (USDC)</span>
          <input
            type="text"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="25"
          />
        </label>
        <label className="field">
          <span>Per-bidder cap (USDC)</span>
          <input
            type="text"
            inputMode="decimal"
            value={maxBudget}
            onChange={(e) => setMaxBudget(e.target.value)}
            placeholder={DEFAULT_CAP[chain]}
          />
        </label>
      </div>

      <PresetRow
        label="Quick bid presets"
        options={[
          { label: "$10", value: "10" },
          { label: "$25", value: "25" },
          { label: "$100", value: "100" },
          { label: "$500", value: "500" },
        ]}
        current={amount}
        onPick={pickBidPreset}
      />

      <div className="notice small" aria-live="polite">
        <strong>Exact amount that will be hashed:</strong> {hashedBidSummary(amount, hashedBidBaseUnits)}
      </div>

      {selfBidBlocked && (
        <p className="notice warn" role="alert">
          <strong>Creator self-bid blocked:</strong> The connected wallet created Launch #{selectedSolanaAuction?.id.toString()}.
          Switch to a separate bidder wallet before computing a local commitment. On-chain submission would fail with CreatorSelfBidForbidden.
        </p>
      )}

      <div className="grid-2">
        <label className="field">
          <span>Auction ID</span>
          <input
            type="text"
            inputMode="numeric"
            value={auctionId}
            onChange={(e) => setAuctionId(e.target.value)}
          />
        </label>
        <div className="field">
          <span>Target network</span>
          <div className="notice">{CHAIN_LABEL[chain]}</div>
        </div>
      </div>

      <div className="small muted">
        Bidder: <span className="mono">{bidder}</span> {!connected ? "(demo address — connect wallet in header to bind yours)" : ""}
      </div>

      <button className="btn primary" type="button" onClick={generate} disabled={loading || selfBidBlocked}>
        {loading ? "Computing Poseidon hash locally…" : "Compute Local Commitment"}
      </button>

      {error && <p className="notice danger" role="alert">{error}</p>}

      {result && saltUsed && (
        <div className="quote-box" aria-live="polite">
          <div className="row between">
            <strong>Commitment ready</strong>
            <span className="badge ok">Local · Private</span>
          </div>
          <div className="row between">
            <span>Hashed bid amount</span>
            <span>${hashedAmount ?? amount} USDC</span>
          </div>
          <div className="row between">
            <span>Commitment (hex)</span>
            <span className="mono">{result.commitmentHex.slice(0, 18)}…{result.commitmentHex.slice(-8)}</span>
          </div>
          <div className="row between">
            <span>Nullifier</span>
            <span className="mono">{result.nullifier.slice(0, 18)}…</span>
          </div>
          <div className="notice warn">
            <strong>Save your secret salt:</strong> It never leaves your browser and is required to reveal your bid later.
            Backup files include Auction ID and bidder wallet {shortenedWalletTag(bidder)}.
          </div>
          <div className="row wrap">
            <button type="button" className="btn" onClick={() => copyValue("salt", saltUsed)}>
              {copiedKey === "salt" ? "Salt Copied" : "Copy Secret Salt"}
            </button>
            <button type="button" className="btn" onClick={downloadSaltBackup}>
              Download Salt Backup (.json)
            </button>
            <button type="button" className="btn subtle" onClick={() => copyValue("commitment", result.commitmentHex)}>
              {copiedKey === "commitment" ? "Commitment Copied" : "Copy Commitment"}
            </button>
          </div>
          <details className="drawer">
            <summary>Advanced · Raw public signals ({result.publicSignals.length})</summary>
            <div className="drawer-body">
              {result.publicSignalOrder.map((label, i) => (
                <div className="row between" key={label}>
                  <span className="muted">{label}</span>
                  <span className="mono">{result.publicSignals[i]}</span>
                </div>
              ))}
              {result.auctionContract && (
                <div className="row between">
                  <span className="muted">Escrow contract</span>
                  <span className="mono">{result.auctionContract}</span>
                </div>
              )}
            </div>
          </details>
        </div>
      )}
    </section>
  );
}
