// SPDX-License-Identifier: Apache-2.0
import type { LandingDestination } from "./LandingPage";
import "./landing.css";
import "./ux-polish.css";

const stages = [
  { title: ["Atomic", "3-Bucket Lock"], lines: ["Auction, liquidity, and", "team tokens locked", "in one transaction."], color: "#14f195" },
  { title: ["Sealed Commit", "& Reveal"], lines: ["Buyers hide their bids,", "then reveal them after", "bidding closes."], color: "#5eead4" },
  { title: ["Uniform", "Clearing Price"], lines: ["Every winner pays", "the same price", "per token."], color: "#67e8f9" },
  { title: ["1-Slot Raydium", "Auto-LP"], lines: ["Liquidity is locked, or", "everyone gets 100%", "refunds below the goal."], color: "#c4b5fd" },
];

const split = [
  { label: "Public Auction", short: "Auction", percent: 60, amount: "600,000", color: "#14f195" },
  { label: "Raydium Auto-LP Reserve", short: "Auto-LP", percent: 20, amount: "200,000", color: "#67e8f9" },
  { label: "365-Day Team Cliff Vault", short: "Team lock", percent: 20, amount: "200,000", color: "#c4b5fd" },
];

const bidders = [
  { name: "Bidder A", bid: "30,000", tokens: "300,000", refund: "10,000", share: 50 },
  { name: "Bidder B", bid: "18,000", tokens: "180,000", refund: "22,000", share: 30 },
  { name: "Bidder C", bid: "12,000", tokens: "120,000", refund: "28,000", share: 20 },
];

