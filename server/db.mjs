// CiphDocks Phase 2 persistent storage.
//
// Engine: atomic file-backed write-ahead log ("file-wal").
// Why not node:sqlite? Render runs Node 22.14.0, where node:sqlite still emits an
// ExperimentalWarning on import. This store is dependency-free, bundles cleanly with
// esbuild (target node20) and gives the same durability guarantees we need:
//   * every committed transaction is appended to the WAL and fsync'd before it is
//     acknowledged (a crash can never lose an acknowledged settlement / nonce / tx hash)
//   * transactions are all-or-nothing: a partially written WAL record (torn write) is
//     detected by length + sha256 and discarded on recovery
//   * periodic atomic compaction (write tmp -> fsync -> rename -> fsync dir)
//   * cross-process exclusion via an exclusive lock directory; every transaction
//     refreshes from disk first, so concurrent writers cannot lose each other's commits
// All access goes through table/key methods (no query strings are ever built from input).
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const TABLES = [
  "meta",
  "x402_challenges",
  "x402_nonces",
  "x402_tx_hashes",
  "launch_pack_auctions",
  "launch_pack_commits",
  "launch_pack_reveals",
  "launch_pack_settlements",
  "launch_pack_refunds",
  "scouts",
  "scout_runs",
  "auth_nonces",
];

const SNAPSHOT_MAGIC = "CIPHDOCKS-SNAPSHOT-1";
const WAL_MAGIC = "CIPHDOCKS-WAL-1";
const COMPACT_WAL_BYTES = 512 * 1024;
const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 10_000;

function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function emptyState() {
  const s = {};
  for (const t of TABLES) s[t] = {};
  return s;
}

function assertTable(t) {
  if (!TABLES.includes(t)) throw new Error("unknown_table");
}

function assertKey(k) {
  if (typeof k !== "string" || k.length === 0 || k.length > 512) throw new Error("invalid_key");
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems do not support directory fsync; the rename itself is still atomic.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function encodeRecord(magic, obj) {
  const body = JSON.stringify(obj);
  return magic + " " + Buffer.byteLength(body) + " " + sha256(body) + "\n" + body + "\n";
}

/** Parse length+checksum framed records (byte-accurate); stop at the first torn/corrupt record. */
function parseRecords(buf, magic) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8").split(" ");
    if (header.length !== 3 || header[0] !== magic) break;
    const len = Number(header[1]);
    if (!Number.isSafeInteger(len) || len < 0) break;
    const bodyStart = nl + 1;
    if (bodyStart + len >= buf.length) break;
    if (buf[bodyStart + len] !== 0x0a) break;
    const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
    if (sha256(body) !== header[2]) break;
    try {
      out.push(JSON.parse(body));
    } catch {
      break;
    }
    pos = bodyStart + len + 1;
  }
  return { records: out, validBytes: pos };
}

function atomicWrite(file, data) {
  const tmp = file + ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex");
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

export function isProductionEnv(env = process.env) {
  if (env.NODE_ENV === "test") return false;
  return env.NODE_ENV === "production" || env.RENDER === "true" || env.VERCEL === "1";
}

/**
 * Distributed durable replay-protection client backed by Upstash HTTP Redis.
 * Uses atomic SET key value NX EX ttl so a nonce or on-chain tx hash can never
 * be replayed across serverless instances or container restarts.
 */
export class UpstashReplayGuard {
  constructor(url, token, fetchImpl) {
    this.url = String(url).replace(/\/+$/, "");
    this.token = String(token);
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
  }
  async command(args) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          authorization: "Bearer " + this.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(args),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error("upstash_http_" + res.status);
      const json = await res.json();
      if (json && json.error) throw new Error("upstash_" + String(json.error));
      return json ? json.result : null;
    } finally {
      clearTimeout(timer);
    }
  }
  /** Atomically claim a key once with TTL. Returns true if claimed, false if already present. */
  async claimOnce(key, value, ttlSeconds) {
    const ttl = Math.max(1, Math.floor(Number(ttlSeconds) || 3600));
    const res = await this.command(["SET", "ciphdocks:" + key, String(value), "NX", "EX", String(ttl)]);
    return res === "OK";
  }
  /** Set/update a key with TTL (used to promote a reservation to settled). */
  async set(key, value, ttlSeconds) {
    const ttl = Math.max(1, Math.floor(Number(ttlSeconds) || 3600));
    const res = await this.command(["SET", "ciphdocks:" + key, String(value), "EX", String(ttl)]);
    return res === "OK";
  }
  async get(key) {
    return await this.command(["GET", "ciphdocks:" + key]);
  }
  async del(key) {
    await this.command(["DEL", "ciphdocks:" + key]);
  }
}

