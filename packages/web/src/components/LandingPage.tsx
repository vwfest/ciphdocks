import { useEffect, useState, type ReactNode } from "react";
import {
  LANDING_MINT,
  LANDING_PROGRAM_ID,
  PROOF_ACCOUNTS,
  fetchLandingProof,
  solscanAccount,
  type LandingProof,
} from "../solana/landing-proof";
import "./landing.css";

export type LandingDestination = "launches" | "create" | "commitments" | "agents" | "swap";

interface Props {
  onNavigate: (destination: LandingDestination) => void;
  swapEnabled: boolean;
  adversarialProof?: ReactNode;
}

type IconName = "seal" | "lock" | "code" | "check" | "arrow" | "layers" | "users" | "wallet";

function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, string> = {
    seal: "M12 3 4.5 6v5.5c0 4.6 3.1 7.8 7.5 9.5 4.4-1.7 7.5-4.9 7.5-9.5V6L12 3Zm-3 9 2 2 4-4",
    lock: "M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5V10Zm7 4v3",
    code: "m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16",
    check: "m5 12 4 4L19 6",
    arrow: "M5 12h14m-6-6 6 6-6 6",
    layers: "m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5",
    users: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm7-7.87a4 4 0 0 1 0 7.75",
    wallet: "M4 6h15v3M4 6a2 2 0 0 0 0 4h16v10H4a2 2 0 0 1-2-2V6Zm12 8h4",
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

function short(address: string) {
  return address.slice(0, 6) + "…" + address.slice(-6);
}

function scrollToSection(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
}

const steps: {
  title: string;
  body: string;
  code: string;
  action: string;
  destination: LandingDestination;
}[] = [
  {
    title: "Fair Launch Setup",
    body: "Create a classic SPL token and offer at least 20% of its supply in the Day-1 auction. Revoke mint and freeze authority so the supply stays fixed and token accounts cannot be frozen.",
    code: ">=20% Day-1 supply · mintAuthority: null",
    action: "Create a launch",
    destination: "create",
  },
  {
    title: "365-Day Locked AI Treasury",
    body: "Place team and treasury tokens in a keyless on-chain vault (PDA), called TreasuryVault, with 0% unlocked at launch. Choose the 365-day cliff and set how much an AI agent can spend in each epoch after the lock ends.",
    code: "0% TGE unlock · TreasuryVault PDA",
    action: "Set up a treasury",
    destination: "create",
  },
  {
    title: "Sealed-Bid Commit & Reveal",
    body: "Bidders escrow Devnet USDC and submit a cryptographic commitment to their bid. Once the commit window closes, they reveal their bids, and the Rust program settles the auction at one uniform clearing price.",
    code: "Commit → Reveal → Uniform clearing",
    action: "Browse live auctions",
    destination: "launches",
  },
  {
    title: "Claim & Verify On-Chain",
    body: "Winning bidders claim their tokens and any unused USDC refund. Creators claim the auction proceeds. Anyone can inspect the resulting on-chain accounts directly on Solana, without relying on a backend database.",
    code: "Pull claims · Public Solana PDAs",
    action: "Open claims workspace",
    destination: "launches",
  },
];

type Audience = "all" | "builders" | "bidders";

const guide: {
  tab: string;
  title: string;
  body: string;
  detail: string;
  icon: IconName;
  destination: LandingDestination;
  audience: Audience[];
}[] = [
  {
    tab: "Launches",
    title: "Live Devnet Launches",
    body: "Browse auctions, commit and reveal sealed bids, and claim tokens or USDC refunds.",
    detail: "For bidders and creators",
    icon: "layers",
    destination: "launches",
    audience: ["builders", "bidders"],
  },
  {
    tab: "Launches",
    title: "Create Launch (Devnet)",
    body: "Create or choose an SPL token, set the auction supply, and lock a spend-capped AI-agent treasury.",
    detail: "For token creators",
    icon: "lock",
    destination: "create",
    audience: ["builders"],
  },
  {
    tab: "Launches",
    title: "Sealed-Bid Commitment Builder",
    body: "Generate a bid commitment locally in your browser and see how the public commitment is formed.",
    detail: "For bidders and developers",
    icon: "code",
    destination: "commitments",
    audience: ["builders", "bidders"],
  },
  {
    tab: "Agents",
    title: "AI Agents & Spend Caps",
    body: "Estimate reverse-auction quotes for hiring agents, test Scout spending limits, and run wallet-authenticated x402 agent workflows.",
    detail: "Includes interactive previews",
    icon: "users",
    destination: "agents",
    audience: ["builders"],
  },
];

const lockedRules = [
  { title: ">=20% Day-1 circulating supply", body: "Offer at least one fifth of the token supply to everyone through the fair auction." },
  { title: "0% TGE team unlock · hard 365-day cliff", body: "Team and treasury tokens stay in a keyless on-chain vault (PDA). Nothing in that vault unlocks at the token generation event (TGE)." },
  { title: "Revoked mint & freeze authority", body: "No one can create additional tokens or freeze holders' token accounts." },
  { title: "Native Rust SBF on Solana", body: "Solana runs the auction, settlement, and treasury rules directly, with zero off-chain crutches." },
  { title: "Ready for Solana's native Q1 2027 upgrade", body: "No custom post-quantum crypto; CiphDocks is designed to use Solana's native post-quantum signatures." },
];

const launcherOptions = [
  { title: "Day-1 auction supply: 20% to 100%", body: "Choose how much of your token to sell in the opening auction." },
  { title: "Lock duration: 365+ days", body: "Use the one-year minimum or lock treasury tokens for longer." },
  { title: "Custom auction windows", body: "Set separate deadlines for submitting sealed bids and revealing them." },
  { title: "Optional AI agent treasury", body: "Assign an agent wallet and set a spending cap for each period, such as 24 hours. Every agent transaction counts toward that cap." },
  { title: "Or a pure fair launch", body: "Run an auction without assigning an AI agent. To keep any retained team tokens locked, create a treasury vault for them." },
];

const glossary = [
  { term: "Keyless On-Chain Vault (PDA)", definition: "A program-derived address is a Solana account controlled by program rules rather than a person's private key. It releases tokens only when those rules allow it." },
  { term: "Sealed-Bid Commit-Reveal Auction", definition: "Bidders first submit a hidden, hashed version of their bid. After bidding closes, they reveal their bids, and all winners pay the same clearing price." },
  { term: "Day-1 Fair-Launch Floor & 365-Day Cliff", definition: "At least 20% of supply is offered in the first auction. Tokens placed in the treasury vault cannot move until at least 365 days have passed." },
  { term: "Spend-Capped AI Agent Treasury", definition: "An optional vault that lets an AI agent spend a limited amount in each time period after the cliff. The Solana program rejects spending above that limit." },
];

const faqs = [
  { q: "Can a founder or AI agent pull locked tokens early?", a: "The program rejects withdrawals by both the treasury owner and the AI agent before the vault's cliff. After the cliff, the agent can spend only within its cap, while the owner can withdraw remaining tokens. These rules apply to tokens actually locked in a TreasuryVault; check the vault for each launch." },
  { q: "Do I need to connect a wallet just to verify on-chain proofs?", a: "No. The live proof section reads public Solana Devnet accounts automatically, and you can open the same accounts on Solscan without connecting a wallet. You only need a wallet to sign a transaction, such as creating a launch, bidding, or claiming." },
  { q: "Is CiphDocks on Solana Mainnet right now?", a: "No. CiphDocks is Devnet / Testnet only, experimental, and unaudited. Use test funds only." },
  { q: "How does CiphDocks approach post-quantum security?", a: "CiphDocks uses no custom post-quantum crypto. It relies on Solana's native signature verification and is designed for Solana's native post-quantum upgrade, targeted for Q1 2027. Existing authorities would still need to migrate to post-quantum keys." },
];

export function LandingPage({ onNavigate, swapEnabled, adversarialProof }: Props) {
  const [proof, setProof] = useState<LandingProof | null>(null);
  const [status, setStatus] = useState<"loading" | "loaded" | "unavailable">("loading");
  const [attempt, setAttempt] = useState(0);
  const [audience, setAudience] = useState<Audience>("all");

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(() => controller.abort(), 10000);
    setStatus("loading");
    setProof(null);
    fetchLandingProof(controller.signal)
      .then((result) => {
        if (!active) return;
        setProof(result);
        setStatus("loaded");
      })
      .catch(() => {
        if (!active) return;
        setProof(null);
        setStatus("unavailable");
      })
      .finally(() => window.clearTimeout(timer));
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [attempt]);

  const verifiedCount = proof?.accounts.filter((a) => a.status === "verified").length ?? 0;
  const auctionVerified = proof?.accounts[2]?.status === "verified";

  const auctionCard = auctionVerified && proof?.mint?.auctionPercent
    ? proof.mint.auctionPercent + " Day-1 Fair Auction"
    : "30% Day-1 Fair Auction";
  const auctionDetail = proof?.mint
    ? "mintAuthority: " + (proof.mint.mintRevoked ? "null" : "active")
    : "Auction #3 · mintAuthority: null";

  return (
    <div className="landing" id="panel-overview" role="tabpanel" aria-labelledby="tab-overview">
      <section className="lp-hero" aria-labelledby="lp-title">
        <div className="lp-grid-bg" aria-hidden="true" />
        <div className="lp-container lp-hero-inner">
          <div className="lp-hero-copy">
            <div className="lp-eyebrow"><span className="lp-dot" /> Open infrastructure for Solana builders</div>
            <h1 id="lp-title">
              Sealed-Bid Fair Launches <span className="lp-amp">&amp;</span><br className="lp-desktop-break" /> <span className="lp-nowrap">Spend-Capped</span> AI Treasuries{" "}
              <span className="lp-gradient">— Built Natively on Solana.</span>
            </h1>
            <p className="lp-lead">
              CiphDocks lets builders launch tokens through auctions where bids stay hidden until reveal, and give AI agents treasury access with strict time locks and spending limits. Every auction and treasury runs in a native Solana program.
            </p>
            <div className="lp-actions">
              <button type="button" className="lp-btn lp-btn-primary" onClick={() => onNavigate("launches")}>
                Open Devnet App <Icon name="arrow" size={18} />
              </button>
              <a className="lp-btn lp-btn-secondary" href={solscanAccount(LANDING_PROGRAM_ID)} target="_blank" rel="noreferrer">
                Verify On-Chain (Solscan) <span aria-hidden="true">↗</span>
              </a>
            </div>
            <div className="lp-hero-meta">
              <span><Icon name="check" size={15} /> Non-custodial escrow</span>
              <span><Icon name="check" size={15} /> Native Rust SBF</span>
              <span><Icon name="check" size={15} /> Apache-2.0 open source</span>
            </div>
          </div>

          <div className="lp-showcase" aria-label="Solana Devnet proof showcase">
            <div className="lp-orbit lp-orbit-one" aria-hidden="true" />
            <div className="lp-orbit lp-orbit-two" aria-hidden="true" />
            <div className="lp-showcase-top">
              <span className="lp-mono">SOLANA DEVNET</span>
              <span className="lp-showcase-status">
                <span className={"lp-dot " + (status === "loaded" && verifiedCount === 4 ? "" : "lp-dot-muted")} />
                {status === "loading" ? "Reading accounts…" : status === "loaded" ? verifiedCount + "/4 accounts verified" : "RPC unavailable"}
              </span>
            </div>

            <a className="lp-float lp-float-1" href={solscanAccount(PROOF_ACCOUNTS[2].address)} target="_blank" rel="noreferrer">
              <span className="lp-float-icon lp-emerald"><Icon name="seal" size={22} /></span>
              <span className="lp-float-copy">
                <strong>{auctionCard}</strong>
                <span className="lp-mono">{auctionDetail}</span>
              </span>
              <span className="lp-float-arrow" aria-hidden="true">↗</span>
            </a>

            <a className="lp-float lp-float-2" href={solscanAccount(PROOF_ACCOUNTS[3].address)} target="_blank" rel="noreferrer">
              <span className="lp-float-icon lp-violet"><Icon name="lock" size={22} /></span>
              <span className="lp-float-copy">
                <strong>500,000 Tokens Locked</strong>
                <span>365-day lock in a keyless on-chain vault (PDA)</span>
              </span>
              <span className="lp-float-arrow" aria-hidden="true">↗</span>
            </a>

            <a className="lp-float lp-float-3" href={solscanAccount(LANDING_PROGRAM_ID)} target="_blank" rel="noreferrer">
              <span className="lp-float-icon lp-cyan"><Icon name="code" size={22} /></span>
              <span className="lp-float-copy">
                <strong>Native Rust SBF</strong>
                <span className="lp-mono">Zero Off-Chain Crutches</span>
              </span>
              <span className="lp-float-arrow" aria-hidden="true">↗</span>
            </a>

            <button type="button" className="lp-float lp-float-4" onClick={() => scrollToSection("lp-proof")}>
              <span className="lp-float-icon lp-emerald"><Icon name="wallet" size={22} /></span>
              <span className="lp-float-copy">
                <strong>Live Devnet USDC Cycle</strong>
                <span className="lp-mono">
                  {auctionVerified ? "Auction #3 · " + proof!.accounts[2].detail : "Auction #3 · Commit, reveal & claim"}
                </span>
              </span>
              <span className="lp-float-arrow" aria-hidden="true">↓</span>
            </button>

            <div className="lp-showcase-bottom lp-mono">
              <span>PROGRAM</span>
              <span>{short(LANDING_PROGRAM_ID)}</span>
            </div>
          </div>
        </div>
        <div className="lp-container">
          <div className="lp-section-links">
            <span>New here? Start with the walkthrough.</span>
            <div>
              <button type="button" onClick={() => scrollToSection("lp-how")}>How it works <span aria-hidden="true">↓</span></button>
              <button type="button" onClick={() => scrollToSection("lp-guide")}>Find your way around <span aria-hidden="true">↓</span></button>
              <button type="button" onClick={() => scrollToSection("lp-proof")}>On-chain proof <span aria-hidden="true">↓</span></button>
              {adversarialProof && <button type="button" onClick={() => scrollToSection("lp-agent-proof")}>AI-agent proof <span aria-hidden="true">↓</span></button>}
            </div>
          </div>
        </div>
      </section>

      <section className="lp-section lp-container" id="lp-how" aria-labelledby="lp-how-title">
        <div className="lp-heading">
          <div className="lp-kicker">01 / THE PROTOCOL</div>
          <h2 id="lp-how-title">How CiphDocks Works</h2>
          <p>From creating a token to claiming the result, here is the complete launch flow.</p>
        </div>
        <ol className="lp-steps">
          {steps.map((step, i) => (
            <li className="lp-step" key={step.title}>
              <div className="lp-step-number">{String(i + 1).padStart(2, "0")}</div>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
              <code>{step.code}</code>
              <button type="button" className="lp-text-btn" onClick={() => onNavigate(step.destination)}>
                {step.action} <Icon name="arrow" size={16} />
              </button>
            </li>
          ))}
        </ol>
      </section>

      <section className="lp-section lp-container" id="lp-launchers" aria-labelledby="lp-launchers-title">
        <div className="lp-heading">
          <div className="lp-kicker">02 / LAUNCH RULES &amp; OPTIONS</div>
          <h2 id="lp-launchers-title">Built for Launchers: Hard Anti-Rug Floor, Flexible Options on Top</h2>
          <p>Every fair launch starts with the same protections. Launchers choose how to run the auction and manage their treasury above that floor.</p>
        </div>
        <div className="lp-compare">
          <div className="lp-compare-col lp-compare-locked">
            <div className="lp-compare-head">
              <span className="lp-guide-icon lp-emerald"><Icon name="lock" size={22} /></span>
              <h3>Locked On-Chain (Cannot Be Bypassed)</h3>
            </div>
            <ul>
              {lockedRules.map((item) => (
                <li key={item.title}>
                  <Icon name="check" size={18} />
                  <div><strong>{item.title}</strong><p>{item.body}</p></div>
                </li>
              ))}
            </ul>
          </div>
          <div className="lp-compare-col lp-compare-options">
            <div className="lp-compare-head">
              <span className="lp-guide-icon lp-violet"><Icon name="layers" size={22} /></span>
              <h3>Configurable by Launchers</h3>
            </div>
            <ul>
              {launcherOptions.map((item) => (
                <li key={item.title}>
                  <Icon name="arrow" size={18} />
                  <div><strong>{item.title}</strong><p>{item.body}</p></div>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <p className="lp-info-note">
          These locked rules describe the full fair-launch standard enforced by the deployed Devnet program. See the{" "}
          <button type="button" className="lp-inline-btn" onClick={() => scrollToSection("lp-proof")}>on-chain proof section</button> for the Devnet disclosure. This is Devnet only, and the Devnet program is still upgradeable.
        </p>

        <div className="lp-audience-grid">
          <article className="lp-audience">
            <div className="lp-kicker">FOR BUILDERS &amp; LAUNCHERS</div>
            <h3>Launch fairly, then choose your settings</h3>
            <p>Meet the anti-rug floor, and customize everything above it to fit your project.</p>
            <ol>
              <li><strong>Prepare your token.</strong> Create a classic SPL token, revoke its mint and freeze authority, and choose an auction share between 20% and 100%.</li>
              <li><strong>Set your auction schedule.</strong> In Launches, open Create Launch (Devnet) and choose when bidding closes and when the reveal window ends.</li>
              <li><strong>Add an AI agent only if you need one.</strong> Enter the tokens to lock, choose 365 days or longer, add the agent's wallet, and set its 24-hour spending cap. Leave the agent wallet empty for a launch without an agent.</li>
              <li><strong>Review and sign.</strong> Check the allocation preview, then approve the transaction with your Devnet wallet.</li>
            </ol>
            <button type="button" className="lp-btn lp-btn-primary" onClick={() => onNavigate("create")}>
              Create a Devnet Launch <Icon name="arrow" size={18} />
            </button>
          </article>

          <article className="lp-audience">
            <div className="lp-kicker lp-kicker-violet">FOR BUYERS, COMMUNITY &amp; VERIFIERS</div>
            <h3>Check every launch yourself, without a wallet</h3>
            <p>Sealed bids hide your price from snipers and bots while bidding is open, so they cannot see your bid and jump ahead of it. Reveals begin only after bidding closes, and every winner pays the same clearing price.</p>
            <ol>
              <li><strong>Open the auction on Solscan Devnet.</strong> Compare the tokens offered in the auction with the token's total supply to confirm at least 20% was offered.</li>
              <li><strong>Check the keyless vault.</strong> Confirm the TreasuryVault account is owned by the CiphDocks program and matches the auction and token. Compare its creation time and unlock time to verify a cliff of at least 365 days.</li>
              <li><strong>Check the token mint.</strong> Confirm both <code>mintAuthority</code> and <code>freezeAuthority</code> are empty or disabled.</li>
            </ol>
            <div className="lp-verify-links">
              <a href={solscanAccount(PROOF_ACCOUNTS[2].address)} target="_blank" rel="noreferrer">Auction #3 on Solscan ↗</a>
              <a href={solscanAccount(PROOF_ACCOUNTS[3].address)} target="_blank" rel="noreferrer">Treasury vault on Solscan ↗</a>
              <a href={solscanAccount(LANDING_MINT)} target="_blank" rel="noreferrer">Token mint on Solscan ↗</a>
            </div>
          </article>
        </div>
      </section>

      <section className="lp-section lp-container" id="lp-guide" aria-labelledby="lp-guide-title">
        <div className="lp-heading-row">
          <div className="lp-heading">
            <div className="lp-kicker">03 / APP GUIDE</div>
            <h2 id="lp-guide-title">How to Get Around the App</h2>
            <p>Browse without a wallet. When you're ready to transact, connect Phantom or Solflare on Solana Devnet.</p>
          </div>
          <div className="lp-filter" role="group" aria-label="Filter app guide">
            {([
              ["all", "Everything"],
              ["builders", "I'm a builder"],
              ["bidders", "I'm a bidder"],
            ] as const).map(([id, label]) => (
              <button type="button" key={id} aria-pressed={audience === id} className={audience === id ? "active" : ""} onClick={() => setAudience(id)}>
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className={"lp-guide-grid " + (audience === "bidders" ? "lp-guide-two" : "")}>
          {guide.filter((g) => audience === "all" || g.audience.includes(audience)).map((item) => (
            <button type="button" className="lp-guide-card" key={item.title} onClick={() => onNavigate(item.destination)}>
              <span className="lp-guide-top">
                <span className="lp-guide-icon"><Icon name={item.icon} size={22} /></span>
                <span className="lp-tab-label">{item.tab} tab</span>
              </span>
              <strong className="lp-guide-title">{item.title}</strong>
              <span className="lp-guide-body">{item.body}</span>
              <span className="lp-guide-bottom">
                <span>{item.detail}</span>
                <span className="lp-guide-open">Open <Icon name="arrow" size={16} /></span>
              </span>
            </button>
          ))}
          {swapEnabled && audience === "all" && (
            <button type="button" className="lp-guide-card" onClick={() => onNavigate("swap")}>
              <span className="lp-guide-top">
                <span className="lp-guide-icon"><Icon name="layers" size={22} /></span>
                <span className="lp-tab-label">Swap tab</span>
              </span>
              <strong className="lp-guide-title">In-App DEX Swap</strong>
              <span className="lp-guide-body">Review token quotes and wallet balances in the optionally enabled swap workspace.</span>
              <span className="lp-guide-bottom"><span>Optional feature</span><span className="lp-guide-open">Open <Icon name="arrow" size={16} /></span></span>
            </button>
          )}
        </div>

        <div className="lp-start">
          <div><span>1</span><p><strong>Get test funds</strong><a href="https://faucet.solana.com/" target="_blank" rel="noreferrer">Solana Devnet SOL ↗</a><a href="https://faucet.circle.com/" target="_blank" rel="noreferrer">Circle Devnet USDC ↗</a></p></div>
          <div><span>2</span><p><strong>Connect your wallet</strong><small>Use the wallet button in the top bar, or connect inside Launches.</small></p></div>
          <div><span>3</span><p><strong>Save your bid receipt</strong><small>Export a backup of your bid receipt. You'll need its secret to reveal your bid.</small></p></div>
        </div>
      </section>

      <section className="lp-section lp-container" id="lp-proof" aria-labelledby="lp-proof-title">
        <div className="lp-heading">
          <div className="lp-kicker">04 / ON-CHAIN GUARANTEES</div>
          <h2 id="lp-proof-title">Rules you can read.<br /><span>Accounts anyone can verify.</span></h2>
          <p>Auctions, escrow, and treasury limits execute on Solana. This page reads the accounts directly from Solana Devnet.</p>
        </div>

        <div className="lp-guarantees">
          <article>
            <span className="lp-guarantee-icon lp-emerald"><Icon name="seal" size={24} /></span>
            <h3>Fair launches, sealed bids</h3>
            <p>Treasury-backed launches offer at least 20% of supply on Day 1 and require revoked mint authority. Hidden commitments keep bid details private until the reveal window, and all winners pay the same clearing price.</p>
            <div className="lp-guarantee-foot lp-mono">&gt;=20% DAY-1 AUCTION SUPPLY</div>
          </article>
          <article>
            <span className="lp-guarantee-icon lp-violet"><Icon name="lock" size={24} /></span>
            <h3>Time-locked, spend-capped treasuries</h3>
            <p>The reference TreasuryVault unlocks 0% at launch and holds its tokens for 365 days. After the cliff, AI-agent spending remains limited by a fixed cap in each epoch.</p>
            <div className="lp-guarantee-foot lp-mono">0% TGE · 365-DAY REFERENCE CLIFF</div>
          </article>
          <article>
            <span className="lp-guarantee-icon lp-cyan"><Icon name="code" size={24} /></span>
            <h3>Native Solana execution</h3>
            <p>A Rust SBF program verifies commitments, clears auctions, and moves SPL tokens through PDA-controlled vaults. Settlement and treasury enforcement happen entirely on-chain, with no off-chain service deciding the outcome.</p>
            <div className="lp-guarantee-foot lp-mono">NATIVE RUST SBF · PUBLIC PDAS</div>
          </article>
        </div>

        <div className="lp-proof-panel">
          <div className="lp-proof-head">
            <div>
              <h3><span className={"lp-dot " + (status === "loaded" ? "" : "lp-dot-muted")} /> Live Solana Devnet Proof</h3>
              <p aria-live="polite">
                {status === "loading" && "Reading four accounts from Solana Devnet RPC…"}
                {status === "loaded" && proof && <>Read directly from Solana Devnet RPC at confirmed slot <span className="lp-mono">{proof.slot.toLocaleString("en-US")}</span>.</>}
                {status === "unavailable" && "Solana Devnet RPC is unavailable or rate-limited. Live status cannot be confirmed right now; open any account on Solscan or try again."}
              </p>
            </div>
            <button type="button" className="lp-btn lp-btn-secondary lp-btn-small" disabled={status === "loading"} onClick={() => setAttempt((n) => n + 1)}>
              {status === "unavailable" ? "Retry" : "Refresh"}
            </button>
          </div>

          <div className="lp-proof-grid">
            {PROOF_ACCOUNTS.map((account, i) => {
              const live = proof?.accounts[i];
              const badge = live
                ? live.status === "verified" ? "Verified on Devnet RPC" : live.status === "missing" ? "Account not found" : "Verification failed"
                : status === "loading" ? "Checking Devnet RPC…" : "Live check unavailable";
              return (
                <article className="lp-proof-card" key={account.id}>
                  <div className="lp-proof-label">{String(i + 1).padStart(2, "0")}</div>
                  <h4>{account.label}</h4>
                  <span className={"lp-status " + (live?.status === "verified" ? "lp-status-ok" : live ? "lp-status-bad" : "")}>
                    {live?.status === "verified" && <Icon name="check" size={13} />}
                    {badge}
                  </span>
                  <a className="lp-address lp-mono" href={solscanAccount(account.address)} target="_blank" rel="noreferrer" title={account.address}>
                    {short(account.address)}
                  </a>
                  <p className="lp-proof-detail">{live ? live.detail : account.description}</p>
                  <dl>
                    <div><dt>Size</dt><dd>{live?.bytes != null ? live.bytes.toLocaleString("en-US") + " bytes" : "—"}</dd></div>
                    <div><dt>Owner</dt><dd>{live ? (live.ownerMatches ? "Owner match" : live.status === "missing" ? "Not found" : "Owner mismatch") : "—"}</dd></div>
                  </dl>
                  <a className="lp-solscan" href={solscanAccount(account.address)} target="_blank" rel="noreferrer" aria-label={"View " + account.label + " on Solscan Devnet"}>
                    View on Solscan <span aria-hidden="true">↗</span>
                  </a>
                </article>
              );
            })}
          </div>

          <div className="lp-mint">
            <div>
              <strong>Auction #3 token mint</strong>
              <a className="lp-mono" href={solscanAccount(LANDING_MINT)} target="_blank" rel="noreferrer">{short(LANDING_MINT)} ↗</a>
            </div>
            {proof?.mint ? (
              <div className="lp-mint-values lp-mono">
                <span>Supply: {proof.mint.supply}</span>
                <span>mintAuthority: {proof.mint.mintRevoked ? "null" : "active"}</span>
                <span>freezeAuthority: {proof.mint.freezeRevoked ? "null" : "active"}</span>
              </div>
            ) : (
              <span className="lp-muted">{status === "loading" ? "Reading mint…" : "Mint details unavailable"}</span>
            )}
          </div>
        </div>

        <p className="lp-caveat">
          These checks confirm that each account exists, has the expected owner, and contains readable data; they are not a security audit. The deployed Devnet program enforces at least 20% Day-1 supply and revoked <code>mintAuthority</code> and <code>freezeAuthority</code> in both <code>CreateAuction</code> and <code>CreateTreasuryVault</code>, uses fixed-point uniform clearing (Auction #3 cleared all 300,000 tokens offered), and applies a hard 365-day on-chain cliff on TreasuryVault PDAs. Devnet / Testnet only, experimental &amp; unaudited; the Devnet program is upgradeable during hackathon development.
        </p>

        <div className="lp-pq">
          <span className="lp-guarantee-icon lp-violet"><Icon name="seal" size={24} /></span>
          <div>
            <h3>Zero Custom Post-Quantum Crypto</h3>
            <p>CiphDocks relies on Solana's native signature verification and standard 32-byte authorities. It is designed to adopt Solana's native post-quantum upgrade, targeted for Q1 2027, without adding custom verification code or bloating compute units.</p>
          </div>
        </div>
      </section>

      {adversarialProof}

      <section className="lp-section lp-container" id="lp-glossary" aria-labelledby="lp-glossary-title">
        <div className="lp-heading">
          <div className="lp-kicker">05 / GLOSSARY</div>
          <h2 id="lp-glossary-title">Key Terms in 10 Seconds</h2>
        </div>
        <dl className="lp-glossary">
          {glossary.map((item) => (
            <div key={item.term}>
              <dt>{item.term}</dt>
              <dd>{item.definition}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="lp-section lp-container" id="lp-faq" aria-labelledby="lp-faq-title">
        <div className="lp-faq-layout">
          <div className="lp-heading">
            <div className="lp-kicker">06 / FAQ</div>
            <h2 id="lp-faq-title">Frequently Asked Questions</h2>
            <p>Quick answers for launchers, bidders, and anyone reviewing the project.</p>
          </div>
          <div className="lp-faq">
            {faqs.map((item) => (
              <details key={item.q}>
                <summary>{item.q}<span aria-hidden="true">+</span></summary>
                <p>{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className="lp-closing lp-container" aria-labelledby="lp-closing-title">
        <div className="lp-closing-inner">
          <div className="lp-kicker">SOLANA INTERNET CAPITAL MARKETS</div>
          <h2 id="lp-closing-title">Open markets start with<br />open infrastructure.</h2>
          <p>
            Solana's Internet Capital Markets vision puts capital formation on a single, fast, public network. CiphDocks gives independent builders reusable tools to launch fairly and manage treasuries transparently. Read the code, run it yourself, and build on it under the Apache-2.0 license.
          </p>
          <div className="lp-actions lp-actions-center">
            <button type="button" className="lp-btn lp-btn-primary" onClick={() => onNavigate("launches")}>
              Open Devnet App <Icon name="arrow" size={18} />
            </button>
            <button type="button" className="lp-btn lp-btn-secondary" onClick={() => onNavigate("create")}>
              Create a Devnet Launch
            </button>
          </div>
        </div>
      </section>

      <footer className="lp-footer">
        <div className="lp-container">
          <div className="lp-footer-row">
            <strong>CiphDocks</strong>
            <span>Open infrastructure for builders · Apache-2.0</span>
            <span>Experimental &amp; unaudited · Devnet only</span>
          </div>
          <p className="lp-final">Designed around Toly's principles for fair, native Solana markets.</p>
        </div>
      </footer>
    </div>
  );
}