export function HowItWorksPage({ onNavigate }: { onNavigate: (destination: LandingDestination) => void }) {
  return (
    <div className="landing ux-page" id="panel-how-it-works" role="tabpanel" aria-labelledby="tab-how-it-works">
      <div className="lp-container ux-page-end">
        <header className="ux-page-head">
          <div className="lp-kicker">HOW IT WORKS</div>
          <h1>A fair launch, from start to finish.</h1>
          <p>Lock the supply, collect sealed bids, settle at one price, and create permanently locked liquidity.</p>
        </header>

        <section className="ux-card" aria-labelledby="how-lifecycle">
          <h2 id="how-lifecycle">The four-stage fair-launch lifecycle</h2>
          <svg className="ux-svg ux-desktop-svg" viewBox="0 0 1120 250" role="img" aria-labelledby="flow-title flow-desc">
            <title id="flow-title">Four-stage fair-launch lifecycle</title>
            <desc id="flow-desc">Atomic 3-bucket lock, followed by sealed commit and reveal, uniform clearing price, and 1-slot Raydium Auto-LP or 100% refunds.</desc>
            {stages.map((s, i) => {
              const x = 4 + i * 286;
              return (
                <g key={i}>
                  <rect x={x} y="12" width="254" height="226" rx="16" fill="#101827" stroke="#334155" />
                  <circle cx={x + 36} cy="48" r="18" fill={s.color} />
                  <text x={x + 36} y="54" textAnchor="middle" fill="#070b12" fontSize="17" fontWeight="700">{i + 1}</text>
                  <text x={x + 20} y="101" fill="#f8fafc" fontSize="22" fontWeight="700">{s.title[0]}</text>
                  <text x={x + 20} y="128" fill={s.color} fontSize="22" fontWeight="700">{s.title[1]}</text>
                  {s.lines.map((line, j) => <text key={j} x={x + 20} y={166 + j * 23} fill="#cbd5e1" fontSize="16">{line}</text>)}
                  {i < stages.length - 1 && <path d={"M" + (x + 261) + " 125h17m-7-7 7 7-7 7"} fill="none" stroke="#94a3b8" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />}
                </g>
              );
            })}
          </svg>
          <svg className="ux-svg ux-mobile-svg" viewBox="0 0 320 650" role="img" aria-labelledby="flow-mobile-title">
            <title id="flow-mobile-title">Four-stage fair-launch lifecycle: atomic lock, sealed commit and reveal, uniform clearing price, then Raydium Auto-LP or full refunds</title>
            {stages.map((s, i) => {
              const y = 2 + i * 166;
              return (
                <g key={i}>
                  <rect x="1" y={y} width="318" height="142" rx="14" fill="#101827" stroke="#334155" />
                  <circle cx="30" cy={y + 31} r="15" fill={s.color} />
                  <text x="30" y={y + 36} textAnchor="middle" fill="#070b12" fontSize="15" fontWeight="700">{i + 1}</text>
                  <text x="54" y={y + 37} fill="#f8fafc" fontSize="17" fontWeight="700">{s.title.join(" ")}</text>
                  {s.lines.map((line, j) => <text key={j} x="18" y={y + 70 + j * 23} fill="#cbd5e1" fontSize="16">{line}</text>)}
                  {i < stages.length - 1 && <path d={"M160 " + (y + 146) + "v14m-6-6 6 6 6-6"} fill="none" stroke="#94a3b8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />}
                </g>
              );
            })}
          </svg>
          <p className="ux-note">After a successful auction, anyone can trigger the single-transaction Raydium pool creation. The caller pays the Devnet SOL pool fee and rent, and the resulting LP tokens are permanently held by a keyless PDA.</p>
        </section>

        <section className="ux-card" aria-labelledby="how-split">
          <div className="lp-kicker">ILLUSTRATIVE DEVNET EXAMPLE</div>
          <h2 id="how-split">1,000,000 tokens, split in one transaction</h2>
          <svg className="ux-svg ux-split-svg" viewBox="0 0 1000 76" role="img" aria-labelledby="split-title">
            <title id="split-title">60% public auction, 20% Raydium Auto-LP reserve, 20% team lock</title>
            <rect x="0" y="8" width="596" height="60" rx="10" fill="#14f195" />
            <rect x="602" y="8" width="194" height="60" rx="10" fill="#67e8f9" />
            <rect x="802" y="8" width="198" height="60" rx="10" fill="#c4b5fd" />
            <text x="298" y="47" textAnchor="middle" fill="#070b12" fontSize="28" fontWeight="750">60%</text>
            <text x="699" y="47" textAnchor="middle" fill="#070b12" fontSize="28" fontWeight="750">20%</text>
            <text x="901" y="47" textAnchor="middle" fill="#070b12" fontSize="28" fontWeight="750">20%</text>
          </svg>
          <div className="ux-split-list">
            {split.map((s) => (
              <div key={s.label} className="ux-subcard">
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="6" fill={s.color} /></svg>
                <span>{s.percent}% {s.label}</span>
                <strong>{s.amount} <small>tokens</small></strong>
              </div>
            ))}
          </div>
          <p className="ux-highlight"><strong>0% Creator Day-1 Unlock.</strong> The creator holds no unlocked tokens when the launch completes.</p>
        </section>

        <section className="ux-card" aria-labelledby="how-price">
          <div className="lp-kicker">ILLUSTRATIVE DEVNET EXAMPLE</div>
          <h2 id="how-price">Three bidders, one uniform clearing price</h2>
          <p className="ux-note">Each bidder deposits the same 40,000 USDC escrow and privately chooses how much to spend on the 600,000 public auction tokens. Tokens are shared in proportion to the revealed bids.</p>

          <div className="ux-price-equation">
            <span>60,000 USDC total bids</span><span aria-hidden="true">÷</span><span>600,000 tokens</span><span aria-hidden="true">=</span><strong>$0.10 per token</strong>
          </div>

          <svg className="ux-svg ux-bid-svg" viewBox="0 0 640 210" role="img" aria-labelledby="bid-chart-title">
            <title id="bid-chart-title">Bidder A receives 300,000 tokens, Bidder B 180,000, and Bidder C 120,000, all at $0.10 per token</title>
            {bidders.map((b, i) => (
              <g key={b.name}>
                <text x="0" y={34 + i * 68} fill="#f1f5f9" fontSize="20" fontWeight="600">{b.name}</text>
                <rect x="120" y={12 + i * 68} width="380" height="34" rx="7" fill="#1e293b" />
                <rect x="120" y={12 + i * 68} width={b.share * 7.6} height="34" rx="7" fill={["#14f195", "#67e8f9", "#c4b5fd"][i]} />
                <text x="516" y={35 + i * 68} fill="#f1f5f9" fontSize="20" fontWeight="600">{b.tokens}</text>
              </g>
            ))}
          </svg>

          <div className="ux-table-wrap" role="region" aria-label="Uniform clearing price example" tabIndex={0}>
            <table className="ux-table ux-bid-table">
              <thead><tr><th scope="col">Bidder</th><th scope="col">Sealed bid (USDC)</th><th scope="col">Tokens received</th><th scope="col">Price paid</th><th scope="col">USDC refunded</th></tr></thead>
              <tbody>
                {bidders.map((b) => (
                  <tr key={b.name}><th scope="row">{b.name}</th><td data-label="Sealed bid (USDC)">{b.bid}</td><td data-label="Tokens received">{b.tokens}</td><td data-label="Price paid">$0.10</td><td data-label="USDC refunded">{b.refund}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="ux-note">With a 50% Liquidity USDC Share, 30,000 USDC goes to the builder and 30,000 USDC is paired with the 200,000 reserved tokens in the Raydium pool.</p>
          <p className="ux-note ux-live-link">
            See a real auction on-chain:{" "}
            <a href="https://explorer.solana.com/address/9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW?cluster=devnet" target="_blank" rel="noopener noreferrer">Live Devnet Auction #4 on Solana Explorer ↗</a>
            {" · "}
            <a href="https://explorer.solana.com/address/EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s?cluster=devnet" target="_blank" rel="noopener noreferrer">Live Devnet Auction #3 on Solana Explorer ↗</a>
          </p>
          <div className="ux-refund">
            <strong>If the total raise is below the Minimum Raise Goal</strong>
            <p>For example, if this auction needed 80,000 USDC, it would not graduate. No liquidity pool would be created, and every bidder could recover 100% of their USDC.</p>
          </div>
        </section>

        <section className="ux-two ux-guides" aria-label="Step-by-step guides">
          <article className="ux-card">
            <h2>Launch a token</h2>
            <ol className="ux-numbered">
              <li><strong>Prepare your token.</strong> Create a new standard SPL token or verify an existing Devnet mint.</li>
              <li><strong>Choose your split and auction rules.</strong> Set the public auction share, liquidity reserve, team lock, and minimum raise.</li>
              <li><strong>Review and sign.</strong> Check the schedule and approve the launch in your wallet.</li>
            </ol>
            <button type="button" className="lp-btn lp-btn-primary" onClick={() => onNavigate("create")}>Launch on Devnet</button>
          </article>
          <article className="ux-card">
            <h2>Bid in an auction</h2>
            <ol className="ux-numbered">
              <li><strong>Commit a sealed bid.</strong> Choose an auction, enter your USDC bid, and save your bid receipt.</li>
              <li><strong>Reveal your bid.</strong> Return during the reveal window and reveal the bid using your saved receipt.</li>
              <li><strong>Claim tokens or refunds.</strong> After the auction clears, claim your tokens and any unused USDC.</li>
            </ol>
            <button type="button" className="lp-btn lp-btn-secondary" onClick={() => onNavigate("launches")}>Browse live auctions</button>
          </article>
        </section>

        <section className="ux-card">
          <h2>Get started with test funds</h2>
          <div className="lp-start">
            <div><span>1</span><p><strong>Get test funds</strong><a href="https://faucet.solana.com/" target="_blank" rel="noopener noreferrer">Solana Devnet SOL ↗</a><a href="https://faucet.circle.com/" target="_blank" rel="noopener noreferrer">Circle Devnet USDC ↗</a></p></div>
            <div><span>2</span><p><strong>Connect your wallet</strong><small>Use Phantom or Solflare on Solana Devnet.</small></p></div>
            <div><span>3</span><p><strong>Save your bid receipt</strong><small>Download a backup. You need its secret to reveal your bid.</small></p></div>
          </div>
          <div className="ux-links ux-more">
            <button type="button" className="lp-text-btn" onClick={() => onNavigate("commitments")}>Try the commitment builder →</button>
            <button type="button" className="lp-text-btn" onClick={() => onNavigate("security")}>Explore Security &amp; Audits →</button>
          </div>
        </section>
      </div>
    </div>
  );
}
