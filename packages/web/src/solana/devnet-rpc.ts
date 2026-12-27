/** Browser-side resilience for the existing Solana Devnet JSON-RPC endpoint. */
export const DEVNET_RPC_CACHE_TTL_MS = 25_000;
const RETRY_DELAYS_MS = [500, 1200, 2500];
const MAX_RETRY_AFTER_MS = 5000;
const MAX_CACHE_ENTRIES = 100;

const READ_ONLY_METHODS = new Set([
  "getProgramAccounts",
  "getAccountInfo",
  "getMultipleAccounts",
  "getLatestBlockhash",
  "getMinimumBalanceForRentExemption",
  "getSignatureStatuses",
  "getBalance",
  "getTokenAccountBalance",
  "getTransaction",
  "getSlot",
  "getGenesisHash",
]);

const cache = new Map<string, { value: unknown; expiresAt: number }>();
const inflight = new Map<string, Promise<unknown>>();
let generation = 0;

export class DevnetRpcError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "DevnetRpcError";
    this.status = status;
  }
}

export function clearDevnetRpcCache(): void {
  generation++;
  cache.clear();
  inflight.clear();
}

function retryDelay(attempt: number, retryAfter: string | null): number {
  const base = RETRY_DELAYS_MS[attempt];
  let delay = base + Math.floor(Math.random() * 250);
  if (retryAfter !== null) {
    const value = retryAfter.trim();
    let requested = NaN;
    if (/^\d+(\.\d+)?$/.test(value)) {
      requested = Number(value) * 1000;
    } else if (value) {
      const date = Date.parse(value);
      if (Number.isFinite(date)) requested = Math.max(0, date - Date.now());
    }
    if (Number.isFinite(requested)) {
      delay = Math.max(delay, Math.min(requested, MAX_RETRY_AFTER_MS));
    }
  }
  return Math.min(delay, MAX_RETRY_AFTER_MS);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request<T>(method: string, body: string, rpcUrl: string, retryable: boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const canRetry = retryable && attempt < RETRY_DELAYS_MS.length;
    let res: Response;
    try {
      res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        cache: "no-store",
      });
    } catch (e) {
      if (canRetry && e instanceof TypeError) {
        await wait(retryDelay(attempt, null));
        continue;
      }
      throw e;
    }

    if (!res.ok) {
      const transient =
        res.status === 429 || (res.status >= 500 && res.status <= 599 && res.status !== 501);
      if (canRetry && transient) {
        const delay = retryDelay(attempt, res.headers?.get("Retry-After") ?? null);
        void res.body?.cancel().catch(() => {});
        await wait(delay);
        continue;
      }
      if (res.status === 429 && retryable) {
        throw new DevnetRpcError(
          "Solana Devnet RPC is temporarily busy (HTTP 429). Tap Refresh Devnet in a few seconds.",
          429,
        );
      }
      throw new DevnetRpcError(`Solana Devnet RPC error (HTTP ${res.status}).`, res.status);
    }

    const json = await res.json();
    if (json.error) {
      const msg = typeof json.error.message === "string" ? json.error.message : JSON.stringify(json.error);
      throw new Error(`Solana Devnet RPC: ${msg}`);
    }
    return json.result as T;
  }
}

export async function resilientDevnetRpc<T = any>(
  method: string,
  params: unknown[],
  rpcUrl: string,
  options: { cache?: boolean } = {},
): Promise<T> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const readOnly = READ_ONLY_METHODS.has(method);

  if (!readOnly) {
    // Never retry or cache writes: a failed response may still have broadcast a transaction.
    try {
      return await request<T>(method, body, rpcUrl, false);
    } finally {
      clearDevnetRpcCache();
    }
  }

  // Security-sensitive reads (transaction preflight, clock, blockhash, confirmation)
  // remain fresh unless the caller explicitly opts into display caching.
  if (!options.cache) return request<T>(method, body, rpcUrl, true);

  const key = JSON.stringify([rpcUrl, method, params]);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit) {
    if (hit.expiresAt > now) return structuredClone(hit.value) as T;
    cache.delete(key);
  }

  let pending = inflight.get(key) as Promise<T> | undefined;
  if (!pending) {
    const startedGeneration = generation;
    const current: Promise<T> = request<T>(method, body, rpcUrl, true)
      .then((value) => {
        if (startedGeneration === generation) {
          if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(key, { value, expiresAt: Date.now() + DEVNET_RPC_CACHE_TTL_MS });
        }
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === current) inflight.delete(key);
      });
    pending = current;
    inflight.set(key, current);
  }
  return structuredClone(await pending) as T;
}
