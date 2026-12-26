import { verifySolanaSwapTransaction, verifyStellarSwapTransaction } from "./verify-tx.ts";
import type { ChainId } from "./quotes";

/* eslint-disable @typescript-eslint/no-explicit-any */
// Wallet extensions expose heterogeneous provider APIs.
export type WalletProvider = any;

export interface FeeInfo {
  platformFeeBps?: number;
  platformFeeApplied?: boolean;
  feeRecipient?: string | null;
  feeAccount?: string | null;
  feeNote?: string;
  platformFeeAmountFormatted?: string;
}

export interface BuiltSwap extends FeeInfo {
  chain: ChainId;
  network: string;
  executionMode: string;
  userPublicKey: string;
  swapTransaction?: string;
  lastValidBlockHeight?: number;
  unsignedXdr?: string;
  networkPassphrase?: string;
  destMin?: string;
  transaction?: { from: string; to: string; data: string; value: string; chainId: number };
  approval?: { from: string; to: string; data: string; value: string; chainId: number; spender: string; amount: string } | null;
  quoteSummary: {
    amountInFormatted: string;
    outAmountFormatted: string;
    outAmount?: string;
    minOutAmount: string;
    minOutAmountFormatted: string;
    slippageBps: number;
    fromToken: { symbol: string; address: string };
    toToken: { symbol: string; address: string };
  };
  explorerBaseUrl: string;
  expiresAt: number;
  broadcastReceipt?: string;
}

export class ApiError extends Error {
  code: string;
  txHash?: string;
  constructor(code: string, message?: string, txHash?: string) {
    super(message || code);
    this.code = code;
    this.txHash = txHash;
  }
}

const ERRORS: Record<string, string> = {
  insufficient_balance: "Insufficient balance for this swap and its network fees.",
  invalid_user_public_key: "The connected wallet address is not valid for this chain.",
  slippage_out_of_range: "On-chain swaps require slippage between 0.01% and 5%.",
  quote_changed: "The price changed since this quote. Refresh the quote and review the new amount before swapping.",
  fee_changed: "The platform fee changed. Refresh the quote and review the fee before swapping.",
  stellar_missing_trustline: "Your Stellar account needs a trustline for the receiving asset. Add that asset in Freighter, then try again.",
  stellar_trustline_unauthorized: "Your Stellar account is not authorized to use this asset.",
  stellar_trustline_limit: "The receiving Stellar trustline does not have enough remaining capacity.",
  stellar_account_not_found: "This Stellar account is not funded on the selected network.",
  cross_network_pair: "The selected tokens and wallet network do not match.",
  invalid_network: "This network is not supported for on-chain swaps.",
  swap_simulation_failed: "The Solana swap simulation failed. Nothing was signed. Check your balance or refresh the quote.",
  no_quote_available: "No live route is available for this swap.",
  swap_amount_too_small: "The swap amount is too small.",
  rate_limited: "Too many requests. Please wait a moment and try again.",
  upstream_timeout: "The blockchain service timed out. Please try again.",
  swap_upstream_unavailable: "The live swap service is unavailable. Please try again.",
  insufficient_liquidity: "There is not enough liquidity for this swap. Try a smaller amount or a different token pair.",
  swap_route_expired: "The swap route expired or the price moved. Refresh the quote and try again.",
  token_2022_restriction: "Jupiter rejected this swap because of a Token-2022 restriction. Try a different token pair.",
  token_not_tradable: "Jupiter cannot trade one of the selected tokens right now.",
  jupiter_swap_rejected: "Jupiter rejected this swap request. Refresh the quote or try a different amount or token pair.",
  transaction_expired: "The transaction expired before it was submitted. Get a new quote and try again.",
  transaction_failed: "The blockchain rejected or failed the transaction.",
  transaction_already_submitted: "This transaction was already submitted. Check your wallet history before trying again.",
  broadcast_status_unknown: "The submission status is unknown. Check the explorer before trying another swap.",
  unsupported_token_extensions: "This token uses extensions that are not supported for on-chain swaps.",
  invalid_signature: "The wallet signature could not be verified. The transaction was not submitted by CiphDocks.",
  signed_transaction_mismatch: "The signed transaction differs from the prepared swap. It was not submitted.",
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (ERRORS[e.code]) return ERRORS[e.code];
    if (e.message && e.message !== e.code) return e.message;
    return "Swap failed (" + e.code + ").";
  }
  const err = e as { code?: number | string; message?: string; name?: string } | null;
  const msg = typeof err?.message === "string" ? err.message : typeof e === "string" ? e : "";
  if (err?.code === 4001 || err?.code === -4 || /reject|declin|cancel|denied|user closed/i.test(msg)) {
    return "You rejected the request in your wallet. No further action was taken.";
  }
  if (/insufficient|not enough|underfunded|0x1\b.*lamports/i.test(msg)) {
    return "Insufficient balance for this swap and its network fees.";
  }
  return msg ? msg.slice(0, 300) : "The swap could not be completed.";
}

