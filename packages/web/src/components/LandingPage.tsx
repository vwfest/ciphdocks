// SPDX-License-Identifier: Apache-2.0
import "./landing.css";
import "./ux-polish.css";

export type LandingDestination = "launches" | "create" | "commitments" | "agents" | "swap" | "security" | "how-it-works";

interface Props {
  onNavigate: (destination: LandingDestination) => void;
  swapEnabled: boolean;
}

const icons = {
  code: "m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16",
  users: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm7-7.87a4 4 0 0 1 0 7.75",
  layers: "m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5",
};

const benefits = [
  {
    audience: "Builders & Engineers",
    title: "Launch fairly. Get funded.",
    icon: "code" as const,
    tone: "lp-emerald",
    items: [
      ["Fair-price discovery in USDC", "Sealed bids discover one uniform price for every winning buyer."],
      ["Instant USDC runway", "Claim your share of the raised USDC as soon as a successful auction clears."],
      ["1-slot native Raydium CPMM Auto-LP", "Create and seed a Raydium liquidity pool in a single transaction at graduation."],
      ["Zero custom vesting contract cost", "Use the built-in 365-day keyless PDA cliff instead of writing a vesting contract."],
    ],
    action: "Create a launch",
    destination: "create" as LandingDestination,
  },
  {
    audience: "Everyday Buyers",
    title: "Same rules. Same price.",
    icon: "users" as const,
    tone: "lp-violet",
    items: [
      ["Zero sniper block-0 advantage", "Sealed commit-reveal bidding hides your bid, so arriving first gives no pricing edge."],
      ["One uniform clearing price", "Every winner pays the same price, and unused USDC is refunded."],
      ["100% USDC refunds below the goal", "If the minimum raise is missed, every bidder is entitled to a full USDC refund."],
      ["Hard 365-day team lock", "Team tokens stay locked on-chain for at least one year."],
    ],
    action: "Browse auctions",
    destination: "launches" as LandingDestination,
  },
  {
    audience: "Solana Ecosystem",
    title: "Open markets, built natively.",
    icon: "layers" as const,
    tone: "lp-cyan",
    items: [
      [">=20% Day-1 public auction float", "At least one fifth of every fair launch is offered to the public."],
      ["Native non-Anchor Rust execution", "Auctions, settlement, and locks run on-chain with zero off-chain crutches."],
      ["Permanent keyless LP lock", "LP tokens are held by a keyless PDA, leaving the creator zero LP rug path."],
      ["Open Apache-2.0 infrastructure", "Read, reuse, and build on the protocol under a permissive open-source license."],
    ],
    action: "See how it works",
    destination: "how-it-works" as LandingDestination,
  },
];

