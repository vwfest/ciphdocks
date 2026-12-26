import { useEffect, useState } from "react";
import { PresetRow } from "./Presets";

type Net = "eip155:84532" | "stellar:testnet" | "solana:devnet";

const NET_LABEL: Record<Net, string> = {
  "eip155:84532": "Base Sepolia",
  "stellar:testnet": "Stellar Testnet",
  "solana:devnet": "Solana Devnet",
};

async function api(path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(path, body === undefined
    ? { method: "GET" }
    : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

function usdc(micro: string | number | null | undefined): string {
  if (micro == null) return "–";
  const v = BigInt(micro);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return "$" + whole.toString() + (frac ? "." + frac : "");
}

function short(s: string | null | undefined, n = 10): string {
  if (!s) return "–";
  return s.length > n * 2 ? s.slice(0, n) + "…" + s.slice(-6) : s;
}

function Gauge({ label, used, cap }: { label: string; used: bigint; cap: bigint }) {
  const pct = cap > 0n ? Number((used * 1000n) / cap) / 10 : 0;
  return (
    <div className="gauge">
      <div className="row between small">
        <span>{label}</span>
        <span className="mono">{usdc(used.toString())} / {usdc(cap.toString())}</span>
      </div>
      <div className="gauge-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, pct)}>
        <div className="gauge-fill" style={{ width: Math.min(100, pct) + "%" }} />
      </div>
    </div>
  );
}

function X402Panel() {
  const [health, setHealth] = useState<any>(null);
  const [net, setNet] = useState<Net>("eip155:84532");
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api("/api/x402/health").then((r) => setHealth(r.data)).catch(() => setErr("Facilitator health unavailable"));
  }, []);

  async function runDemo() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api("/api/x402/demo", { network: net });
      if (r.status !== 200) throw new Error(r.data?.error ?? "demo_failed");
      setDemo(r.data);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" id="phase2-x402">
      <div className="card-head">
        <h2>x402 Facilitator</h2>
        <span className="pill">Self-hostable · HTTP 402</span>
      </div>
      <p className="muted">
        Issues 402 challenges binding challenge ID, chain, USDC asset, recipient, max amount, nonce and expiry under SHA-256 + HMAC. Single-use nonces, exact amounts, no custody and no admin withdrawal.
      </p>
      <div className="stats-grid">
        {(health?.networks ?? []).map((n: any) => (
          <div key={n.network} className="launch-box">
            <span className="label">{NET_LABEL[n.network as Net] ?? n.network}</span>
            <strong>chain {n.chainId} · {n.status}</strong>
            <span className="mono small">{short(n.asset, 8)}</span>
            {n.programId && <span className="mono small">program {short(n.programId, 6)}</span>}
          </div>
        ))}
        {!health && <span className="muted small">Loading facilitator status…</span>}
      </div>
      <PresetRow
        label="Demo network"
        current={net}
        onPick={(v) => setNet(v as Net)}
        options={[
          { label: "Base Sepolia", value: "eip155:84532" },
          { label: "Stellar Testnet", value: "stellar:testnet" },
          { label: "Solana Devnet", value: "solana:devnet" },
        ]}
      />
      <button className="btn primary" onClick={runDemo} disabled={busy}>
        {busy ? "Running…" : "Test 402 Challenge & Verify"}
      </button>
      {err && <div className="receipt error">{err}</div>}
      {demo && (
        <div className="receipt">
          <div><strong>402 Payment Required</strong> · challenge {short(demo.challenge.challengeId)}</div>
          <div className="small">Bound: chain {demo.challenge.chainId} · {usdc(demo.challenge.maxAmountMicroUsdc)} USDC · to {short(demo.challenge.recipient, 8)} · expires {new Date(demo.challenge.expiresAt * 1000).toLocaleTimeString()}</div>
          <div className="small mono">binding {short(demo.challenge.bindingHash, 10)}</div>
          <div className="small">Verify: {demo.verify?.valid ? "valid ✓" : "rejected: " + demo.verify?.reason}</div>
          <div className="small">Settle: {demo.settle?.settled ? "settled ✓ " + short(demo.settle.txRef, 8) : "rejected: " + demo.settle?.reason}</div>
          <div className="small">Replay of same challenge: {demo.replayRejected?.rejected ? "rejected ✓ (" + demo.replayRejected.reason + ")" : "NOT rejected"}</div>
          <div className="small">Tampered recipient: {demo.tamperedChallengeRejected?.rejected ? "rejected ✓ (" + demo.tamperedChallengeRejected.reason + ")" : "NOT rejected"}</div>
        </div>
      )}
    </section>
  );
}

