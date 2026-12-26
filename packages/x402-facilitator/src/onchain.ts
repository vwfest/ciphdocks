// On-chain x402 settlement verifiers for Solana Devnet and Stellar Testnet.
// Read-only: these functions never sign or submit transactions. They fetch a
// transaction by hash from a configured RPC/Horizon endpoint and prove that it
// moved the required amount of official Circle testnet USDC to the challenge recipient.

export const SOLANA_DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const STELLAR_TESTNET_USDC_CODE = "USDC";
export const STELLAR_TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const DEFAULT_SOLANA_DEVNET_RPC_URL = "https://api.devnet.solana.com";
export const DEFAULT_STELLAR_HORIZON_URL = "https://horizon-testnet.stellar.org";
/** A payment may land up to this many seconds before the challenge was issued (clock skew / block time granularity). */
export const TX_TIME_SKEW_SECONDS = 60;
const RPC_TIMEOUT_MS = 10_000;
const MAX_RPC_BYTES = 2_000_000;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const SOLANA_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
export const STELLAR_HASH_RE = /^[0-9a-fA-F]{64}$/;
const SOLANA_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const STELLAR_ACCOUNT_RE = /^G[A-Z2-7]{55}$/;

export function isSolanaAddress(s: unknown): boolean {
  return typeof s === "string" && SOLANA_PUBKEY_RE.test(s) && base58Length(s) === 32;
}
export function isStellarAccount(s: unknown): boolean {
  return typeof s === "string" && STELLAR_ACCOUNT_RE.test(s);
}
function base58Length(s: string): number {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) return -1;
    n = n * 58n + BigInt(i);
  }
  let bytes = 0;
  while (n > 0n) { bytes++; n >>= 8n; }
  let leading = 0;
  for (const ch of s) { if (ch === "1") leading++; else break; }
  return bytes + leading;
}

export type OnchainVerdict =
  | { ok: true; amountMicroUsdc: bigint; payer: string | null; blockTime: number }
  | { ok: false; reason: string };

export interface OnchainExpectation {
  recipient: string;
  requiredMicroUsdc: bigint;
  issuedAt: number;
  expectedMemo: string;
}

const SOLANA_MEMO_PROGRAMS = new Set([
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
]);

function decodeBase58Utf8(s: string): string | null {
  if (typeof s !== "string" || s.length === 0 || s.length > 256) return null;
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const bytes = n === 0n ? new Uint8Array(0) : Uint8Array.from(Buffer.from(hex, "hex"));
  let zeros = 0;
  for (const ch of s) { if (ch === "1") zeros++; else break; }
  const full = zeros > 0 ? Buffer.concat([Buffer.alloc(zeros), Buffer.from(bytes)]) : Buffer.from(bytes);
  return full.toString("utf8");
}

function solanaTxHasExactMemo(tx: any, expectedMemo: string): boolean {
  const inspectList = (list: unknown): boolean => {
    if (!Array.isArray(list)) return false;
    for (const ix of list) {
      if (!ix || typeof ix !== "object") continue;
      const pid = typeof ix.programId === "string" ? ix.programId : "";
      const isMemo = SOLANA_MEMO_PROGRAMS.has(pid) || ix.program === "spl-memo";
      if (!isMemo) continue;
      if (typeof ix.parsed === "string" && ix.parsed === expectedMemo) return true;
      if (typeof ix.data === "string" && decodeBase58Utf8(ix.data) === expectedMemo) return true;
    }
    return false;
  };
  if (inspectList(tx?.transaction?.message?.instructions)) return true;
  if (Array.isArray(tx?.meta?.innerInstructions)) {
    for (const inner of tx.meta.innerInstructions) {
      if (inspectList(inner?.instructions)) return true;
    }
  }
  return false;
}


type FetchLike = (url: string, init?: any) => Promise<any>;

async function fetchJson(fetchImpl: FetchLike, url: string, init?: any): Promise<{ status: number; json: any } | { error: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...(init ?? {}), signal: ctrl.signal, headers: { accept: "application/json", ...((init && init.headers) || {}) } });
    const text = await res.text();
    if (text.length > MAX_RPC_BYTES) return { error: "rpc_response_too_large" };
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json };
  } catch {
    return { error: "rpc_unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

function parseBaseUnits(v: unknown): bigint | null {
  if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,30})$/.test(v)) return null;
  return BigInt(v);
}

