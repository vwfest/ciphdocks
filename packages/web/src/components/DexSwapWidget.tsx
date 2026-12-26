import { useEffect, useMemo, useRef, useState } from "react";
import type { ChainId } from "../dex/quotes";
import { DEFAULT_PAIR, DEFAULT_AMOUNT, amountPresets } from "../dex/amounts";
import { PresetRow } from "./Presets";
import { SwapWalletBalances, useSwapBalances, canSelectBalance } from "./SwapWalletBalances";
import { balanceAmount, displayBalance, shortAddress, type WalletBalance } from "../dex/balances";
import { SwapExecution } from "./SwapExecution";
import type { FeeInfo } from "../dex/execution";

interface TokenInfo {
  id: string;
  symbol: string;
  name: string;
  chain: ChainId;
  network: string;
  address: string;
  decimals: number;
  verified: boolean;
}

interface QuoteResponse extends FeeInfo {
  minOutAmount?: string;
  executionMode?: string;
  fromToken: { id: string; symbol: string; decimals: number; verified: boolean };
  toToken: { id: string; symbol: string; decimals: number; verified: boolean };
  outAmountFormatted: string;
  minOutAmountFormatted: string;
  slippageBps: number;
  priceImpactPct: string | null;
  routeLabels: string[];
  quoteSource: string;
  live: boolean;
  warnings: string[];
  note?: string;
  fallbackReason?: string;
}

interface ValidationResponse {
  valid: boolean;
  verified: boolean;
  decimals: number | null;
  warnings: string[];
  curated: { symbol: string; name: string } | null;
  onchain: { checked: boolean; network?: string; program?: string } | null;
}

const CHAINS: { id: ChainId; label: string }[] = [
  { id: "solana", label: "Solana" },
  { id: "stellar", label: "Stellar" },
  { id: "base", label: "Base" },
];

const CUSTOM = "__custom__";

const WARNING_LABELS: Record<string, string> = {
  unverified_custom_token: "Unverified custom token",
  freeze_authority_active: "Freeze authority active",
  mint_authority_active: "Mint authority active",
  fee_on_transfer_possible: "Possible fee-on-transfer token",
  permanent_delegate_active: "Permanent delegate active",
  transfer_hook_active: "Transfer hook active",
  non_transferable: "Non-transferable token",
  token_2022_extensions_review: "Token-2022 extensions: review",
  mint_not_found: "Mint not found on-chain",
  not_a_token_mint: "Address is not a token mint",
  issuer_authorization_or_clawback_possible: "Issuer may require authorization or claw back",
};

const SOURCE_LABELS: Record<string, string> = {
  jupiter_live: "Jupiter Live",
  stellar_horizon_live: "Stellar SDEX Live",
  base_curated_indicative: "Indicative Preview",
  kyberswap_live: "KyberSwap Live",
  indicative_fallback: "Indicative Preview (fallback)",
};

const ERROR_LABELS: Record<string, string> = {
  same_token: "Choose two different tokens.",
  invalid_amount: "Enter a plain decimal amount (no signs, exponents, or symbols).",
  amount_must_be_positive: "Amount must be greater than zero.",
  amount_precision_exceeds_decimals: "Amount has more decimal places than this token supports.",
  amount_overflow: "Amount is too large.",
  slippage_out_of_range: "Slippage must be between 0.05% and 50%.",
  invalid_slippage: "Slippage must be a valid percentage.",
  cross_network_pair: "Those tokens live on different networks and cannot be paired.",
  custom_token_unresolvable: "Custom token could not be verified on-chain.",
  custom_token_quote_unsupported_on_base: "Custom Base tokens cannot be quoted yet.",
  no_quote_for_custom_token: "No quote available for this custom token.",
  invalid_token_address: "That token address is not valid for this chain.",
  rate_limited: "Too many quote requests. Please wait a moment.",
};