const PACK_PRESETS = [
  { label: "Audit Pack · $150 USDC", value: "audit:150000000" },
  { label: "LP Seed Pack · $250 USDC", value: "liquidity-mm:250000000", recommended: true },
  { label: "Full Launch Pack · $500 USDC", value: "full-launch:500000000" },
];

function LaunchPackPanel() {
  const [preset, setPreset] = useState("liquidity-mm:250000000");
  const [chainId, setChainId] = useState("84532");
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setErr(null);
    const [kind, budget] = preset.split(":");
    try {
      const r = await api("/api/launch-packs/demo", { chainId: Number(chainId), kind, maxBudgetMicroUsdc: budget });
      if (r.status !== 200) throw new Error(r.data?.error ?? "demo_failed");
      setDemo(r.data);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" id="phase2-launch-packs">
      <div className="card-head">
        <h2>Launch Pack Reverse Auctions</h2>
        <span className="pill">Sealed commit / reveal</span>
      </div>
      <p className="muted">
        Founders escrow a hard max budget. AI agent providers submit sealed commitments; after reveal the lowest valid bid wins, ties go to the earliest commit, and unused USDC is a withdraw-always pull refund. No admin override.
      </p>
      <PresetRow label="Launch Pack preset" current={preset} onPick={setPreset} options={PACK_PRESETS} />
      <PresetRow
        label="Chain"
        current={chainId}
        onPick={setChainId}
        options={[
          { label: "Base Sepolia", value: "84532" },
          { label: "Stellar Testnet", value: "2001" },
          { label: "Solana Devnet", value: "900" },
        ]}
      />
      <button className="btn primary" onClick={run} disabled={busy}>
        {busy ? "Running…" : "Run Sealed Commit / Reveal / Settle Demo"}
      </button>
      {err && <div className="receipt error">{err}</div>}
      {demo && (
        <div className="receipt">
          <div><strong>{demo.auction.packName}</strong> · max {usdc(demo.auction.maxBudgetMicroUsdc)} USDC · {demo.auction.network}</div>
          <ol className="step-list small">
            {demo.steps.filter((s: any) => s.step !== "posted" && s.step !== "settled").map((s: any, i: number) => (
              <li key={i}>
                {s.step === "commit" && <>Commit {s.agentId}: sealed {short(s.commitment, 6)}</>}
                {s.step === "late-commit" && <>Late commit: {s.rejected ? "rejected ✓ (" + s.reason + ")" : "NOT rejected"}</>}
                {s.step === "reveal" && <>Reveal {s.agentId} {usdc(s.bidMicroUsdc)}: {s.accepted ? "accepted" : "rejected ✓ (" + s.reason + ")"}</>}
              </li>
            ))}
          </ol>
          <div className="small"><strong>Winner:</strong> {demo.settlement.winnerAgentId ?? "none"} at {usdc(demo.settlement.winningBidMicroUsdc)} USDC (tie → earliest commit)</div>
          {demo.settlement.refunds.map((r: any, i: number) => (
            <div key={i} className="small">Refund to {r.party}: {usdc(r.amountMicroUsdc)} USDC · {r.reason} · withdraw-always</div>
          ))}
          <div className="small">Admin override attempt: {demo.adminOverrideRejected?.rejected ? "rejected ✓" : "NOT rejected"} · Double settle: {demo.doubleSettleRejected?.rejected ? "rejected ✓" : "NOT rejected"}</div>
        </div>
      )}
    </section>
  );
}

