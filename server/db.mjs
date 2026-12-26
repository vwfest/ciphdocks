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

export class FileWalStore {
  constructor(filePath) {
    this.engine = "file-wal";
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

  describe() {
    if (this.vercelEphemeral) {
      return {
        engine: this.engine,
        engineDetail: "atomic file-backed write-ahead log",
        path: this.path,
        persistentAcrossRestarts: false,
        note: "Vercel temporary storage is ephemeral and is not shared across function instances; x402 and agent state resets when the instance is replaced.",
      };
    }
    return {
      engine: this.engine,
      engineDetail: "atomic file-backed write-ahead log (fsync per commit, checksummed records, atomic snapshot compaction)",
      path: this.path,
      persistentAcrossRestarts: this.durable,
      note:
        "Committed x402 and agent state (x402 challenges, nonces, on-chain tx hashes, Launch Packs, Scouts) is fsync'd and survives process restarts on the same filesystem. " +
        "Render's free tier has an ephemeral filesystem: data is lost on redeploys, restarts onto a new container, and spin-down/spin-up unless a persistent disk (with CIPHDOCKS_DB_PATH on it) or an external database is attached.",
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
  describe() {
    return {
      engine: "memory",
      engineDetail: "in-memory fallback",
      path: null,
      persistentAcrossRestarts: false,
      note: "No writable storage location was available (" + String(this.reason ?? "unknown") + "); x402 and agent state resets on restart.",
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

function tryOpen(p) {
  return new FileWalStore(p);
}

/**
 * Open the Phase 2 store. CIPHDOCKS_DB_PATH wins; otherwise ./data/ciphdocks.sqlite,
 * falling back to /tmp/ciphdocks.sqlite when the app directory is read-only, and
 * finally to non-persistent memory (reported honestly in health).
 */
export function openPhase2Store(env = process.env) {
  if (env.CIPHDOCKS_DB_PATH === ":memory:") return new MemoryStore("CIPHDOCKS_DB_PATH=:memory:");
  const candidates = [];
  if (env.CIPHDOCKS_DB_PATH) candidates.push(path.resolve(env.CIPHDOCKS_DB_PATH));
  else if (env.VERCEL === "1") candidates.push("/tmp/ciphdocks-state.wal.jsonl");
  else candidates.push(path.join(ROOT, "data", "ciphdocks.sqlite"));
  candidates.push(path.join("/tmp", "ciphdocks.sqlite"));
  let lastErr = null;
  for (const c of candidates) {
    try {
      const store = tryOpen(c);
      if (env.VERCEL === "1" && c.startsWith("/tmp/")) store.vercelEphemeral = true;
      return store;
    } catch (e) {
      lastErr = e && e.code ? e.code : String(e && e.message || e);
    }
  }
  return new MemoryStore(lastErr);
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
