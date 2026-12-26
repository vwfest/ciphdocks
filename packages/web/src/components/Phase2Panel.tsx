import { useEffect, useState } from "react";
import type { ChainId } from "../dex/quotes";
import type { WalletState } from "./WalletBar";

interface X402Health {
  ok: boolean;
  ready: boolean;
  durable: boolean;
  failClosed: boolean;
  backend: string;
  storage?: {
    engine?: string;
    backend?: string;
    durable?: boolean;
    persistentAcrossRestarts?: boolean;
    note?: string;
  };
}

interface ChallengeOut {
  challengeId: string;
  network: string;
  recipient: string;
  maxAmountMicroUsdc: string;
  memo: string;
  expiresAt: number;
}

function usdcToMicro(input: string): string | null {
  const s = input.trim();
  if (!/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,6})?$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  const micro = BigInt(w + (f + "000000").slice(0, 6));
  return micro > 0n ? micro.toString() : null;
}

function microToUsdc(micro: string | undefined): string {
  if (!micro || !/^[0-9]+$/.test(micro)) return "0.00";
  const n = BigInt(micro);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? whole.toString() + "." + frac : whole.toString() + ".00";
}

const CHAIN_TO_X402_NET: Record<ChainId, string> = {
  base: "eip155:84532",
  stellar: "stellar:testnet",
  solana: "solana:devnet",
};

export function Phase2Panel({ chain = "base", wallets }: { chain?: ChainId; wallets?: WalletState }) {
  const [health, setHealth] = useState<X402Health | null>(null);
  const [challengeUsdc, setChallengeUsdc] = useState("0.25");
  const [challenge, setChallenge] = useState<ChallengeOut | null>(null);
  const [challengeErr, setChallengeErr] = useState<string | null>(null);
  const [demoOut, setDemoOut] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const network = CHAIN_TO_X402_NET[chain];
  const activeWallet =
    chain === "base" ? wallets?.base.address : chain === "stellar" ? wallets?.stellar.address : wallets?.solana.address;

  useEffect(() => {
    let cancelled = false;
    fetch("/api/x402/health", { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d) setHealth(d as X402Health); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  async function issueChallenge() {
    setChallengeErr(null);
    setChallenge(null);
    const micro = usdcToMicro(challengeUsdc);
    if (!micro) {
      setChallengeErr("Enter a valid positive USDC amount (e.g., 0.25 or 5.00).");
      return;
    }
    setBusy(true);
    try {
      const r = await fetch("/api/x402/challenge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ network, maxAmountMicroUsdc: micro }),
      });
      const d = await r.json();
      if (d?.challenge) {
        setChallenge(d.challenge as ChallengeOut);
      } else {
        setChallengeErr(String(d?.error ?? "Could not issue x402 challenge."));
      }
    } catch {
      setChallengeErr("Could not reach the x402 facilitator.");
    } finally {
      setBusy(false);
    }
  }

  async function runLaunchPackSimulation() {
    setDemoOut(null);
    setBusy(true);
    try {
      const r = await fetch("/api/launch-packs/demo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "audit", maxBudgetMicroUsdc: "150000000" }),
      });
      const d = await r.json();
      if (d?.settlement) {
        setDemoOut(
          "Simulation settled: winner " +
          String(d.settlement.winnerAgentId ?? "none") +
          " at $" + microToUsdc(d.settlement.winningBidMicroUsdc) +
          " USDC (admin override & double-settle both rejected)."
        );
      } else {
        setDemoOut("Simulation unavailable: " + String(d?.error ?? r.status));
      }
    } catch {
      setDemoOut("Could not reach the Launch Pack simulator.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-label="x402 payments and authenticated agents">
      <div className="card-head">
        <h2>x402 Facilitator &amp; Authenticated Agents</h2>
        <span className={health?.durable ? "badge ok" : "badge warn"}>
          {health ? (health.durable ? "Durable · " + health.backend : "Fail-Closed · " + health.backend) : "Checking…"}
        </span>
      </div>

      <p className="muted small">
        Issue HTTP 402 payment challenges bound to a unique per-challenge on-chain memo, and run wallet-authenticated agent workflows using normal USDC amounts.
      </p>

      {health && (
        <div className={health.durable ? "notice ok" : "notice warn"}>
          <strong>Replay Protection:</strong>{" "}
          {health.durable
            ? "Backed by durable " + health.backend + " storage."
            : "Ephemeral storage detected (" + health.backend + "). Production x402 settlement fails closed (503) until Upstash Redis or a persistent disk is configured."}
        </div>
      )}

      <div className="grid-2">
        <label className="field">
          <span>x402 Challenge Amount (USDC)</span>
          <input
            type="text"
            inputMode="decimal"
            value={challengeUsdc}
            onChange={(e) => { setChallengeUsdc(e.target.value); setChallengeErr(null); }}
            placeholder="0.25"
          />
        </label>
        <div className="field">
          <span>Authenticated Wallet</span>
          <div className="notice small">
            {activeWallet ? <span className="mono">{activeWallet.slice(0, 10)}…{activeWallet.slice(-6)}</span> : "Connect wallet in header to sign Scout & Launch Pack requests"}
          </div>
        </div>
      </div>

      <div className="row wrap">
        <button type="button" className="btn primary" disabled={busy} onClick={() => void issueChallenge()}>
          Issue HTTP 402 Challenge ({network})
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => void runLaunchPackSimulation()}>
          Run Launch Pack Auction Demo ($150 USDC)
        </button>
      </div>

      {challengeErr && <p className="notice danger" role="alert">{challengeErr}</p>}

      {challenge && (
        <div className="quote-box" aria-live="polite">
          <div className="row between">
            <strong>HTTP 402 Challenge Issued</strong>
            <span className="badge ok">Memo-Bound</span>
          </div>
          <div className="row between"><span>Amount</span><strong>{"$" + microToUsdc(challenge.maxAmountMicroUsdc)} USDC</strong></div>
          <div className="row between"><span>Required On-Chain Memo</span><strong className="mono">{challenge.memo}</strong></div>
          <div className="row between"><span>Challenge ID</span><span className="mono">{challenge.challengeId}</span></div>
          <div className="row between"><span>Recipient</span><span className="mono">{challenge.recipient}</span></div>
        </div>
      )}

      {demoOut && <p className="notice ok" aria-live="polite">{demoOut}</p>}
    </section>
  );
}