function ScoutPanel() {
  const [budget, setBudget] = useState("10000000");
  const [net, setNet] = useState<Net>("eip155:84532");
  const [scout, setScout] = useState<any>(null);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function create() {
    setBusy(true);
    setErr(null);
    setLog([]);
    try {
      const b = BigInt(budget);
      const daily = b / 2n;
      const r = await api("/api/scouts/create", {
        network: net,
        budgetMicroUsdc: budget,
        perCallCapMicroUsdc: "1000000",
        dailyCapMicroUsdc: daily.toString(),
      });
      if (r.status !== 200) throw new Error(r.data?.error ?? "create_failed");
      setScout(r.data);
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }

  async function run(cost: string, label: string) {
    if (!scout) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api("/api/scouts/run", { scoutId: scout.scoutId, costMicroUsdc: cost, tool: "liquidity-depth" });
      if (r.status === 200) {
        setScout(r.data.scout);
        setLog((l) => [label + ": paid " + usdc(r.data.paidMicroUsdc) + " via x402 ✓ " + short(r.data.txRef, 6), ...l]);
      } else {
        setLog((l) => [label + ": rejected ✓ (" + (r.data?.error ?? r.status) + ")", ...l]);
        const s = await api("/api/scouts");
        const found = s.data?.scouts?.find((x: any) => x.scoutId === scout.scoutId);
        if (found) setScout(found);
      }
    } catch (e: any) {
      setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" id="phase2-scouts">
      <div className="card-head">
        <h2>Personal Scout Agents</h2>
        <span className="pill">$5 – $20 USDC envelope</span>
      </div>
      <p className="muted">
        Spend-capped research agents that pay per query over x402. Per-call and daily caps can never exceed the envelope, and spends are reserved atomically so concurrent calls cannot bypass caps.
      </p>
      <PresetRow
        label="Scout budget"
        current={budget}
        onPick={(v) => { setBudget(v); setScout(null); setLog([]); }}
        options={[
          { label: "$5", value: "5000000" },
          { label: "$10", value: "10000000", recommended: true },
          { label: "$20", value: "20000000" },
        ]}
      />
      <PresetRow
        label="Scout network"
        current={net}
        onPick={(v) => { setNet(v as Net); setScout(null); setLog([]); }}
        options={[
          { label: "Base Sepolia", value: "eip155:84532" },
          { label: "Stellar Testnet", value: "stellar:testnet" },
          { label: "Solana Devnet", value: "solana:devnet" },
        ]}
      />
      <button className="btn primary" onClick={create} disabled={busy}>
        Create {usdc(budget)} Scout
      </button>
      {scout && (
        <>
          <div className="stats-grid">
            <div><span className="label">Scout</span><strong className="mono">{scout.scoutId}</strong></div>
            <div><span className="label">Envelope</span><strong>{usdc(scout.budgetMicroUsdc)} USDC</strong></div>
            <div><span className="label">Remaining</span><strong>{usdc(scout.remainingMicroUsdc)} USDC</strong></div>
          </div>
          <Gauge label="Total budget spent" used={BigInt(scout.spentMicroUsdc)} cap={BigInt(scout.budgetMicroUsdc)} />
          <Gauge label="Rolling 24h daily cap" used={BigInt(scout.spentLast24hMicroUsdc)} cap={BigInt(scout.dailyCapMicroUsdc)} />
          <Gauge label="Per-call cap" used={0n} cap={BigInt(scout.perCallCapMicroUsdc)} />
          <div className="row gap">
            <button className="btn" onClick={() => run("500000", "$0.50 research query")} disabled={busy}>Run x402 Scout Query · $0.50</button>
            <button className="btn" onClick={() => run("2500000", "$2.50 over per-call cap")} disabled={busy}>Try $2.50 (over $1 per-call cap)</button>
          </div>
        </>
      )}
      {err && <div className="receipt error">{err}</div>}
      {log.length > 0 && (
        <div className="receipt">
          {log.map((l, i) => <div key={i} className="small">{l}</div>)}
        </div>
      )}
    </section>
  );
}

export function Phase2Panel() {
  return (
    <>
      <section className="card phase2-hero">
        <div className="card-head">
          <h2>Phase 2: x402 &amp; AI Agents</h2>
          <span className="pill">Testnet demo · play money only</span>
        </div>
        <p className="muted">
          Self-hostable x402 payments, sealed Launch Pack reverse auctions, and $5–$20 Personal Scout agents across Base Sepolia, Stellar Testnet and Solana Devnet. Demo flows use ephemeral test keys and move no real funds.
        </p>
      </section>
      <X402Panel />
      <LaunchPackPanel />
      <ScoutPanel />
    </>
  );
}