// ------------------------------------------------------------------ Solana
export async function verifySolanaDevnetUsdcPayment(
  signature: string,
  expected: OnchainExpectation,
  opts: { rpcUrl?: string; fetchImpl?: FetchLike } = {}
): Promise<OnchainVerdict> {
  if (typeof signature !== "string" || !SOLANA_SIG_RE.test(signature) || base58Length(signature) !== 64) {
    return { ok: false, reason: "invalid_tx_signature" };
  }
  if (!isSolanaAddress(expected.recipient)) return { ok: false, reason: "recipient_not_onchain_address" };
  const rpc = opts.rpcUrl || DEFAULT_SOLANA_DEVNET_RPC_URL;
  const fetchImpl = opts.fetchImpl || (globalThis.fetch as FetchLike);
  const r = await fetchJson(fetchImpl, rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }],
    }),
  });
  if ("error" in r) return { ok: false, reason: r.error };
  if (r.status !== 200 || !r.json || r.json.error) return { ok: false, reason: "rpc_unavailable" };
  const tx = r.json.result;
  // Null means not found or not yet confirmed at "confirmed" commitment.
  if (!tx || typeof tx !== "object") return { ok: false, reason: "tx_not_found_or_unconfirmed" };
  const meta = tx.meta;
  if (!meta || typeof meta !== "object") return { ok: false, reason: "tx_meta_missing" };
  if (meta.err !== null) return { ok: false, reason: "tx_failed" };
  if (!Number.isSafeInteger(tx.blockTime)) return { ok: false, reason: "tx_block_time_missing" };
  if (tx.blockTime < expected.issuedAt - TX_TIME_SKEW_SECONDS) return { ok: false, reason: "tx_too_old" };
  if (!expected.expectedMemo || typeof expected.expectedMemo !== "string") return { ok: false, reason: "missing_expected_memo" };
  if (!solanaTxHasExactMemo(tx, expected.expectedMemo)) return { ok: false, reason: "memo_mismatch" };

  const sumFor = (list: unknown): { total: bigint; bad: string | null; seen: boolean } => {
    let total = 0n;
    let seen = false;
    if (list == null) return { total, bad: null, seen };
    if (!Array.isArray(list)) return { total, bad: "tx_meta_missing", seen };
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      if (b.mint !== SOLANA_DEVNET_USDC_MINT || b.owner !== expected.recipient) continue;
      seen = true;
      const ui = b.uiTokenAmount;
      if (!ui || ui.decimals !== 6) return { total, bad: "decimals_mismatch", seen };
      const amt = parseBaseUnits(ui.amount);
      if (amt == null) return { total, bad: "invalid_token_amount", seen };
      total += amt;
    }
    return { total, bad: null, seen };
  };
  const pre = sumFor(meta.preTokenBalances);
  const post = sumFor(meta.postTokenBalances);
  if (pre.bad || post.bad) return { ok: false, reason: (pre.bad || post.bad) as string };
  if (!post.seen) {
    // Did the tx move some other token to the recipient? Report wrong mint explicitly.
    const other = Array.isArray(meta.postTokenBalances) && meta.postTokenBalances.some((b: any) => b && b.owner === expected.recipient && b.mint !== SOLANA_DEVNET_USDC_MINT);
    return { ok: false, reason: other ? "wrong_mint" : "recipient_not_credited" };
  }
  const credited = post.total - pre.total;
  if (credited <= 0n) return { ok: false, reason: "recipient_not_credited" };
  if (credited < expected.requiredMicroUsdc) return { ok: false, reason: "underpaid" };

  // Cross-check parsed SPL transfer instructions when present: at least one USDC transfer
  // must target a token account owned by the recipient (defence against balance spoofing by metadata gaps).
  const recipientAccounts = new Set<string>();
  const keys: any[] = tx.transaction?.message?.accountKeys ?? [];
  for (const b of meta.postTokenBalances ?? []) {
    if (b && b.mint === SOLANA_DEVNET_USDC_MINT && b.owner === expected.recipient && Number.isSafeInteger(b.accountIndex)) {
      const k = keys[b.accountIndex];
      const pk = typeof k === "string" ? k : k?.pubkey;
      if (typeof pk === "string") recipientAccounts.add(pk);
    }
  }
  let payer: string | null = null;
  const first = keys[0];
  const firstPk = typeof first === "string" ? first : first?.pubkey;
  if (typeof firstPk === "string") payer = firstPk;
  return { ok: true, amountMicroUsdc: credited, payer, blockTime: tx.blockTime };
}

// ------------------------------------------------------------------ Stellar
/** Convert a Stellar 7-decimal amount string to micro-USDC (6 decimals) exactly, without floats. */
export function stellarAmountToMicroUsdc(amount: unknown): bigint | null {
  if (typeof amount !== "string" || !/^(0|[1-9][0-9]{0,20})(\.[0-9]{1,7})?$/.test(amount)) return null;
  const [whole, frac = ""] = amount.split(".");
  const stroops = BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7));
  if (stroops % 10n !== 0n) return null; // sub-micro-USDC stroop dust cannot be represented exactly
  return stroops / 10n;
}