export async function api<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  let data: any;
  try { data = await res.json(); } catch { throw new ApiError("invalid_response", "The server returned an unreadable response."); }
  if (!res.ok) throw new ApiError(String(data?.error ?? res.status), data?.message, typeof data?.txHash === "string" ? data.txHash : undefined);
  return data as T;
}

// Freighter communicates through window messages; some versions also expose an injected API.
function freighterMessage(type: string, payload: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const messageId = Date.now() + Math.random();
    const cleanup = () => {
      window.removeEventListener("message", listener);
      window.clearTimeout(timer);
    };
    const listener = (event: MessageEvent) => {
      if (event.source !== window || (event.origin && event.origin !== window.location.origin)) return;
      const d = event.data;
      if (!d || d.source !== "FREIGHTER_EXTERNAL_MSG_RESPONSE" || d.messagedId !== messageId) return;
      cleanup();
      if (d.apiError) {
        const err = new Error(typeof d.apiError === "string" ? d.apiError : String(d.apiError.message || "Freighter request failed.")) as Error & { code?: number };
        err.code = typeof d.apiError === "object" ? d.apiError.code : undefined;
        reject(err);
      } else resolve(d);
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Freighter did not respond."));
    }, timeoutMs);
    window.addEventListener("message", listener);
    window.postMessage({ ...payload, source: "FREIGHTER_EXTERNAL_MSG_REQUEST", messageId, type }, window.location.origin);
  });
}

const freighterBridge = {
  async requestAccess() {
    const r = await freighterMessage("REQUEST_ACCESS");
    return { address: r.publicKey };
  },
  async getAddress() {
    const r = await freighterMessage("REQUEST_PUBLIC_KEY", {}, 3000);
    return { address: r.publicKey };
  },
  async getNetwork() {
    const r = await freighterMessage("REQUEST_NETWORK_DETAILS", {}, 3000);
    return { network: r.networkDetails?.network, networkPassphrase: r.networkDetails?.networkPassphrase };
  },
  async signTransaction(transactionXdr: string, opts: { networkPassphrase: string; address?: string }) {
    const r = await freighterMessage("SUBMIT_TRANSACTION", {
      transactionXdr, networkPassphrase: opts.networkPassphrase, accountToSign: opts.address,
    });
    return { signedTxXdr: r.signedTransaction, signerAddress: r.signerAddress };
  },
};

