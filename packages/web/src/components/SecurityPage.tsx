// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { RAYDIUM_CPMM_DEVNET_PROGRAM_ID, formatBaseUnits } from "../solana/devnet.ts";
import { devnetExplorerAccountUrl, solscanDevnetAccountUrl } from "../solana/cliff-badge.ts";
import {
  LANDING_MINT, PROOF_ACCOUNTS, fetchLandingProof, type LandingProof,
} from "../solana/landing-proof.ts";
import {
  RECORDED_DEPLOYMENT, SECURITY_AUCTIONS, fetchProgramBinaryProof, fetchSecurityTreasuries,
} from "../solana/security-proof.ts";
import { TreasuryCliffBadge } from "./TreasuryCliffBadge.tsx";
import { AdversarialAgentProofPanel } from "./AdversarialAgentProofPanel.tsx";
import {
  AUCTION4_CLEAR_PROOF,
  LAUNCH6_AUTO_LP_PROOF,
  explorerTxUrl,
} from "../solana/launch6-proof.ts";
import "./landing.css";
import "./ux-polish.css";

function ExplorerLinks({ address, label }: { address: string; label: string }) {
  return (
    <span className="ux-links">
      <a href={devnetExplorerAccountUrl(address)} target="_blank" rel="noopener noreferrer" aria-label={"View " + label + " on Solana Explorer Devnet"}>Solana Explorer ↗</a>
      <a href={solscanDevnetAccountUrl(address)} target="_blank" rel="noopener noreferrer" aria-label={"View " + label + " on Solscan Devnet"}>Solscan ↗</a>
    </span>
  );
}

const scorecard = [
  ["PR #16", "Live Devnet tag 23 with 105 KB Associated Token Program", "Live Devnet", "Zero OOM. Custom(14) for open Auction #4; Custom(58) for legacy Auction #3.", "45,864 CU / 45,873 CU"],
  ["PR #16", "Full Raydium CPMM CPI (launch token < USDC)", "Local validator", "err: null. LP tokens locked in keyless lp_authority.", "366,633 CU"],
  ["PR #16", "Full Raydium CPMM CPI (USDC < launch token)", "Local validator", "err: null. LP tokens locked in keyless lp_authority.", "355,600 CU"],
  ["PR #16", "Live Devnet tag 22 atomic 3-bucket launch (both sort orders)", "Live Devnet", "err: null. Entire supply allocated atomically.", "187,014–193,029 CU instruction; 201,165–213,180 CU total"],
  ["PR #14", "Short cliff (< 365 days)", "Devnet program", "Rejected: Custom(52).", "50,209 CU"],
  ["PR #16", "Underfunded seeding / caller lacks SOL", "Devnet program", "Rejected atomically: System Custom(1) / Custom(44).", "—"],
  ["PR #16", "Spoofed AMM config, fee receiver, or pool PDA", "Devnet program", "Rejected: Custom(58).", "—"],
  ["PR #16", "Spoofed Raydium program / reversed vaults", "Devnet program", "Rejected: Custom(55) / Raydium Custom(2006).", "—"],
  ["PR #14–#16", "Legacy Devnet Auctions #3 & #4", "Live Devnet", "V1 intact. 500,000 tokens locked each; totalSpent = 0.", "—"],
  ["Current", "Automated test suite", "Local", "119 Solana program tests, 7 CPI crate tests, and 271 JS/TS tests. Raydium CPMM Auto-LP, min-raise graduation, and 365-day keyless TreasuryVault locks are covered.", "—"],
];

function useRead<T>(load: (signal: AbortSignal) => Promise<T>, attempt: number, enabled = true) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(() => controller.abort(), 20000);
    setLoading(true);
    setData(null);
    setError(null);
    load(controller.signal)
      .then((value) => { if (active) setData(value); })
      .catch((e: unknown) => {
        if (active) setError(controller.signal.aborted ? "Solana Devnet RPC timed out." : e instanceof Error ? e.message : "Live verification failed.");
      })
      .finally(() => {
        window.clearTimeout(timer);
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [load, attempt, enabled]);
  return { data, error, loading };
}

const loadAccounts = (signal: AbortSignal): Promise<LandingProof> => fetchLandingProof(signal);