export class FileWalStore {
  constructor(filePath, opts = {}) {
    this.engine = "file-wal";
    this.isPersistentDisk = Boolean(opts.persistentDisk);
    this.upstash = null;
    this.path = filePath;
    this.walPath = filePath + ".wal";
    this.lockDir = filePath + ".lock";
    this.state = emptyState();
    this.seq = 0;
    this.durable = true;
    this.lastError = null;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.withLock(() => {
      this.reload();
      // Prove the location is writable.
      const probe = filePath + ".probe-" + process.pid;
      fs.writeFileSync(probe, "ok");
      fs.unlinkSync(probe);
    });
  }

  withLock(fn) {
    const start = Date.now();
    for (;;) {
      try {
        fs.mkdirSync(this.lockDir);
        try {
          fs.writeFileSync(path.join(this.lockDir, "pid"), String(process.pid));
        } catch {}
        break;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        try {
          const st = fs.statSync(this.lockDir);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            fs.rmSync(this.lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {}
        if (Date.now() - start > LOCK_WAIT_MS) throw new Error("storage_lock_timeout");
        sleepMs(5);
      }
    }
    try {
      return fn();
    } finally {
      fs.rmSync(this.lockDir, { recursive: true, force: true });
    }
  }

  /** Load snapshot + replay WAL. Must be called under the lock. */
  reload() {
    const state = emptyState();
    let seq = 0;
    if (fs.existsSync(this.path)) {
      const recs = parseRecords(fs.readFileSync(this.path), SNAPSHOT_MAGIC).records;
      if (recs.length > 0) {
        const snap = recs[recs.length - 1];
        seq = Number(snap.seq) || 0;
        for (const t of TABLES) {
          if (snap.state && snap.state[t] && typeof snap.state[t] === "object") state[t] = snap.state[t];
        }
      }
    }
    if (fs.existsSync(this.walPath)) {
      const parsed = parseRecords(fs.readFileSync(this.walPath), WAL_MAGIC);
      const recs = parsed.records;
      // Drop a torn tail so the next append starts on a clean record boundary.
      const size = fs.statSync(this.walPath).size;
      if (parsed.validBytes < size) fs.truncateSync(this.walPath, parsed.validBytes);
      for (const r of recs) {
        if (!(Number(r.seq) > seq)) continue; // already folded into the snapshot
        applyOps(state, r.ops);
        seq = Number(r.seq);
      }
    }
    this.state = state;
    this.seq = seq;
  }

  /**
   * Run fn atomically. fn receives a transaction view; writes are buffered and
   * committed as one fsync'd WAL record. If fn throws, nothing is written.
   */
  transaction(fn) {
    return this.withLock(() => {
      this.reload();
      const ops = [];
      const tx = makeTxView(this.state, ops);
      const result = fn(tx);
      if (ops.length > 0) {
        const nextSeq = this.seq + 1;
        const rec = encodeRecord(WAL_MAGIC, { seq: nextSeq, ops });
        const fd = fs.openSync(this.walPath, "a", 0o600);
        try {
          fs.writeSync(fd, rec);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        applyOps(this.state, ops);
        this.seq = nextSeq;
        try {
          if (fs.statSync(this.walPath).size > COMPACT_WAL_BYTES) this.compact();
        } catch {}
      }
      return result;
    });
  }

  /** Read-only view refreshed from disk. */
  read(fn) {
    return this.withLock(() => {
      this.reload();
      return fn(makeTxView(this.state, null));
    });
  }

  compact() {
    atomicWrite(this.path, encodeRecord(SNAPSHOT_MAGIC, { seq: this.seq, state: this.state }));
    atomicWrite(this.walPath, "");
  }

  close() {
    try {
      this.withLock(() => {
        this.reload();
        this.compact();
      });
    } catch {}
  }

  isDurable() {
    return Boolean(this.upstash || (this.durable && this.isPersistentDisk));
  }
  x402Allowed(env = process.env) {
    if (this.isDurable()) return true;
    if (!isProductionEnv(env)) return true;
    return env.CIPHDOCKS_ALLOW_EPHEMERAL_STORAGE === "1";
  }
  backendName() {
    if (this.upstash) return "upstash-redis";
    if (this.durable && this.isPersistentDisk) return "persistent-disk";
    return "ephemeral-file";
  }
  describe(env = process.env) {
    const durable = this.isDurable();
    const backend = this.backendName();
    const ready = this.x402Allowed(env);
    if (this.upstash) {
      return {
        engine: "upstash-redis+file-wal",
        backend,
        durable: true,
        failClosed: true,
        ready: true,
        engineDetail: "Upstash HTTP Redis atomic replay guard (SET NX EX) with local WAL cache",
        path: this.path,
        persistentAcrossRestarts: true,
        note: "x402 nonces and settled on-chain tx hashes are atomically persisted in Upstash Redis across all instances and restarts.",
      };
    }
    if (durable) {
      return {
        engine: this.engine,
        backend,
        durable: true,
        failClosed: true,
        ready: true,
        engineDetail: "atomic file-backed write-ahead log on mounted persistent disk",
        path: this.path,
        persistentAcrossRestarts: true,
        note: "Committed x402 replay protection is fsync'd on an explicitly configured persistent disk (CIPHDOCKS_PERSISTENT_DB_PATH).",
      };
    }
    return {
      engine: this.engine,
      backend,
      durable: false,
      failClosed: true,
      ready,
      engineDetail: this.vercelEphemeral ? "ephemeral /tmp file-wal (non-durable)" : "ephemeral local file-wal (non-durable)",
      path: this.path,
      persistentAcrossRestarts: false,
      note: ready
        ? "Running with ephemeral local storage (dev/test mode). Production x402 settlement fails closed unless UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN or CIPHDOCKS_PERSISTENT_DB_PATH is configured."
        : "Durable x402 storage is NOT configured. Production x402 verify/settle is failing closed (503) until UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN or CIPHDOCKS_PERSISTENT_DB_PATH is set.",
    };
  }
}

/** Non-persistent fallback (used only if no writable location exists). */
export class MemoryStore {
  constructor(reason) {
    this.engine = "memory";
    this.path = null;
    this.state = emptyState();
    this.reason = reason;
    this.upstash = null;
  }
  isDurable() {
    return Boolean(this.upstash);
  }
  x402Allowed(env = process.env) {
    if (this.isDurable()) return true;
    if (!isProductionEnv(env)) return true;
    return env.CIPHDOCKS_ALLOW_EPHEMERAL_STORAGE === "1";
  }
  backendName() {
    return this.upstash ? "upstash-redis" : "memory";
  }
  transaction(fn) {
    const ops = [];
    const tx = makeTxView(this.state, ops);
    const result = fn(tx);
    applyOps(this.state, ops);
    return result;
  }
  read(fn) {
    return fn(makeTxView(this.state, null));
  }
  close() {}
  describe(env = process.env) {
    const durable = this.isDurable();
    const ready = this.x402Allowed(env);
    return {
      engine: this.upstash ? "upstash-redis+memory" : "memory",
      backend: this.backendName(),
      durable,
      failClosed: true,
      ready,
      engineDetail: this.upstash ? "Upstash HTTP Redis atomic replay guard" : "in-memory fallback (non-durable)",
      path: null,
      persistentAcrossRestarts: durable,
      note: durable
        ? "x402 replay protection is backed by Upstash Redis."
        : "In-memory storage is non-durable (" + String(this.reason ?? "unknown") + "). Production x402 settlement fails closed unless durable storage is configured.",
    };
  }
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function applyOps(state, ops) {
  for (const op of ops) {
    if (op.op === "put") state[op.t][op.k] = op.v;
    else if (op.op === "del") delete state[op.t][op.k];
  }
}

function makeTxView(state, ops) {
  // Overlay buffered ops on top of committed state for read-your-writes.
  const overlay = new Map();
  const keyOf = (t, k) => t + "\u0000" + k;
  const lookup = (t, k) => {
    const o = overlay.get(keyOf(t, k));
    if (o) return o.op === "del" ? undefined : o.v;
    return state[t][k];
  };
  const view = {
    get(t, k) {
      assertTable(t);
      assertKey(k);
      return clone(lookup(t, k));
    },
    has(t, k) {
      assertTable(t);
      assertKey(k);
      return lookup(t, k) !== undefined;
    },
    entries(t) {
      assertTable(t);
      const keys = new Set(Object.keys(state[t]));
      for (const o of overlay.values()) if (o.t === t) keys.add(o.k);
      const out = [];
      for (const k of keys) {
        const v = lookup(t, k);
        if (v !== undefined) out.push([k, clone(v)]);
      }
      return out;
    },
    count(t) {
      return view.entries(t).length;
    },
    put(t, k, v) {
      if (!ops) throw new Error("read_only_transaction");
      assertTable(t);
      assertKey(k);
      const copy = clone(v);
      const op = { op: "put", t, k, v: copy };
      ops.push(op);
      overlay.set(keyOf(t, k), op);
    },
    del(t, k) {
      if (!ops) throw new Error("read_only_transaction");
      assertTable(t);
      assertKey(k);
      const op = { op: "del", t, k };
      ops.push(op);
      overlay.set(keyOf(t, k), op);
    },
  };
  return view;
}

function tryOpen(p, opts) {
  return new FileWalStore(p, opts);
}

/**
 * Open the storage engine.
 * Durable production backends (in priority order):
 *   1. UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (distributed atomic SET NX EX)
 *      Fallback: KV_REST_API_URL + KV_REST_API_TOKEN (Vercel Upstash integration)
 *   2. CIPHDOCKS_PERSISTENT_DB_PATH (explicitly mounted persistent disk)
 *   3. CIPHDOCKS_DB_PATH with CIPHDOCKS_STORAGE_DURABLE=1
 * Otherwise opens ephemeral local/tmp storage (or memory), which fails closed for x402
 * in production unless CIPHDOCKS_ALLOW_EPHEMERAL_STORAGE=1.
 */
export function openPhase2Store(env = process.env, opts = {}) {
  // Use one complete credential pair; never mix credentials from different databases.
  // The Vercel KV fallback requires the read-write token for atomic replay protection.
  let upstash = null;
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    upstash = new UpstashReplayGuard(env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN, opts.fetchImpl);
  } else if (env.KV_REST_API_URL && env.KV_REST_API_TOKEN) {
    upstash = new UpstashReplayGuard(env.KV_REST_API_URL, env.KV_REST_API_TOKEN, opts.fetchImpl);
  }

  if (env.CIPHDOCKS_DB_PATH === ":memory:") {
    const m = new MemoryStore("CIPHDOCKS_DB_PATH=:memory:");
    m.upstash = upstash;
    return m;
  }

  const candidates = [];
  if (env.CIPHDOCKS_PERSISTENT_DB_PATH) {
    candidates.push({ file: path.resolve(env.CIPHDOCKS_PERSISTENT_DB_PATH), persistentDisk: true });
  } else if (env.CIPHDOCKS_DB_PATH) {
    candidates.push({ file: path.resolve(env.CIPHDOCKS_DB_PATH), persistentDisk: env.CIPHDOCKS_STORAGE_DURABLE === "1" });
  } else if (env.VERCEL === "1") {
    candidates.push({ file: "/tmp/ciphdocks-state.wal.jsonl", persistentDisk: false });
  } else {
    candidates.push({ file: path.join(ROOT, "data", "ciphdocks.sqlite"), persistentDisk: env.CIPHDOCKS_STORAGE_DURABLE === "1" });
  }
  candidates.push({ file: path.join("/tmp", "ciphdocks.sqlite"), persistentDisk: false });

  let lastErr = null;
  for (const c of candidates) {
    try {
      const store = tryOpen(c.file, { persistentDisk: c.persistentDisk });
      if (env.VERCEL === "1" && c.file.startsWith("/tmp/")) store.vercelEphemeral = true;
      store.upstash = upstash;
      return store;
    } catch (e) {
      lastErr = e && e.code ? e.code : String(e && e.message || e);
    }
  }
  const mem = new MemoryStore(lastErr);
  mem.upstash = upstash;
  return mem;
}

/**
 * Persistent single-use nonce registry backed by the Phase 2 store.
 * Same semantics as BoundedTtlNonceStore: expired entries are pruned, live entries
 * are never evicted, and a full registry fails closed.
 */
export class PersistentNonceStore {
  constructor(store, limit = 10_000, defaultTtlSeconds = 3660, clock) {
    this.store = store;
    this.limit = limit;
    this.defaultTtlSeconds = defaultTtlSeconds;
    this.clock = clock ?? (() => Math.floor(Date.now() / 1000));
  }
  has(key) {
    if (typeof key !== "string" || !key) return false;
    const now = this.clock();
    return this.store.read((tx) => {
      const e = tx.get("x402_nonces", key);
      return !!e && e.expiresAt > now;
    });
  }
  add(key, expiresAt) {
    if (typeof key !== "string" || !key) throw new Error("invalid_nonce_key");
    const now = this.clock();
    this.store.transaction((tx) => {
      let live = 0;
      for (const [k, e] of tx.entries("x402_nonces")) {
        if (e.expiresAt <= now) tx.del("x402_nonces", k);
        else live++;
      }
      const existing = tx.get("x402_nonces", key);
      if (!(existing && existing.expiresAt > now) && live >= this.limit) {
        const err = new Error("nonce_store_full");
        err.code = "nonce_store_full";
        throw err;
      }
      const exp = typeof expiresAt === "number" && Number.isFinite(expiresAt) ? Math.max(expiresAt, now + 1) : now + this.defaultTtlSeconds;
      tx.put("x402_nonces", key, { nonceKey: key, expiresAt: exp, txHash: existing?.txHash ?? null, settledAt: existing?.settledAt ?? now });
    });
  }
  size() {
    const now = this.clock();
    return this.store.read((tx) => tx.entries("x402_nonces").filter(([, e]) => e.expiresAt > now).length);
  }
}