export async function detectFreighter(): Promise<WalletProvider | null> {
  if (typeof window === "undefined") return null;
  const w = window as any;
  const injected = [w.freighterApi, w.freighter].find((p) => p && typeof p === "object" &&
    (typeof p.requestAccess === "function" || typeof p.getAddress === "function"));
  if (injected) return injected;
  try {
    const r = await freighterMessage("REQUEST_CONNECTION_STATUS", {}, 800);
    if (r) return freighterBridge;
  } catch { /* Freighter is not installed. */ }
  return null;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function fromBase64(s: string): Uint8Array {
  const raw = atob(s);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
export function toBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}
function fromBase58(s: string): Uint8Array {
  if (!s || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) throw new Error("Invalid wallet encoding.");
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  return Uint8Array.from(out);
}
function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// Lightweight adapter with the serialization surface Phantom and Solflare use.
export function solanaTransaction(encoded: string) {
  const bytes = fromBase64(encoded);
  if (bytes.length < 100 || bytes[0] !== 1) throw new Error("Invalid Solana swap transaction.");
  const signatures = [bytes.slice(1, 65)];
  const messageBytes = bytes.slice(65);
  if (messageBytes[0] !== 0x80 && messageBytes[0] !== 1) throw new Error("Unsupported Solana transaction version.");
  const version = messageBytes[0] === 0x80 ? 0 : "legacy";
  const header = version === 0 ? 1 : 0;
  const keyCount = messageBytes[header + 3];
  if (keyCount >= 128) throw new Error("Unsupported Solana transaction.");
  const keyStart = header + 4;
  const publicKey = (b: Uint8Array) => ({
    toBase58: () => toBase58(b),
    toString: () => toBase58(b),
    toBytes: () => b.slice(),
    toBuffer: () => b.slice(),
    equals: (other: any) => String(other) === toBase58(b),
  });
  const keys = Array.from({ length: keyCount }, (_, i) => publicKey(messageBytes.slice(keyStart + i * 32, keyStart + (i + 1) * 32)));
  return {
    version,
    signatures,
    message: {
      version,
      header: {
        numRequiredSignatures: messageBytes[header],
        numReadonlySignedAccounts: messageBytes[header + 1],
        numReadonlyUnsignedAccounts: messageBytes[header + 2],
      },
      staticAccountKeys: keys,
      accountKeys: keys,
      recentBlockhash: toBase58(messageBytes.slice(keyStart + keyCount * 32, keyStart + keyCount * 32 + 32)),
      serialize: () => messageBytes.slice(),
    },
    serialize: () => {
      const out = bytes.slice();
      out.set(signatures[0], 1);
      return out;
    },
    addSignature: (_key: unknown, sig: Uint8Array) => { signatures[0] = sig.slice(); },
  };
}

function standardWallets(): any[] {
  const found: any[] = [];
  const register = (...wallets: any[]) => {
    for (const w of wallets) if (w && !found.includes(w)) found.push(w);
    return () => {};
  };
  try {
    const event = new CustomEvent("wallet-standard:app-ready", { detail: { register } });
    window.dispatchEvent(event);
  } catch { /* Use injected providers instead. */ }
  return found;
}

function findStandard(provider: WalletProvider): any | null {
  const name = provider?.isPhantom ? "Phantom" : provider?.isSolflare ? "Solflare" : null;
  if (!name) return null;
  return standardWallets().find((w) => w.name === name) ?? null;
}

function signedSolanaBytes(result: any, unsigned: string): Uint8Array {
  const original = fromBase64(unsigned);
  let bytes: Uint8Array;
  if (result instanceof Uint8Array) bytes = result;
  else if (result?.signedTransaction instanceof Uint8Array) bytes = result.signedTransaction;
  else if (result && typeof result.serialize === "function") bytes = Uint8Array.from(result.serialize());
  else if (typeof result?.signature === "string") {
    bytes = original.slice();
    const sig = fromBase58(result.signature);
    if (sig.length !== 64) throw new Error("The wallet returned an invalid signature.");
    bytes.set(sig, 1);
  } else throw new Error("The wallet did not return a signed transaction.");
  if (bytes.length !== original.length || !equal(bytes.slice(65), original.slice(65))) {
    throw new Error("The wallet returned a modified transaction. It was not submitted by CiphDocks.");
  }
  if (bytes.slice(1, 65).every((b) => b === 0)) throw new Error("The wallet did not sign the transaction.");
  return bytes;
}

export interface Submission {
  txHash: string;
  status: "submitted" | "confirmed" | "pending";
}

type Update = (message: string) => void;

export async function currentWalletAddress(chain: ChainId, provider: WalletProvider): Promise<string | null> {
  if (!provider) return null;
  if (chain === "solana") return provider.publicKey ? String(provider.publicKey) : null;
  if (chain === "stellar") {
    const r = typeof provider.getAddress === "function" ? await provider.getAddress() : null;
    if (r?.error) throw new Error(String(r.error.message || r.error));
    return typeof r === "string" ? r : r?.address ?? null;
  }
  const accounts = await provider.request({ method: "eth_accounts" });
  return Array.isArray(accounts) && typeof accounts[0] === "string" ? accounts[0] : null;
}

export async function assertWallet(chain: ChainId, provider: WalletProvider, address: string, network: string) {
  const current = await currentWalletAddress(chain, provider);
  const same = chain === "base" ? current?.toLowerCase() === address.toLowerCase() : current === address;
  if (!same) throw new Error("Your wallet account changed or disconnected. Connect your wallet again.");
  if (chain === "stellar") {
    const expected = network === "testnet" ? "Test SDF Network ; September 2015" : "Public Global Stellar Network ; September 2015";
    if (typeof provider.getNetwork === "function") {
      const n = await provider.getNetwork();
      if (n?.error) throw new Error(String(n.error.message || n.error));
      const pass = typeof n === "object" && n ? n.networkPassphrase : undefined;
      const name = typeof n === "string" ? n : n?.network;
      if (pass ? pass !== expected : !name || !(network === "testnet" ? /^TESTNET$/i.test(name) : /^(PUBLIC|MAINNET)$/i.test(name))) {
        throw new Error("Switch Freighter to Stellar " + (network === "testnet" ? "Testnet" : "Mainnet") + " before swapping.");
      }
    } else {
      throw new Error("Could not verify the network selected in Freighter.");
    }
  }
  if (chain === "base") {
    const id = await provider.request({ method: "eth_chainId" });
    if (typeof id !== "string" || Number.parseInt(id, 16) !== 8453) {
      throw new Error("Switch your wallet to Base Mainnet before swapping.");
    }
  }
}

export function validHash(chain: ChainId, hash: unknown): hash is string {
  if (typeof hash !== "string") return false;
  if (chain === "solana") {
    try { return fromBase58(hash).length === 64; } catch { return false; }
  }
  if (chain === "stellar") return /^[0-9a-f]{64}$/.test(hash);
  return /^0x[0-9a-fA-F]{64}$/.test(hash);
}

export function explorerUrl(chain: ChainId, network: string, hash: string): string | null {
  if (!validHash(chain, hash)) return null;
  if (chain === "solana") return "https://solscan.io/tx/" + hash;
  if (chain === "stellar") return "https://stellar.expert/explorer/" + (network === "testnet" ? "testnet" : "public") + "/tx/" + hash;
  return "https://basescan.org/tx/" + hash;
}

export async function pollStatus(chain: ChainId, network: string, txHash: string, attempts = 30): Promise<"confirmed" | "failed" | "pending"> {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await api<{ status: string }>("/api/swap/status", { chain, network, txHash });
      if (r.status === "confirmed" || r.status === "failed") return r.status;
    } catch { /* Keep polling; a status lookup failure does not mean the transaction failed. */ }
    if (i < attempts - 1) await new Promise((r) => window.setTimeout(r, 2000));
  }
  return "pending";
}