export function SecurityPage() {
  const [attempt, setAttempt] = useState(0);
  const [binaryAttempt, setBinaryAttempt] = useState(0);
  const treasuries = useRead(fetchSecurityTreasuries, attempt);
  const accounts = useRead(loadAccounts, attempt);
  const binary = useRead(fetchProgramBinaryProof, binaryAttempt, binaryAttempt > 0);
  const d = RECORDED_DEPLOYMENT;

  return (
    <div className="landing ux-page" id="panel-security" role="tabpanel" aria-labelledby="tab-security">
      <div className="lp-container">
        <header className="ux-page-head">
          <div className="lp-kicker">SECURITY &amp; AUDITS · READ-ONLY</div>
          <h1>Verify every guarantee on-chain.</h1>
          <p>Inspect the Solana Devnet deployment, locked treasuries, and security test results without connecting a wallet.</p>
        </header>

        <nav className="ux-jump" aria-label="Security sections">
          {[["sec-program", "Program"], ["sec-treasuries", "Treasury locks"], ["sec-launch6", "Launch #6 Auto-LP"], ["lp-agent-proof", "Agent attack tests"], ["sec-scorecard", "Stress tests"]].map(([id, label]) => (
            <button type="button" key={id} onClick={() => document.getElementById(id)?.scrollIntoView({ block: "start" })}>{label}</button>
          ))}
        </nav>

        <section className="ux-card" id="sec-program" aria-labelledby="sec-program-title">
          <div className="ux-card-head">
            <div><div className="lp-kicker">01 / DEPLOYMENT</div><h2 id="sec-program-title">Solana Devnet Program</h2></div>
            <button type="button" className="lp-btn lp-btn-secondary lp-btn-small" disabled={binary.loading} onClick={() => setBinaryAttempt((n) => n + 1)}>
              {binary.loading ? "Verifying binary…" : "Verify binary on Devnet"}
            </button>
          </div>
          <dl className="ux-details">
            <div className="ux-wide"><dt>CiphDocks Program ID</dt><dd><code>{d.programId}</code><ExplorerLinks address={d.programId} label="CiphDocks program" /></dd></div>
            <div><dt>Upgrade Slot</dt><dd><code>{d.upgradeSlot}</code><span className="ux-links"><a href={"https://explorer.solana.com/block/" + d.upgradeSlot + "?cluster=devnet"} target="_blank" rel="noopener noreferrer">Upgrade slot on Explorer ↗</a></span></dd></div>
            <div><dt>SBF Size</dt><dd><code>{d.size.toLocaleString("en-US")} bytes</code></dd></div>
            <div className="ux-wide"><dt>Binary SHA-256</dt><dd><code>{d.sha256}</code></dd></div>
            <div className="ux-wide"><dt>Raydium CPMM Devnet Program</dt><dd><code>{RAYDIUM_CPMM_DEVNET_PROGRAM_ID}</code><ExplorerLinks address={RAYDIUM_CPMM_DEVNET_PROGRAM_ID} label="Raydium CPMM program" /></dd></div>
          </dl>
          <p className="ux-note" aria-live="polite">
            {binary.data
              ? (binary.data.matches ? "Verified: " : "Mismatch: ") + "Live Devnet binary at slot " + binary.data.slot.toLocaleString("en-US") + " has SHA-256 " + binary.data.sha256 + ", " + binary.data.size.toLocaleString("en-US") + " bytes, upgraded at slot " + binary.data.upgradeSlot + "."
              : binary.error
                ? "Live binary verification failed: " + binary.error
                : "Recorded deployment values are shown above. Verify the binary to read and hash the current program directly from Solana Devnet."}
          </p>
        </section>

        <section className="ux-card" id="sec-treasuries" aria-labelledby="sec-treasuries-title">
          <div className="ux-card-head">
            <div><div className="lp-kicker">02 / KEYLESS VAULTS</div><h2 id="sec-treasuries-title">Treasury &amp; Team Locks</h2></div>
            <button type="button" className="lp-btn lp-btn-secondary lp-btn-small" disabled={treasuries.loading || accounts.loading} onClick={() => setAttempt((n) => n + 1)}>Refresh live data</button>
          </div>
          <p className="ux-note" aria-live="polite">
            {treasuries.loading && "Reading Auctions #3 and #4 and their treasury vaults from Solana Devnet…"}
            {treasuries.data && <>Live data read from Solana Devnet at confirmed slot {treasuries.data.slot.toLocaleString("en-US")}.</>}
            {treasuries.error && <>Live treasury data is unavailable: {treasuries.error} Recorded reference values are shown below.</>}
          </p>
          <div className="ux-stack">
            {SECURITY_AUCTIONS.map((target) => {
              const live = treasuries.data?.items.find((item) => item.id === target.id);
              return (
                <article className="ux-subcard" key={target.address}>
                  <div className="ux-card-head">
                    <h3>Devnet Auction #{target.id.toString()}</h3>
                    <ExplorerLinks address={target.address} label={"Auction #" + target.id} />
                  </div>
                  <code className="ux-address">{target.address}</code>
                  {target.id === 4n ? (
                    <p className="ux-note">
                      Recorded status: cleared ·{" "}
                      <a href={explorerTxUrl(AUCTION4_CLEAR_PROOF.clearTx)} target="_blank" rel="noopener noreferrer">ClearAuction transaction on Solana Explorer ↗</a>
                    </p>
                  ) : null}
                  {live ? (
                    <>
                      <p className="ux-note">Live · V{live.layoutVersion} auction · {live.status} · {formatBaseUnits(live.treasury.lockedAmount, 6)} tokens locked · totalSpent = {live.treasury.totalSpent.toString()}</p>
                      <TreasuryCliffBadge
                        treasuryPda={live.treasury.address}
                        cliffTs={live.treasury.cliffTs}
                        lockedAmount={live.treasury.lockedAmount}
                        totalSpent={live.treasury.totalSpent}
                        liveVaultBalance={live.vaultBalance}
                        decimals={6}
                        symbol="tokens"
                      />
                      <div className="ux-vault-row"><span>Vault token account</span><ExplorerLinks address={live.vault} label={"Auction #" + target.id + " vault"} /></div>
                    </>
                  ) : (
                    <p className="ux-note">Recorded reference: 500,000 tokens locked · totalSpent = 0 · 365-day cliff. Not currently verified live.</p>
                  )}
                </article>
              );
            })}
          </div>

          <details className="ux-details-toggle">
            <summary>Additional live account checks</summary>
            <p className="ux-note" aria-live="polite">
              {accounts.loading && "Reading four accounts from Solana Devnet RPC…"}
              {accounts.data && <>Read directly from Solana Devnet RPC at confirmed slot {accounts.data.slot.toLocaleString("en-US")}.</>}
              {accounts.error && <>Live account checks are unavailable: {accounts.error}</>}
            </p>
            <div className="lp-proof-grid">
              {PROOF_ACCOUNTS.map((account, i) => {
                const live = accounts.data?.accounts[i];
                return (
                  <article className="lp-proof-card" key={account.id}>
                    <h4>{account.label}</h4>
                    <span className={"lp-status " + (live?.status === "verified" ? "lp-status-ok" : live ? "lp-status-bad" : "")}>
                      {live ? live.status === "verified" ? "Verified on Devnet RPC" : live.status === "missing" ? "Account not found" : "Verification failed" : accounts.loading ? "Checking Devnet RPC…" : "Live check unavailable"}
                    </span>
                    <p className="lp-proof-detail">{live ? live.detail : account.description}</p>
                    <ExplorerLinks address={account.address} label={account.label} />
                  </article>
                );
              })}
            </div>
            <div className="ux-vault-row">
              <span>Auction #3 token mint{accounts.data?.mint ? " · Supply " + accounts.data.mint.supply + " · mintAuthority: " + (accounts.data.mint.mintRevoked ? "null" : "active") + " · freezeAuthority: " + (accounts.data.mint.freezeRevoked ? "null" : "active") : ""}</span>
              <ExplorerLinks address={LANDING_MINT} label="Auction #3 token mint" />
            </div>
          </details>
        </section>

        <section className="ux-card" id="sec-launch6" aria-labelledby="sec-launch6-title">
          <div className="ux-card-head">
            <div>
              <div className="lp-kicker">03 / LIVE AUTO-LP PROOF</div>
              <h2 id="sec-launch6-title">Launch #6 V3 Atomic Fair Launch + Raydium CPMM Auto-LP</h2>
            </div>
            <ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.auctionPda} label="Launch #6 PDA" />
          </div>
          <p className="ux-note">
            Finalized Solana Devnet proof recorded on 2026-12-27. Launch #6 cleared after raising {LAUNCH6_AUTO_LP_PROOF.raisedUsdc} USDC and selling {LAUNCH6_AUTO_LP_PROOF.soldTokens} tokens, then seeded a Raydium CPMM pool in one <code>SeedRaydiumCpmmLp</code> transaction. LP reserve <code>seeded = true</code> with {LAUNCH6_AUTO_LP_PROOF.lpReserveTokens} tokens and {LAUNCH6_AUTO_LP_PROOF.lpReserveUsdc} USDC.
          </p>
          <dl className="ux-details">
            <div className="ux-wide"><dt>Launch #6 PDA</dt><dd><code>{LAUNCH6_AUTO_LP_PROOF.auctionPda}</code><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.auctionPda} label="Launch #6 PDA" /></dd></div>
            <div className="ux-wide"><dt>Launch mint</dt><dd><code>{LAUNCH6_AUTO_LP_PROOF.launchMint}</code><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.launchMint} label="Launch #6 mint" /></dd></div>
            <div><dt>Layout / LP share</dt><dd><span>V3 · <code>lpQuoteBps = {LAUNCH6_AUTO_LP_PROOF.lpQuoteBps}</code></span></dd></div>
            <div><dt>Raised / sold</dt><dd><span>{LAUNCH6_AUTO_LP_PROOF.raisedUsdc} USDC · {LAUNCH6_AUTO_LP_PROOF.soldTokens} tokens</span></dd></div>
            <div className="ux-wide"><dt>Treasury PDA</dt><dd><span><code>{LAUNCH6_AUTO_LP_PROOF.treasuryPda}</code> · {LAUNCH6_AUTO_LP_PROOF.treasuryLockedTokens} tokens locked for 365 days</span><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.treasuryPda} label="Launch #6 treasury" /></dd></div>
            <div className="ux-wide"><dt>LP Reserve PDA</dt><dd><code>{LAUNCH6_AUTO_LP_PROOF.lpReservePda}</code><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.lpReservePda} label="Launch #6 LP reserve" /></dd></div>
            <div className="ux-wide"><dt>Raydium CPMM pool</dt><dd><code>{LAUNCH6_AUTO_LP_PROOF.raydiumPool}</code><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.raydiumPool} label="Launch #6 Raydium CPMM pool" /></dd></div>
            <div className="ux-wide"><dt>LP mint</dt><dd><code>{LAUNCH6_AUTO_LP_PROOF.lpMint}</code><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.lpMint} label="Launch #6 LP mint" /></dd></div>
            <div className="ux-wide"><dt>Pool launch-token vault</dt><dd><span><code>{LAUNCH6_AUTO_LP_PROOF.poolTokenVault}</code> · {LAUNCH6_AUTO_LP_PROOF.lpReserveTokens} tokens</span><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.poolTokenVault} label="Launch #6 pool token vault" /></dd></div>
            <div className="ux-wide"><dt>Pool USDC vault</dt><dd><span><code>{LAUNCH6_AUTO_LP_PROOF.poolUsdcVault}</code> · {LAUNCH6_AUTO_LP_PROOF.lpReserveUsdc} USDC</span><ExplorerLinks address={LAUNCH6_AUTO_LP_PROOF.poolUsdcVault} label="Launch #6 pool USDC vault" /></dd></div>
          </dl>
          <p className="ux-note ux-live-link">
            <a href={explorerTxUrl(LAUNCH6_AUTO_LP_PROOF.seedRaydiumCpmmLpTx)} target="_blank" rel="noopener noreferrer">SeedRaydiumCpmmLp transaction on Solana Explorer ↗</a>
            {" · "}
            <a href={explorerTxUrl(LAUNCH6_AUTO_LP_PROOF.clearAuctionTx)} target="_blank" rel="noopener noreferrer">ClearAuction transaction on Solana Explorer ↗</a>
            {" · "}
            <a href={explorerTxUrl(LAUNCH6_AUTO_LP_PROOF.createFairLaunchAtomicWithLpTx)} target="_blank" rel="noopener noreferrer">CreateFairLaunchAtomicWithLp transaction on Solana Explorer ↗</a>
          </p>
        </section>
      </div>

      <AdversarialAgentProofPanel />

      <div className="lp-container ux-page-end">
        <section className="ux-card" id="sec-scorecard" aria-labelledby="sec-scorecard-title">
          <div className="lp-kicker">04 / PERFORMANCE &amp; ADVERSARIAL TESTS</div>
          <h2 id="sec-scorecard-title">PR #14–#16 Security &amp; Raydium CPMM Stress Tests</h2>
          <p className="ux-note">Recorded Raydium and cliff stress tests, plus the current automated suite: 119 Solana program tests, 7 CPI crate tests, and 271 JS/TS tests. CU means Solana compute units. A rejected attack is a passing security test. CiphDocks uses standard Solana accounts and adds zero custom post-quantum cryptography.</p>
          <div className="ux-table-wrap" role="region" aria-label="Security and Raydium stress-test results" tabIndex={0}>
            <table className="ux-table ux-scorecard">
              <thead><tr><th scope="col">Test</th><th scope="col" className="ux-result-col">Result</th><th scope="col">Outcome</th><th scope="col">Compute units</th></tr></thead>
              <tbody>
                {scorecard.map(([pr, name, env, outcome, cu]) => (
                  <tr key={name}>
                    <th scope="row"><span className="ux-pr">{pr} · {env}</span>{name}</th>
                    <td data-label="Result"><span className="lp-status lp-status-ok">PASS</span></td>
                    <td data-label="Outcome">{outcome}</td>
                    <td data-label="Compute units" className="lp-mono">{cu}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="ux-note">The two live tag 23 checks above confirm that the program rejects premature or legacy seeding without running out of memory. Successful full Raydium pool creation was verified on a local validator in both mint orders, and Launch #6 later seeded a live Devnet Raydium CPMM pool through <code>SeedRaydiumCpmmLp</code>.</p>
        </section>
        <p className="ux-note ux-disclaimer">CiphDocks is experimental and has not undergone a formal third-party security audit. These are internal and independent review tests. The Devnet program remains upgradeable during hackathon development. Use test funds only.</p>
      </div>
    </div>
  );
}
