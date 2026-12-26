import { useEffect, useRef, useState } from "react";
import type { ChainId } from "../dex/quotes";
import type { SwapBalances } from "./SwapWalletBalances";
import { canonicalNetwork } from "../dex/balances";
import {
  api, ApiError, assertWallet, type WalletProvider, errorMessage, explorerUrl, pollStatus, signAndSubmit,
  validHash, type BuiltSwap,
} from "../dex/execution";

interface Props {
  chain: ChainId;
  wallet: SwapBalances;
  fromToken: string;
  toToken: string;
  amount: string;
  slippageBps: number | null;
  tokenNetwork: string | null;
  quote: {
    live: boolean;
    minOutAmount?: string;
    minOutAmountFormatted?: string;
    outAmount?: string;
    outAmountFormatted?: string;
    fromToken?: { symbol: string };
    toToken?: { symbol: string };
    platformFeeBps?: number;
    feeNote?: string;
    executionMode?: string;
  } | null;
  loading: boolean;
}

interface State {
  phase: "idle" | "pending" | "confirmed" | "submitted" | "error";
  message: string;
  chain?: ChainId;
  network?: string;
  txHash?: string;
  approvalHash?: string;
  built?: BuiltSwap;
}

export function SwapExecution({ chain, wallet, fromToken, toToken, amount, slippageBps, tokenNetwork, quote, loading }: Props) {
  const [state, setState] = useState<State>({ phase: "idle", message: "" });
  const [prompt, setPrompt] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const busy = useRef(false);
  const walletRef = useRef(wallet);
  walletRef.current = wallet;
  const context = [chain, wallet.network, wallet.address, wallet.connected].join("|");
  const contextRef = useRef(context);
  contextRef.current = context;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setPrompt(false); setReviewOpen(false); }, [chain, wallet.connected, fromToken, toToken, amount]);

  const network = tokenNetwork ?? canonicalNetwork(chain, wallet.network);
  const walletNetwork = canonicalNetwork(chain, wallet.network);
  const baseUnavailable = chain === "base" && (network !== "mainnet" || (quote !== null && quote.executionMode !== "wallet_sign"));
  const slippageOk = slippageBps !== null && slippageBps >= 1 && slippageBps <= 500;
  const networkOk = chain === "stellar" ? network === "mainnet" || network === "testnet" : network === "mainnet";
  const walletMatches = !wallet.connected || walletNetwork === network;
  const live = Boolean(quote?.live) && !loading;
  const pending = state.phase === "pending";
  const connected = wallet.connected && wallet.chain === chain && Boolean(wallet.provider);
  const disabled = pending || !live || !slippageOk || !networkOk || baseUnavailable || !walletMatches;

  const execute = async () => {
    if (!connected) {
      setPrompt(true);
      return;
    }
    if (busy.current || disabled || !quote || slippageBps === null) return;
    busy.current = true;
    const provider = wallet.provider as WalletProvider;
    if (!provider) { busy.current = false; return; }
    const address = wallet.address.trim();
    const initialContext = context;
    let current: State = { phase: "pending", message: "Preparing a fresh swap transaction…", chain, network };
    const set = (patch: Partial<State>) => {
      current = { ...current, ...patch };
      if (mounted.current) setState(current);
    };
    set({});
    const checkPrice = (built: BuiltSwap) => {
      // Small market movements are allowed; the transaction still enforces the chosen slippage.
      // Stop if the fresh expected output fell below the minimum previously shown to the user.
      if (quote.minOutAmount && built.quoteSummary.outAmount !== undefined) {
        if (BigInt(built.quoteSummary.outAmount) < BigInt(quote.minOutAmount)) throw new ApiError("quote_changed");
      }
    };
    const ensureSame = () => {
      if (contextRef.current !== initialContext || walletRef.current.provider !== provider) {
        throw new Error("Your wallet or network changed. Start the swap again.");
      }
    };
    try {
      if (chain === "base") {
        const id = await provider.request({ method: "eth_chainId" });
        if (typeof id !== "string" || Number.parseInt(id, 16) !== 8453) {
          set({ message: "Switch your wallet to Base Mainnet…" });
          await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] });
          // The wallet connection hook clears the connection on chain changes.
          throw new Error("Wallet switched to Base Mainnet. Connect your wallet again to continue.");
        }
      }
      await assertWallet(chain, provider, address, network);
      const request = {
        chain, network, userPublicKey: address, fromToken, toToken, amount: amount.trim(), slippageBps,
        ...(quote.platformFeeBps !== undefined ? { expectedPlatformFeeBps: quote.platformFeeBps } : {}),
      };
      let built = await api<BuiltSwap>("/api/swap/build-tx", request);
      ensureSame();
      if (built.executionMode !== "wallet_sign" || built.chain !== chain || built.network !== network) {
        throw new Error("The server did not return an executable swap for this wallet.");
      }
      checkPrice(built);
      set({ built });

      if (chain === "base" && built.approval) {
        const approval = built.approval;
        const router = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
        if (approval.chainId !== 8453 || approval.value !== "0x0" ||
            approval.to.toLowerCase() !== built.quoteSummary.fromToken.address.toLowerCase() ||
            approval.spender.toLowerCase() !== router) {
          throw new Error("Invalid Base token approval request.");
        }
        await assertWallet(chain, provider, address, network);
        set({ message: "Approve only the exact token amount for this swap in your Base wallet…" });
        const approvalHash = await provider.request({
          method: "eth_sendTransaction",
          params: [{ from: address, to: approval.to, data: approval.data, value: "0x0", chainId: "0x2105" }],
        });
        if (!validHash("base", approvalHash)) throw new Error("The wallet did not return a valid approval transaction hash.");
        set({ approvalHash, message: "Waiting for the Base token approval to confirm…" });
        const approved = await pollStatus("base", "mainnet", approvalHash, 45);
        if (approved === "failed") throw new Error("The Base token approval failed. The swap was not sent.");
        if (approved !== "confirmed") throw new Error("The Base token approval is not confirmed yet. Check the approval transaction before trying again.");
        ensureSame();
        set({ message: "Approval confirmed. Preparing a fresh swap transaction…" });
        built = await api<BuiltSwap>("/api/swap/build-tx", request);
        ensureSame();
        if (built.approval) throw new Error("The Base token approval is not available yet. Try again after it confirms.");
        checkPrice(built);
        set({ built });
      }

      ensureSame();
      const result = await signAndSubmit(built, provider, (message) => set({ message }));
      set({ txHash: result.txHash, message: "Transaction submitted. Waiting for on-chain confirmation…" });
      const status = result.status === "confirmed" ? "confirmed" : await pollStatus(chain, network, result.txHash);
      if (status === "confirmed") {
        set({ phase: "confirmed", message: "Swap confirmed on-chain." });
        if (mounted.current && contextRef.current === initialContext) walletRef.current.scan();
      } else if (status === "failed") {
        set({ phase: "error", message: "The swap transaction failed on-chain. Network fees may still have been charged." });
      } else {
        set({ phase: "submitted", message: "Transaction submitted, but confirmation is not available yet. Check the explorer before trying another swap." });
      }
    } catch (e) {
      const txHash = e instanceof ApiError && e.txHash ? e.txHash : current.txHash;
      set({ phase: "error", message: errorMessage(e), txHash });
    } finally {
      busy.current = false;
    }
  };

  const link = state.chain && state.network && state.txHash ? explorerUrl(state.chain, state.network, state.txHash) : null;
  const approvalLink = state.approvalHash ? explorerUrl("base", "mainnet", state.approvalHash) : null;
  const explorerName = state.chain === "solana" ? "Solscan" : state.chain === "stellar" ? "Stellar Expert" : "BaseScan";
  const walletName = chain === "solana" ? "Phantom or Solflare" : chain === "stellar" ? "Freighter" : "MetaMask or Coinbase Wallet";

  return (
    <div className="swap-execution">
      {baseUnavailable && (
        <p className="muted small" role="status">
          Base live execution pending DEX router/API key — Solana &amp; Stellar execute live on-chain
        </p>
      )}
      {!slippageOk && slippageBps !== null && <p className="muted small">On-chain swaps require slippage between 0.01% and 5%.</p>}
      {!networkOk && chain === "solana" && <p className="muted small">Solana on-chain swaps are available on Mainnet only.</p>}
      {!walletMatches && <p className="muted small">The selected tokens are on a different network from your connected wallet. Choose matching tokens or switch networks.</p>}
      {quote && !quote.live && !baseUnavailable && <p className="muted small">A live quote is required to swap on-chain.</p>}

      <button
        type="button"
        className="btn primary swap-execute"
        disabled={connected ? disabled : pending || baseUnavailable}
        onClick={() => {
          if (!connected) { setPrompt(true); return; }
          setReviewOpen(true);
        }}
      >
        {pending ? "Swap pending…" : "Review & Swap On-Chain"}
      </button>

      {reviewOpen && quote && (
        <div className="modal-backdrop" role="presentation" onClick={() => setReviewOpen(false)}>
          <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="swap-review-title" onClick={(e) => e.stopPropagation()}>
            <div className="card-head">
              <h3 id="swap-review-title">Review Swap Before Signing</h3>
              <span className={network === "mainnet" ? "net-pill mainnet" : "net-pill testnet"}>
                {chain.toUpperCase()} · {network.toUpperCase()}
              </span>
            </div>
            <div className="quote-box">
              <div className="row between"><span>Network</span><strong>{chain.toUpperCase()} {network}</strong></div>
              <div className="row between"><span>You pay</span><strong>{amount} {quote.fromToken?.symbol ?? fromToken}</strong></div>
              <div className="row between"><span>Minimum received</span><strong>{quote.minOutAmountFormatted ?? quote.minOutAmount ?? "—"} {quote.toToken?.symbol ?? toToken}</strong></div>
              <div className="row between"><span>Max slippage</span><span>{slippageBps != null ? (slippageBps / 100).toFixed(2) + "%" : "—"}</span></div>
              <div className="row between"><span>Platform fee</span><span>{((quote.platformFeeBps ?? 0) / 100).toFixed(2)}%</span></div>
              <div className="row between"><span>Est. network fee</span><span>{chain === "solana" ? "~0.00001 SOL" : chain === "stellar" ? "~0.0001 XLM" : "Variable Base gas"}</span></div>
            </div>
            <p className="notice ok small">
              Client-side safety check enabled: CiphDocks independently decodes and verifies the recipient, amount, and minimum output before prompting your wallet.
            </p>
            <div className="row between gap">
              <button type="button" className="btn subtle" onClick={() => setReviewOpen(false)}>Cancel</button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  setReviewOpen(false);
                  void execute();
                }}
              >
                Confirm &amp; Sign in Wallet
              </button>
            </div>
          </div>
        </div>
      )}
      <p className="muted small">
        Signing stays 100% in your wallet. CiphDocks never receives your private keys.
        {network === "mainnet" ? " Mainnet swaps use real funds." : ""}
      </p>

      {prompt && !connected && (
        <div className="receipt" role="status">
          <p>Connect {walletName} to sign this swap. A pasted public address can only view balances. Signing stays 100% in your wallet.</p>
          {chain === "solana" ? (
            <div className="row gap wrap">
              <button type="button" className="btn primary" disabled={wallet.connecting} onClick={() => void wallet.connect("phantom")}>Connect Phantom</button>
              <button type="button" className="btn primary" disabled={wallet.connecting} onClick={() => void wallet.connect("solflare")}>Connect Solflare</button>
            </div>
          ) : (
            <button type="button" className="btn primary" disabled={wallet.connecting} onClick={() => void wallet.connect()}>
              {wallet.connecting ? "Connecting…" : "Connect " + walletName}
            </button>
          )}
        </div>
      )}

      {state.phase !== "idle" && (
        <div className={"receipt" + (state.phase === "error" ? " error" : "")} role={state.phase === "error" ? "alert" : "status"} aria-live="polite">
          <p>{state.message}</p>
          {state.built && (
            <p className="small">
              {state.built.quoteSummary.amountInFormatted} {state.built.quoteSummary.fromToken.symbol}
              {" → minimum "}{state.built.quoteSummary.minOutAmountFormatted} {state.built.quoteSummary.toToken.symbol}
              {" · Platform fee: "}{((state.built.platformFeeBps ?? 0) / 100).toFixed(2)}%
              {state.built.platformFeeApplied === false && state.built.feeNote ? " · " + state.built.feeNote : ""}
            </p>
          )}
          {approvalLink && <p className="small"><a href={approvalLink} target="_blank" rel="noopener noreferrer">View token approval on BaseScan</a></p>}
          {link && <p className="small"><a href={link} target="_blank" rel="noopener noreferrer">View transaction on {explorerName}</a></p>}
        </div>
      )}
    </div>
  );
}
