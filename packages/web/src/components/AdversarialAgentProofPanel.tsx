// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState } from "react";
import receiptJson from "../solana/adversarial-demo-receipts.json";
import { formatBaseUnits } from "../solana/devnet.ts";
import { solscanAccount } from "../solana/landing-proof.ts";
import {
  DEMO_COMMAND,
  formatDemoError,
  solscanDevnetTx,
  verifyDemoLive,
  type DemoReceipt,
  type LiveDemoResult,
} from "../solana/adversarial-demo.ts";
import { TreasuryCliffBadge } from "./TreasuryCliffBadge.tsx";
import "./adversarial-agent-proof.css";

const receipt = receiptJson as unknown as DemoReceipt;

function short(value: string): string {
  return value.slice(0, 4) + "…" + value.slice(-4);
}

function tokens(value: string): string {
  return formatBaseUnits(BigInt(value), 6);
}

function date(value: string): string {
  return new Date(Number(value) * 1000).toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  });
}

function AddressLink({ address }: { address: string }) {
  return (
    <a className="lp-mono aap-link" href={solscanAccount(address)} target="_blank" rel="noopener noreferrer" title={address}>
      {short(address)} <span aria-hidden="true">↗</span>
    </a>
  );
}

export function AdversarialAgentProofPanel() {
  const [status, setStatus] = useState<"idle" | "loading" | "verified" | "failed">("idle");
  const [live, setLive] = useState<LiveDemoResult | null>(null);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => controller.current?.abort(), []);

  async function verify() {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    const timer = window.setTimeout(() => current.abort(new Error("Solana Devnet RPC timed out.")), 20_000);
    setStatus("loading");
    setLive(null);
    setError("");
    try {
      const result = await verifyDemoLive(receipt, current.signal);
      if (controller.current !== current) return;
      setLive(result);
      setStatus("verified");
    } catch (e) {
      if (controller.current !== current) return;
      const reason = current.signal.aborted && current.signal.reason instanceof Error ? current.signal.reason : e;
      setError(reason instanceof Error ? reason.message : "Live verification failed.");
      setStatus("failed");
    } finally {
      window.clearTimeout(timer);
    }
  }

  const a = receipt.addresses;
  const shown = live?.snapshot ?? receipt.after;
  const addresses: [string, string][] = [
    ["CiphDocks program", receipt.programId],
    ["Launch mint", a.launchMint],
    ["Auction #" + receipt.auctionId, a.auction],
    ["TreasuryVault PDA", a.treasury],
    ["Vault token account", a.vaultTokenAccount],
    ["Authorized AI agent", a.agent],
    ["Rogue attacker", a.rogue],
  ];

  return (
    <section className="lp-section lp-container aap" id="lp-agent-proof" aria-labelledby="lp-agent-proof-title">
      <div className="lp-heading">
        <div className="lp-kicker">ADVERSARIAL AI-AGENT PROOF</div>
        <h2 id="lp-agent-proof-title">Even a compromised agent<br /><span>can't rewrite the rules.</span></h2>
        <p>
          {receipt.attacks.length} real transactions were submitted to the CiphDocks program on Solana Devnet.
          Every one was rejected on-chain, and the treasury remained untouched.
        </p>
      </div>

      <div className="lp-proof-panel">
        <div className="lp-proof-head">
          <div>
            <h3><span className="lp-dot" /> Keyless On-Chain Vault (PDA)</h3>
            <p>Program-derived address · native Solana execution</p>
          </div>
        </div>
        <p className="aap-copy">
          No private key exists for this treasury vault. Its address is derived by the CiphDocks program, and only
          that program can authorize transfers out of the vault's token account. The Solana runtime enforces the
          program's rules: at least 20% of supply offered on Day 1, 0% team unlock at token generation with a hard
          365-day cliff, a fixed-epoch AI-agent spend cap, and native Solana authority checks. The vault uses standard
          32-byte Solana public keys and zero custom post-quantum cryptography. The Devnet program remains upgradeable
          during hackathon development.
        </p>
        <div style={{ margin: "12px 0" }}>
          <TreasuryCliffBadge
            treasuryPda={a.treasury}
            cliffTs={BigInt(shown.treasury.cliffTs)}
            lockedAmount={BigInt(shown.treasury.lockedAmount)}
            totalSpent={BigInt(shown.treasury.totalSpent)}
            liveVaultBalance={BigInt(shown.tokenBalance)}
            decimals={6}
            symbol="tokens"
          />
        </div>
        <dl className="aap-addresses">
          {addresses.map(([label, address]) => (
            <div key={label}><dt>{label}</dt><dd><AddressLink address={address} /></dd></div>
          ))}
        </dl>
      </div>

      <div className="lp-proof-panel">
        <div className="lp-proof-head">
          <div>
            <h3><span className="lp-dot" /> Verified Live Devnet Attack Log</h3>
            <p>Finalized transactions recorded on {new Date(receipt.generatedAt).toLocaleString("en-US", {
              timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short",
            })} PT. These are historical receipts; open a transaction to inspect its on-chain error.</p>
          </div>
        </div>
        <div className="aap-attacks">
          {receipt.attacks.map((attack, i) => (
            <article className="aap-attack" key={attack.id}>
              <div className="lp-proof-label">{String(i + 1).padStart(2, "0")} / {attack.attackerRole}</div>
              <h4>{attack.name}</h4>
              <p>{attack.note}</p>
              <dl>
                <div><dt>Instruction</dt><dd className="lp-mono">{attack.instruction}</dd></div>
                <div><dt>Program error</dt><dd className="lp-mono aap-error">{formatDemoError(attack.errorCode)}</dd></div>
                <div><dt>Finalized slot</dt><dd className="lp-mono">{attack.slot.toLocaleString("en-US")}</dd></div>
              </dl>
              <a className="aap-link" href={solscanDevnetTx(attack.signature)} target="_blank" rel="noopener noreferrer"
                aria-label={"View " + attack.name + " transaction on Solscan Devnet"}>
                View rejected transaction on Solscan <span aria-hidden="true">↗</span>
              </a>
            </article>
          ))}
        </div>
        <p className="lp-caveat">
          A different wallet signing as itself is rejected with <code>Custom(31) Unauthorized</code>.
          Naming the authorized agent or owner without that authority's signature is rejected with{" "}
          <code>Custom(2) NotSigner</code>. The over-cap live attempt stops at the cliff check; the separate
          post-cliff spend cap is covered by the Rust test suite.
        </p>
      </div>

      <div className="lp-proof-panel">
        <div className="lp-proof-head">
          <div>
            <h3><span className={"lp-dot " + (status === "verified" ? "" : "lp-dot-muted")} /> Live On-Chain Integrity Check</h3>
            <p aria-live="polite">
              {status === "idle" && "Showing recorded receipts. Read the current finalized state directly from Solana Devnet."}
              {status === "loading" && "Reading the treasury, token account, mint, and auction from Solana Devnet…"}
              {status === "verified" && live && <>Verified directly on Solana Devnet at finalized slot <span className="lp-mono">{live.snapshot.slot.toLocaleString("en-US")}</span>.</>}
              {status === "failed" && <>Live verification failed: {error} Showing recorded receipts below.</>}
            </p>
          </div>
          <button type="button" className="lp-btn lp-btn-secondary lp-btn-small" disabled={status === "loading"} onClick={verify}>
            {status === "loading" ? "Verifying…" : "Verify Live on Devnet RPC"}
          </button>
        </div>

        <div className="aap-balances">
          <div><span>Before attacks</span><strong>{tokens(receipt.before.tokenBalance)}</strong><small>tokens · {receipt.before.tokenBalance} base units</small></div>
          <div><span>After attacks</span><strong>{tokens(receipt.after.tokenBalance)}</strong><small>tokens · {receipt.after.tokenBalance} base units</small></div>
          <div>
            <span>Current live balance</span>
            <strong>{live ? tokens(live.snapshot.tokenBalance) : "—"}</strong>
            <small>{live ? "tokens · " + live.snapshot.tokenBalance + " base units" : status === "failed" ? "Not verified" : "Run the live check"}</small>
          </div>
        </div>

        <p className="aap-subhead">{live ? "Live Devnet state" : "Recorded state after attacks"}</p>
        <dl className="aap-state">
          <div><dt>lockedAmount</dt><dd>{tokens(shown.treasury.lockedAmount)} tokens</dd></div>
          <div><dt>totalSpent</dt><dd>{shown.treasury.totalSpent} base units</dd></div>
          <div><dt>cliffTs</dt><dd>{date(shown.treasury.cliffTs)}</dd></div>
          <div><dt>epochSpendCap</dt><dd>{tokens(shown.treasury.epochSpendCap)} tokens / day</dd></div>
          <div><dt>mintAuthority</dt><dd>{shown.mint.mintAuthority === null ? "null (revoked)" : shown.mint.mintAuthority}</dd></div>
          <div><dt>freezeAuthority</dt><dd>{shown.mint.freezeAuthority === null ? "null (revoked)" : shown.mint.freezeAuthority}</dd></div>
        </dl>
        {live && <p className="lp-caveat">Auction #{receipt.auctionId} offered {tokens(live.saleSupply)} tokens, 30% of the launch supply.</p>}

        <details className="aap-details">
          <summary>Setup and SOL recovery transactions</summary>
          <ul>
            {[...receipt.setup, ...receipt.cleanup].map((tx) => (
              <li key={tx.signature}>
                <a className="aap-link" href={solscanDevnetTx(tx.signature)} target="_blank" rel="noopener noreferrer">{tx.label} ↗</a>
                <span className="lp-mono lp-muted">slot {tx.slot.toLocaleString("en-US")}</span>
              </li>
            ))}
          </ul>
        </details>
      </div>

      <div className="lp-proof-panel">
        <div className="lp-proof-head">
          <div>
            <h3>Reproduce this demo</h3>
            <p>Run from the repository root with Node.js 22.6 or later and a funded Solana Devnet keypair.</p>
          </div>
        </div>
        <pre className="aap-command"><code>{DEMO_COMMAND}</code></pre>
        <p className="lp-caveat">
          Uses <code>.solana-devnet-keypair.json</code> or the file named by <code>SOLANA_KEYPAIR_PATH</code>.
          Each run creates a fresh Devnet launch, saves verified public receipts, and returns leftover Devnet SOL
          from the temporary wallets. No USDC or real money is spent. Apache-2.0.
        </p>
      </div>
    </section>
  );
}