export function LandingPage({ onNavigate, swapEnabled }: Props) {
  return (
    <div className="landing ux-landing" id="panel-overview" role="tabpanel" aria-labelledby="tab-overview">
      <section className="lp-hero ux-hero" aria-labelledby="lp-title">
        <div className="lp-grid-bg" aria-hidden="true" />
        <div className="lp-container ux-hero-inner">
          <div className="lp-eyebrow"><span className="lp-dot" /> Fair launches, built natively on Solana</div>
          <h1 id="lp-title">Fair launches for builders.<br /><span className="lp-gradient">One price for everyone.</span></h1>
          <p className="lp-lead">
            Raise USDC through sealed-bid auctions on Solana, then seed permanently locked Raydium liquidity while team tokens stay locked for at least a year.
          </p>
          <div className="lp-actions lp-actions-center">
            <button type="button" className="lp-btn lp-btn-primary" onClick={() => onNavigate("create")}>
              Launch on Devnet <span aria-hidden="true">→</span>
            </button>
            <button type="button" className="lp-btn lp-btn-secondary" onClick={() => onNavigate("security")}>
              Explore Security &amp; Audits
            </button>
            <button type="button" className="lp-btn lp-btn-secondary" onClick={() => onNavigate("how-it-works")}>
              How It Works
            </button>
          </div>
          <div className="lp-hero-meta ux-center-meta">
            <span>Non-custodial escrow</span>
            <span>Native Rust on Solana</span>
            <span>Apache-2.0 open source</span>
          </div>
        </div>
        <div className="lp-container">
          <dl className="ux-facts">
            <div><dt>Public auction on Day 1</dt><dd>&gt;=20%</dd></div>
            <div><dt>Creator tokens unlocked at launch</dt><dd>0%</dd></div>
            <div><dt>Minimum team lock</dt><dd>365 days</dd></div>
            <div><dt>Transaction to seed liquidity</dt><dd>1 slot</dd></div>
          </dl>
        </div>
      </section>

      <section className="ux-section lp-container" aria-labelledby="ux-benefits-title">
        <div className="ux-heading">
          <div className="lp-kicker">BUILT FOR EVERY SIDE OF THE MARKET</div>
          <h2 id="ux-benefits-title">A fairer way to bring a token to market.</h2>
        </div>
        <div className="ux-benefits">
          {benefits.map((b) => (
            <article className="ux-card ux-benefit" key={b.audience}>
              <div className={"lp-guide-icon " + b.tone}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[b.icon]} /></svg>
              </div>
              <div className="ux-audience">{b.audience}</div>
              <h3>{b.title}</h3>
              <ul>
                {b.items.map(([title, body]) => (
                  <li key={title}><strong>{title}</strong><span>{body}</span></li>
                ))}
              </ul>
              <button type="button" className="lp-text-btn" onClick={() => onNavigate(b.destination)}>
                {b.action} <span aria-hidden="true">→</span>
              </button>
            </article>
          ))}
        </div>
      </section>

      <section className="ux-section lp-container" aria-label="Learn more and verify">
        <div className="ux-two">
          <article className="ux-card ux-teaser">
            <div className="lp-kicker">HOW IT WORKS</div>
            <h2>From token creation to locked liquidity.</h2>
            <p>See the four stages of a fair launch, with a worked example of the token split and uniform pricing.</p>
            <button type="button" className="lp-text-btn" onClick={() => onNavigate("how-it-works")}>View the visual walkthrough <span aria-hidden="true">→</span></button>
          </article>
          <article className="ux-card ux-teaser">
            <div className="lp-kicker">SECURITY &amp; AUDITS</div>
            <h2>Don't take our word for it.</h2>
            <p>Inspect the deployed Devnet program, live treasury locks, and rejected attack attempts. No wallet required.</p>
            <button type="button" className="lp-text-btn" onClick={() => onNavigate("security")}>Verify on-chain proofs <span aria-hidden="true">→</span></button>
          </article>
        </div>
      </section>

      <section className="ux-section lp-container ux-final" aria-labelledby="ux-final-title">
        <div className="ux-final-inner">
          <h2 id="ux-final-title">Try a fair launch on Solana Devnet.</h2>
          <p>Create a token or join an auction using test funds.</p>
          <div className="lp-actions lp-actions-center">
            <button type="button" className="lp-btn lp-btn-primary" onClick={() => onNavigate("create")}>Launch on Devnet</button>
            <button type="button" className="lp-btn lp-btn-secondary" onClick={() => onNavigate("launches")}>Browse live auctions</button>
            {swapEnabled && <button type="button" className="lp-btn lp-btn-secondary" onClick={() => onNavigate("swap")}>Open Swap</button>}
          </div>
        </div>
      </section>

      <footer className="lp-footer">
        <div className="lp-container lp-footer-row">
          <strong>CiphDocks</strong>
          <nav className="ux-footer-links" aria-label="Footer">
            <button type="button" onClick={() => onNavigate("how-it-works")}>How It Works</button>
            <button type="button" onClick={() => onNavigate("security")}>Security &amp; Audits</button>
            <button type="button" onClick={() => onNavigate("agents")}>AI Agents</button>
          </nav>
          <span>Apache-2.0 · Experimental &amp; unaudited · Devnet only</span>
        </div>
      </footer>
    </div>
  );
}