export async function signAndSubmit(built: BuiltSwap, provider: WalletProvider, update: Update): Promise<Submission> {
  if (Date.now() >= built.expiresAt) throw new ApiError("transaction_expired");
  await assertWallet(built.chain, provider, built.userPublicKey, built.network);

  if (built.chain === "solana") {
    if (built.network !== "mainnet" || !built.swapTransaction) throw new Error("Invalid Solana swap response.");
    const unsigned = built.swapTransaction;
    verifySolanaSwapTransaction(unsigned, {
      userPublicKey: built.userPublicKey,
      inputMint: built.quoteSummary.fromToken.address,
      outputMint: built.quoteSummary.toToken.address,
      inAmount: built.quoteSummary.amountInFormatted,
      minOutAmount: built.quoteSummary.minOutAmount,
      platformFeeBps: built.platformFeeBps ?? 0,
      feeAccount: built.feeAccount ?? null,
    });
    const tx = solanaTransaction(unsigned);
    update("Confirm the swap in your Solana wallet…");

    const standard = findStandard(provider);
    const account = standard?.accounts?.find((a: any) => a.address === built.userPublicKey);
    const sendFeature = standard?.features?.["solana:signAndSendTransaction"];
    const signFeature = standard?.features?.["solana:signTransaction"];
    const supports = (f: any) => f && (!Array.isArray(f.supportedTransactionVersions) || f.supportedTransactionVersions.includes(tx.version));

    let signed: Uint8Array | null = null;
    // Prefer direct wallet submission. Only use fallback when direct submission is unsupported.
    if (account && supports(sendFeature)) {
      const [out] = await sendFeature.signAndSendTransaction({
        account, transaction: fromBase64(unsigned), chain: "solana:mainnet",
        options: { preflightCommitment: "confirmed" },
      });
      const sig = out?.signature;
      const hash = sig instanceof Uint8Array ? toBase58(sig) : sig;
      if (!validHash("solana", hash)) throw new Error("The wallet did not return a valid transaction signature. Check your wallet history before retrying.");
      return { txHash: hash, status: "submitted" };
    }
    if (typeof provider.signAndSendTransaction === "function") {
      const out = await provider.signAndSendTransaction(tx, { preflightCommitment: "confirmed", skipPreflight: false });
      const hash = typeof out === "string" ? out : out?.signature;
      if (!validHash("solana", hash)) throw new Error("The wallet did not return a valid transaction signature. Check your wallet history before retrying.");
      return { txHash: hash, status: "submitted" };
    }
    if (account && supports(signFeature)) {
      const [out] = await signFeature.signTransaction({ account, transaction: fromBase64(unsigned), chain: "solana:mainnet" });
      signed = signedSolanaBytes(out, unsigned);
    } else if (typeof provider.signTransaction === "function") {
      signed = signedSolanaBytes(await provider.signTransaction(tx), unsigned);
    } else {
      throw new Error("This Solana wallet does not support transaction signing.");
    }
    update("Submitting the signed transaction to Solana…");
    const r = await api<{ txHash: string; status: string }>("/api/swap/broadcast", {
      chain: "solana", network: "mainnet", signedTransaction: toBase64(signed), broadcastReceipt: built.broadcastReceipt,
    });
    if (!validHash("solana", r.txHash)) throw new Error("The server did not return a valid transaction signature.");
    return { txHash: r.txHash, status: "submitted" };
  }

  if (built.chain === "stellar") {
    const expected = built.network === "testnet" ? "Test SDF Network ; September 2015" : "Public Global Stellar Network ; September 2015";
    if (!built.unsignedXdr || built.networkPassphrase !== expected) throw new Error("Invalid Stellar swap response.");
    const parseStellarAssetRef = (t: { symbol: string; address: string }) => {
      if (t.address === "native" || t.symbol === "XLM") return { code: "XLM", isNative: true };
      const parts = t.address.split(":");
      return parts.length === 2 ? { code: parts[0], issuer: parts[1] } : { code: t.symbol, issuer: t.address };
    };
    verifyStellarSwapTransaction(built.unsignedXdr, {
      userPublicKey: built.userPublicKey,
      sendAsset: parseStellarAssetRef(built.quoteSummary.fromToken),
      destAsset: parseStellarAssetRef(built.quoteSummary.toToken),
      sendAmount: built.quoteSummary.amountInFormatted,
      minDestAmount: built.destMin ?? built.quoteSummary.minOutAmountFormatted,
    });
    if (typeof provider.signTransaction !== "function") throw new Error("Freighter transaction signing is not available.");
    update("Confirm the swap in Freighter…");
    const out = await provider.signTransaction(built.unsignedXdr, { networkPassphrase: expected, address: built.userPublicKey });
    if (out?.error) throw new Error(typeof out.error === "string" ? out.error : String(out.error.message || "Freighter signing failed."));
    const signed = typeof out === "string" ? out : out?.signedTxXdr;
    if (typeof signed !== "string" || !signed) throw new Error("Freighter did not return a signed transaction.");
    update("Submitting the signed transaction to Stellar…");
    const r = await api<{ txHash: string; status: string }>("/api/swap/broadcast", {
      chain: "stellar", network: built.network, signedTransaction: signed, broadcastReceipt: built.broadcastReceipt,
    });
    if (!validHash("stellar", r.txHash)) throw new Error("The server did not return a valid transaction hash.");
    return { txHash: r.txHash, status: r.status === "confirmed" ? "confirmed" : "submitted" };
  }

  const tx = built.transaction;
  const router = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
  if (!tx || tx.chainId !== 8453 || tx.to.toLowerCase() !== router || tx.from.toLowerCase() !== built.userPublicKey.toLowerCase()) {
    throw new Error("Invalid Base swap transaction.");
  }
  update("Confirm the swap in your Base wallet…");
  const hash = await provider.request({
    method: "eth_sendTransaction",
    params: [{ from: tx.from, to: tx.to, data: tx.data, value: tx.value, chainId: "0x2105" }],
  });
  if (!validHash("base", hash)) throw new Error("The wallet did not return a valid transaction hash. Check your wallet history before retrying.");
  return { txHash: hash, status: "submitted" };
}