/** Convert a slippage percent string (e.g. "0.5") to integer bps exactly, without floats. */
function pctToBps(pct: string): number | null {
  const s = pct.trim();
  if (!/^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  const bps = Number(w) * 100 + Number(f.padEnd(2, "0"));
  if (bps < 5 || bps > 5000) return null;
  return bps;
}

function tokenLabel(t: TokenInfo): string {
  const net = t.network === "mainnet" ? "" : " · " + (t.network === "devnet" ? "Devnet" : t.network === "testnet" ? "Testnet" : "Sepolia");
  return t.symbol + net;
}

function WarningPills({ warnings }: { warnings: string[] }) {
  if (!warnings.length) return null;
  return (
    <div className="row gap wrap" aria-live="polite">
      {warnings.map((w) => (
        <span key={w} className="badge warn">{WARNING_LABELS[w] ?? w}</span>
      ))}
    </div>
  );
}

export function DexSwapWidget({ chain: initialChain, onChainChange }: { chain: ChainId; onChainChange?: (next: ChainId) => void }) {
  const [chain, setChain] = useState<ChainId>(initialChain);
  useEffect(() => setChain(initialChain), [initialChain]);

  const [tokensByChain, setTokensByChain] = useState<Partial<Record<ChainId, TokenInfo[]>>>({});
  const [fromSel, setFromSel] = useState<string>(DEFAULT_PAIR[initialChain][0]);
  const [toSel, setToSel] = useState<string>(DEFAULT_PAIR[initialChain][1]);
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [customFromInfo, setCustomFromInfo] = useState<ValidationResponse | null>(null);
  const [customToInfo, setCustomToInfo] = useState<ValidationResponse | null>(null);
  const [customFromError, setCustomFromError] = useState<string | null>(null);
  const [customToError, setCustomToError] = useState<string | null>(null);

  const [amountIn, setAmountIn] = useState<string>(() => DEFAULT_AMOUNT[initialChain]);
  const previousChain = useRef(initialChain);
  const [slippagePct, setSlippagePct] = useState<string>("0.5");
  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [quoteKey, setQuoteKey] = useState("");
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const reqSeq = useRef(0);
  const [balanceNote, setBalanceNote] = useState<string | null>(null);
  const amountFromBalance = useRef(false);
  const wallet = useSwapBalances(chain, () => {
    if (amountFromBalance.current) setAmountIn("");
    amountFromBalance.current = false;
    setBalanceNote(null);
  });

  useEffect(() => {
    setFromSel(DEFAULT_PAIR[chain][0]);
    setToSel(DEFAULT_PAIR[chain][1]);
    setCustomFrom("");
    setCustomTo("");
    setQuote(null);
    if (previousChain.current !== chain) {
      previousChain.current = chain;
      setAmountIn(DEFAULT_AMOUNT[chain]);
      amountFromBalance.current = false;
      setBalanceNote(null);
    }
  }, [chain]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/swap/tokens")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("tokens"))))
      .then((data: { chains: { chain: ChainId; tokens: TokenInfo[] }[] }) => {
        if (cancelled) return;
        const map: Partial<Record<ChainId, TokenInfo[]>> = {};
        for (const c of data.chains) map[c.chain] = c.tokens;
        setTokensByChain(map);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced custom-token validation.
  useEffect(() => {
    const addr = customFrom.trim();
    setCustomFromInfo(null);
    setCustomFromError(null);
    if (fromSel !== CUSTOM || !addr) return;
    const id = window.setTimeout(() => {
      fetch("/api/swap/validate-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chain, address: addr }),
      })
        .then(async (r) => {
          const data = await r.json();
          if (!r.ok) setCustomFromError(ERROR_LABELS[data.error] ?? "Invalid token address.");
          else setCustomFromInfo(data);
        })
        .catch(() => setCustomFromError("Could not validate token right now."));
    }, 400);
    return () => window.clearTimeout(id);
  }, [chain, fromSel, customFrom]);

  useEffect(() => {
    const addr = customTo.trim();
    setCustomToInfo(null);
    setCustomToError(null);
    if (toSel !== CUSTOM || !addr) return;
    const id = window.setTimeout(() => {
      fetch("/api/swap/validate-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chain, address: addr }),
      })
        .then(async (r) => {
          const data = await r.json();
          if (!r.ok) setCustomToError(ERROR_LABELS[data.error] ?? "Invalid token address.");
          else setCustomToInfo(data);
        })
        .catch(() => setCustomToError("Could not validate token right now."));
    }, 400);
    return () => window.clearTimeout(id);
  }, [chain, toSel, customTo]);

  const tokens = tokensByChain[chain] ?? [];
  const fromToken = fromSel === CUSTOM ? customFrom.trim() : fromSel;
  const toToken = toSel === CUSTOM ? customTo.trim() : toSel;
  const slippageBps = pctToBps(slippagePct);
  const fromSymbol = fromSel === CUSTOM ? "custom" : tokens.find((t) => t.id === fromSel)?.symbol ?? fromSel;
  const toSymbol = toSel === CUSTOM ? "custom" : tokens.find((t) => t.id === toSel)?.symbol ?? toSel;

  const currentQuoteKey = JSON.stringify([chain, fromToken, toToken, amountIn.trim(), slippageBps]);
  useEffect(() => {
    const seq = ++reqSeq.current;
    setQuoteError(null);
    if (!fromToken || !toToken) {
      setQuote(null);
      return;
    }
    if (slippageBps === null) {
      setQuote(null);
      setQuoteError(ERROR_LABELS.slippage_out_of_range);
      return;
    }
    setLoading(true);
    const id = window.setTimeout(() => {
      fetch("/api/swap/quote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chain, fromToken, toToken, amount: amountIn.trim(), slippageBps }),
      })
        .then(async (r) => {
          const data = await r.json();
          if (seq !== reqSeq.current) return;
          if (!r.ok) {
            setQuote(null);
            setQuoteError(ERROR_LABELS[data.error] ?? "Quote unavailable (" + String(data.error ?? r.status) + ").");
          } else {
            setQuote(data);
            setQuoteKey(currentQuoteKey);
          }
        })
        .catch(() => {
          if (seq === reqSeq.current) {
            setQuote(null);
            setQuoteError("Quote service unavailable.");
          }
        })
        .finally(() => {
          if (seq === reqSeq.current) setLoading(false);
        });
    }, 350);
    return () => window.clearTimeout(id);
  }, [chain, fromToken, toToken, amountIn, slippageBps]);

  const flip = () => {
    setFromSel(toSel);
    setToSel(fromSel);
    setCustomFrom(customTo);
    setCustomTo(customFrom);
  };

  const sourceLabel = quote ? SOURCE_LABELS[quote.quoteSource] ?? quote.quoteSource : "";
  const executionNetwork = (() => {
    for (const ref of [fromToken, toToken]) {
      const t = tokens.find((item) => item.id === ref || (chain === "base" ? item.address.toLowerCase() === ref.toLowerCase() : item.address === ref));
      if (t && !["SOL", "XLM", "ETH"].includes(t.id)) return t.network;
    }
    return null;
  })();
  const impact = useMemo(() => {
    if (!quote?.priceImpactPct) return null;
    const n = Number(quote.priceImpactPct);
    return Number.isFinite(n) ? (n * 100).toFixed(4) + "%" : null;
  }, [quote]);

  const balanceKey = (b: WalletBalance) => (b.isNative ? "native:" : "token:") + b.address;
  const selectedBalance = wallet.visibleBalances.find((b) => {
    if (!canSelectBalance(b)) return false;
    if (fromSel === CUSTOM) {
      const a = customFrom.trim();
      return !b.verified && (chain === "base" ? b.address.toLowerCase() === a.toLowerCase() : b.address === a);
    }
    return b.verified && b.tokenId === fromSel;
  }) ?? null;

  const pickBalance = (b: WalletBalance) => {
    if (!canSelectBalance(b)) return;
    const next = b.verified && b.tokenId ? b.tokenId : CUSTOM;
    setFromSel(next);
    setCustomFrom(next === CUSTOM ? b.address : "");
    setAmountIn("");
    setBalanceNote(null);
    const currentTo = toSel === CUSTOM ? customTo.trim() : toSel;
    const toInfo = tokens.find((t) => t.id === currentTo);
    const same = toInfo
      ? (b.verified && b.tokenId === toInfo.id) || (chain === "base" ? toInfo.address.toLowerCase() === b.address.toLowerCase() : toInfo.address === b.address)
      : currentTo === b.address;
    const toNetwork = toInfo && !["SOL", "XLM", "ETH"].includes(toInfo.id) ? toInfo.network : null;
    if (same || (toNetwork && wallet.data && toNetwork !== wallet.data.network)) {
      const alternatives = tokens.filter((t) => t.id !== next && (t.network === wallet.data?.network || ["SOL", "XLM", "ETH"].includes(t.id)));
      const preferred = alternatives.find((t) => t.symbol === "USDC") ?? alternatives[0];
      if (preferred) {
        setToSel(preferred.id);
        setCustomTo("");
      }
    }
  };

  const fillBalance = (percent: 25 | 50 | 100) => {
    if (!selectedBalance) return;
    const result = balanceAmount(selectedBalance, percent);
    setAmountIn(result.amount);
    amountFromBalance.current = true;
    setBalanceNote(result.note);
  };

  const heldBalance = (t: TokenInfo) => wallet.visibleBalances.find((b) => b.verified && b.tokenId === t.id);
  const fromOptions = () => {
    if (!wallet.data) return options(toSel);
    const held = tokens.filter((t) => heldBalance(t));
    const rest = tokens.filter((t) => !heldBalance(t));
    const render = (t: TokenInfo) => {
      const b = heldBalance(t);
      return (
        <option key={t.id} value={t.id} disabled={t.id === toSel && toSel !== CUSTOM}>
          {(b ? "✓ " : "") + tokenLabel(t)} — {b ? displayBalance(b.formattedBalance) + " available" : t.name}
        </option>
      );
    };
    return (
      <>
        {held.length > 0 && <optgroup label="In your wallet">{held.map(render)}</optgroup>}
        <optgroup label="Other tokens">{rest.map(render)}</optgroup>
        {wallet.showUnverified && wallet.visibleBalances.some((b) => !b.verified && canSelectBalance(b)) && (
          <optgroup label="Unverified tokens — use caution">
            {wallet.visibleBalances.filter((b) => !b.verified && canSelectBalance(b)).map((b) => (
              <option key={"unverified:" + b.address} value={"unverified:" + b.address}>
                Unverified {shortAddress(b.address)} — {displayBalance(b.formattedBalance)}
              </option>
            ))}
          </optgroup>
        )}
      </>
    );
  };

  const options = (exclude: string) =>
    tokens.map((t) => (
      <option key={t.id} value={t.id} disabled={t.id === exclude && exclude !== CUSTOM}>
        {tokenLabel(t)} — {t.name}
      </option>
    ));

  return (
    <section className="card swap-card">
      <div className="card-head">
        <h2>In-App DEX Swap</h2>
        <span className="pill">Multi-chain · non-custodial</span>
      </div>

      <div className="segmented swap-chains" role="group" aria-label="Swap chain">
        {CHAINS.map((c) => (
          <button key={c.id} type="button" className={chain === c.id ? "active" : ""} aria-pressed={chain === c.id} onClick={() => { setChain(c.id); onChainChange?.(c.id); }}>
            {c.label}
          </button>
        ))}
      </div>

      <SwapWalletBalances
        wallet={{
          ...wallet,
          toggleUnverified: (include: boolean) => {
            if (!include && selectedBalance && !selectedBalance.verified) {
              setFromSel(DEFAULT_PAIR[chain][0]);
              setCustomFrom("");
              setAmountIn("");
              setBalanceNote(null);
            }
            wallet.toggleUnverified(include);
          },
        }}
        selectedKey={selectedBalance ? balanceKey(selectedBalance) : null}
        onPick={pickBalance}
      />

      <div className="swap-pair">
        <label>
          You pay
          <select
            value={fromSel === CUSTOM && selectedBalance && !selectedBalance.verified ? "unverified:" + selectedBalance.address : fromSel}
            onChange={(e) => {
              const value = e.target.value;
              if (value.startsWith("unverified:")) {
                const b = wallet.visibleBalances.find((item) => !item.verified && "unverified:" + item.address === value);
                if (b) pickBalance(b);
              } else {
                setFromSel(value);
                setBalanceNote(null);
              }
            }}
            aria-label="Pay token"
          >
            {fromOptions()}
            <option value={CUSTOM}>Custom token address…</option>
          </select>
        </label>
        <button type="button" className="btn subtle swap-flip" onClick={flip} aria-label="Flip pair" title="Flip pair">⇅ Flip</button>
        <label>
          You receive
          <select value={toSel} onChange={(e) => setToSel(e.target.value)} aria-label="Receive token">
            {options(fromSel)}
            <option value={CUSTOM}>Custom token address…</option>
          </select>
        </label>
      </div>

      {fromSel === CUSTOM && (
        <label className="swap-custom">
          Custom pay token address
          <input type="text" autoComplete="off" spellCheck={false} value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} placeholder={chain === "base" ? "0x…" : chain === "stellar" ? "CODE:G…" : "SPL mint address"} />
          {customFromError && <span className="receipt error" role="alert">{customFromError}</span>}
          {customFromInfo && <WarningPills warnings={customFromInfo.warnings} />}
          {customFromInfo && customFromInfo.verified && <span className="badge">Verified curated token{customFromInfo.curated ? ": " + customFromInfo.curated.symbol : ""}</span>}
        </label>
      )}
      {toSel === CUSTOM && (
        <label className="swap-custom">
          Custom receive token address
          <input type="text" autoComplete="off" spellCheck={false} value={customTo} onChange={(e) => setCustomTo(e.target.value)} placeholder={chain === "base" ? "0x…" : chain === "stellar" ? "CODE:G…" : "SPL mint address"} />
          {customToError && <span className="receipt error" role="alert">{customToError}</span>}
          {customToInfo && <WarningPills warnings={customToInfo.warnings} />}
          {customToInfo && customToInfo.verified && <span className="badge">Verified curated token{customToInfo.curated ? ": " + customToInfo.curated.symbol : ""}</span>}
        </label>
      )}

      <div className="form-row">
        <div className="swap-amount">
          <label htmlFor="swap-amount">Amount ({fromSymbol})</label>
          <div className="swap-amount-controls">
            <input id="swap-amount" type="text" inputMode="decimal" autoComplete="off" value={amountIn} onChange={(e) => { setAmountIn(e.target.value); amountFromBalance.current = false; setBalanceNote(null); }} />
            <div className="swap-amount-presets" role="group" aria-label="Use wallet balance">
              {([25, 50, 100] as const).map((percent) => (
                <button key={percent} type="button" className="preset-chip" disabled={!selectedBalance || wallet.loading}
                  title={selectedBalance ? (percent === 100 ? balanceAmount(selectedBalance, 100).note || "Use full available balance" : "Use " + percent + "% of spendable balance") : "Scan a wallet holding this token to use its balance"}
                  onClick={() => fillBalance(percent)}>
                  {percent === 100 ? "Max" : percent + "%"}
                </button>
              ))}
            </div>
          </div>
          {selectedBalance && <span className="muted small">Wallet balance: {selectedBalance.formattedBalance} {selectedBalance.verified ? selectedBalance.symbol : "unverified tokens"}</span>}
          {balanceNote && <span className="muted small" role="status">{balanceNote}</span>}
        </div>
        <label>
          Slippage tolerance (%)
          <input type="text" inputMode="decimal" autoComplete="off" value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} />
        </label>
      </div>

      {fromSel !== CUSTOM && (
        <PresetRow
          label="Amount"
          current={amountIn}
          onPick={(value) => { amountFromBalance.current = false; setBalanceNote(null); setAmountIn(value); }}
          options={amountPresets(chain, fromSel, fromSymbol)}
        />
      )}
      <PresetRow
        label="Slippage"
        current={slippagePct}
        onPick={setSlippagePct}
        options={[
          { label: "0.1%", value: "0.1" },
          { label: "0.5%", value: "0.5", recommended: true },
          { label: "1.0%", value: "1.0" },
          { label: "2.0%", value: "2.0" },
        ]}
      />

      {quoteError && <div className="receipt error" role="alert">{quoteError}</div>}

      {quote && (
        <div className="quote-box">
          <div className="row between">
            <span>Quote source</span>
            <span className={"badge " + (quote.live ? "ok" : "warn")}>{sourceLabel}</span>
          </div>
          <div className="row between"><span>Expected out</span><strong>{quote.outAmountFormatted} {quote.toToken.symbol === "CUSTOM" ? toSymbol : quote.toToken.symbol}</strong></div>
          <div className="row between"><span>Minimum received ({(quote.slippageBps / 100).toFixed(2)}% slippage)</span><span>{quote.minOutAmountFormatted} {quote.toToken.symbol === "CUSTOM" ? toSymbol : quote.toToken.symbol}</span></div>
          <div className="row between">
            <span>Platform fee: {((quote.platformFeeBps ?? 0) / 100).toFixed(2)}%</span>
            <span>{quote.platformFeeApplied && quote.platformFeeAmountFormatted !== undefined
              ? quote.platformFeeAmountFormatted + " " + (quote.toToken.symbol === "CUSTOM" ? toSymbol : quote.toToken.symbol)
              : quote.platformFeeApplied ? "Included in quote" : "None"}</span>
          </div>
          {quote.feeNote && <p className="muted small">{quote.feeNote}</p>}
          {quote.platformFeeApplied && quote.feeRecipient && (
            <div className="row between"><span>Fee recipient</span><span title={quote.feeRecipient}>{shortAddress(quote.feeRecipient)}</span></div>
          )}
          <div className="row between"><span>Slippage tolerance</span><span>{(quote.slippageBps / 100).toFixed(2)}%</span></div>
          <div className="row between"><span>Route</span><span>{quote.routeLabels.join(" → ")}</span></div>
          {impact && <div className="row between"><span>Price impact</span><span>{impact}</span></div>}
          {quote.warnings.length > 0 && <WarningPills warnings={quote.warnings} />}
          {quote.note && <p className="muted small">{quote.note}</p>}
        </div>
      )}
      {loading && !quote && !quoteError && <p className="muted small">Fetching quote…</p>}

      <SwapExecution
        chain={chain}
        wallet={wallet}
        fromToken={fromToken}
        toToken={toToken}
        amount={amountIn}
        slippageBps={slippageBps}
        tokenNetwork={executionNetwork}
        quote={quote && quoteKey === currentQuoteKey ? quote : null}
        loading={loading}
      />

      <p className="muted small">
        Solana swaps use Jupiter, Stellar swaps use SDEX path payments, and Base swaps use KyberSwap when live routing is available.
        Network fees and DEX fees are separate from the CiphDocks platform fee. Always verify custom tokens before trading.
      </p>
    </section>
  );
}