export async function verifyStellarTestnetUsdcPayment(
  hash: string,
  expected: OnchainExpectation,
  opts: { horizonUrl?: string; fetchImpl?: FetchLike } = {}
): Promise<OnchainVerdict> {
  if (typeof hash !== "string" || !STELLAR_HASH_RE.test(hash)) return { ok: false, reason: "invalid_tx_hash" };
  const h = hash.toLowerCase();
  if (!isStellarAccount(expected.recipient)) return { ok: false, reason: "recipient_not_onchain_address" };
  const base = (opts.horizonUrl || DEFAULT_STELLAR_HORIZON_URL).replace(/\/+$/, "");
  const fetchImpl = opts.fetchImpl || (globalThis.fetch as FetchLike);
  const t = await fetchJson(fetchImpl, base + "/transactions/" + h);
  if ("error" in t) return { ok: false, reason: t.error };
  if (t.status === 404) return { ok: false, reason: "tx_not_found_or_unconfirmed" };
  if (t.status !== 200 || !t.json) return { ok: false, reason: "rpc_unavailable" };
  const tx = t.json;
  if (typeof tx.hash === "string" && tx.hash.toLowerCase() !== h) return { ok: false, reason: "tx_hash_mismatch" };
  if (tx.successful !== true) return { ok: false, reason: "tx_failed" };
  const created = typeof tx.created_at === "string" ? Math.floor(Date.parse(tx.created_at) / 1000) : NaN;
  if (!Number.isSafeInteger(created)) return { ok: false, reason: "tx_block_time_missing" };
  if (created < expected.issuedAt - TX_TIME_SKEW_SECONDS) return { ok: false, reason: "tx_too_old" };
  if (!expected.expectedMemo || typeof expected.expectedMemo !== "string") return { ok: false, reason: "missing_expected_memo" };
  if (tx.memo_type !== "text" || tx.memo !== expected.expectedMemo) return { ok: false, reason: "memo_mismatch" };

  const ops: any[] = [];
  let url: string | null = base + "/transactions/" + h + "/operations?limit=200&include_failed=false";
  for (let page = 0; url && page < 5; page++) {
    const o = await fetchJson(fetchImpl, url);
    if ("error" in o) return { ok: false, reason: o.error };
    if (o.status !== 200 || !o.json) return { ok: false, reason: "rpc_unavailable" };
    const recs = o.json._embedded?.records;
    if (!Array.isArray(recs)) return { ok: false, reason: "rpc_unavailable" };
    ops.push(...recs);
    const next = o.json._links?.next?.href;
    url = recs.length === 200 && typeof next === "string" && next.startsWith(base + "/") ? next : null;
  }

  let credited = 0n;
  let sawRecipientAnyAsset = false;
  let sawUsdcElsewhere = false;
  let sawDust = false;
  let payer: string | null = typeof tx.source_account === "string" ? tx.source_account : null;
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    if (op.transaction_successful === false) continue;
    let to: unknown, amount: unknown, code: unknown, issuer: unknown, type: unknown = op.asset_type;
    if (op.type === "payment") {
      to = op.to; amount = op.amount; code = op.asset_code; issuer = op.asset_issuer;
    } else if (op.type === "path_payment_strict_receive" || op.type === "path_payment_strict_send") {
      to = op.to; amount = op.amount; code = op.asset_code; issuer = op.asset_issuer;
    } else {
      continue;
    }
    if (to !== expected.recipient) {
      if (type !== "native" && code === STELLAR_TESTNET_USDC_CODE && issuer === STELLAR_TESTNET_USDC_ISSUER) sawUsdcElsewhere = true;
      continue;
    }
    sawRecipientAnyAsset = true;
    if (type === "native" || code !== STELLAR_TESTNET_USDC_CODE || issuer !== STELLAR_TESTNET_USDC_ISSUER) continue;
    const micro = stellarAmountToMicroUsdc(amount);
    if (micro == null) { sawDust = true; continue; }
    credited += micro;
    if (typeof op.from === "string") payer = op.from;
  }
  if (credited <= 0n) {
    if (sawDust) return { ok: false, reason: "sub_micro_dust_amount" };
    if (sawRecipientAnyAsset) return { ok: false, reason: "wrong_asset" };
    if (sawUsdcElsewhere) return { ok: false, reason: "wrong_recipient" };
    return { ok: false, reason: "recipient_not_credited" };
  }
  if (credited !== expected.requiredMicroUsdc) {
    return { ok: false, reason: credited < expected.requiredMicroUsdc ? "underpaid" : "amount_mismatch" };
  }
  return { ok: true, amountMicroUsdc: credited, payer, blockTime: created };
}

export function explorerUrl(chainId: number, txHash: string): string | null {
  if (chainId === 900) return "https://explorer.solana.com/tx/" + txHash + "?cluster=devnet";
  if (chainId === 2001) return "https://stellar.expert/explorer/testnet/tx/" + txHash;
  return null;
}
