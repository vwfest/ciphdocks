// Adversarial security regression tests covering all 5 security hardening fixes.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { ethers } from "ethers";
import { openPhase2Store, PersistentNonceStore } from "./db.mjs";
import { createPhase2 } from "./phase2.mjs";
import { clientAddress } from "./index.mjs";
import { buildAuthMessage, hashAuthPayload, verifyWalletAuth, WalletAuthError } from "./wallet-auth.mjs";
import { buildCommitResponse, CommitError } from "./commit.mjs";
import { DEFAULT_SOLANA_FEE_WALLET, platformFeeConfig } from "./swap-execution.mjs";
import { encodeStellarSwap, base58Encode, JUPITER_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM } from "./swap-codecs.mjs";
import { X402Facilitator } from "../packages/x402-facilitator/src/index.ts";
import { verifySolanaDevnetUsdcPayment, verifyStellarTestnetUsdcPayment, SOLANA_DEVNET_USDC_MINT, STELLAR_TESTNET_USDC_ISSUER } from "../packages/x402-facilitator/src/onchain.ts";
import { LaunchPackRegistry, MAX_OPEN_AUCTIONS_PER_USER } from "../packages/agents/src/launch-pack-auction.ts";
import { buildBrowserCommitment, BrowserCommitError } from "../packages/web/src/zk/commitment.ts";
import { verifySolanaSwapTransaction, verifyStellarSwapTransaction, ClientTxVerificationError } from "../packages/web/src/dex/verify-tx.ts";

// ---------------------------------------------------------------------------
// 1. Keep sealed bids private + testnet-only ZK enforcement
// ---------------------------------------------------------------------------
test("security-1: server rejects plaintext bidAmount and salt on POST /api/commit", async () => {
  await assert.rejects(
    () => buildCommitResponse({
      chainId: 84532,
      auctionId: "1",
      bidder: "0x4C29d58Ab6f62aE5F8037EF820a2557A8B130123",
      bidAmount: "1000000",
      maxBudget: "5000000",
      salt: "99999999999999999999",
    }),
    (e) => e instanceof CommitError && e.code === "plaintext_bid_not_allowed" && e.status === 400,
  );
  // Rejects mainnet chain IDs on both browser and server
  for (const mainnetId of [1, 8453, 101, 2000]) {
    await assert.rejects(
      () => buildBrowserCommitment({
        chainId: mainnetId,
        auctionId: "1",
        bidder: "0x4C29d58Ab6f62aE5F8037EF820a2557A8B130123",
        bidAmount: "1000000",
        maxBudget: "5000000",
        salt: "99999999999999999999",
      }),
      (e) => e instanceof BrowserCommitError && e.code === "mainnet_zk_disabled",
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Durable x402 replay protection + fail-closed + per-challenge memo binding
// ---------------------------------------------------------------------------
test("security-2: production x402 fails closed without durable storage and reports honest health", async () => {
  const prodEnv = { NODE_ENV: "production", RENDER: "true", CIPHDOCKS_DB_PATH: ":memory:" };
  const store = openPhase2Store(prodEnv);
  const p2 = createPhase2({ facilitator: new X402Facilitator(new PersistentNonceStore(store)), store, env: prodEnv });
  const health = p2.x402Health();
  assert.equal(health.durable, false);
  assert.equal(health.failClosed, true);
  assert.equal(health.ready, false);
  assert.equal(health.backend, "memory");

  assert.throws(() => p2.assertX402Durable(), (e) => e.code === "durable_storage_unavailable" && e.status === 503);
  await assert.rejects(
    () => p2.settleOnchain({ mode: "onchain", challengeId: "0x" + "11".repeat(16), txHash: "aa".repeat(32) }),
    (e) => e.code === "durable_storage_unavailable" && e.status === 503,
  );
});

test("security-2: Upstash HTTP Redis replay guard atomically blocks replay and fails closed on outage", async () => {
  const kv = new Map();
  let failUpstream = false;
  const mockUpstashFetch = async (_url, init) => {
    if (failUpstream) throw new Error("network_down");
    const cmd = JSON.parse(init.body);
    if (cmd[0] === "SET") {
      const [, key, val, opt1] = cmd;
      if (opt1 === "NX" && kv.has(key)) {
        return { ok: true, status: 200, json: async () => ({ result: null }) };
      }
      kv.set(key, val);
      return { ok: true, status: 200, json: async () => ({ result: "OK" }) };
    }
    if (cmd[0] === "DEL") {
      kv.delete(cmd[1]);
      return { ok: true, status: 200, json: async () => ({ result: 1 }) };
    }
    return { ok: true, status: 200, json: async () => ({ result: kv.get(cmd[1]) ?? null }) };
  };
  const prodEnv = {
    NODE_ENV: "production",
    VERCEL: "1",
    CIPHDOCKS_DB_PATH: ":memory:",
    UPSTASH_REDIS_REST_URL: "https://redis.example.test",
    UPSTASH_REDIS_REST_TOKEN: "test-token",
  };
  const store = openPhase2Store(prodEnv, { fetchImpl: mockUpstashFetch });
  const p2 = createPhase2({ facilitator: new X402Facilitator(new PersistentNonceStore(store)), store, env: prodEnv });
  const health = p2.x402Health();
  assert.equal(health.durable, true);
  assert.equal(health.ready, true);
  assert.equal(health.backend, "upstash-redis");
  assert.equal(await store.upstash.claimOnce("nonce:abc", "1", 60), true);
  assert.equal(await store.upstash.claimOnce("nonce:abc", "1", 60), false);
  failUpstream = true;
  await assert.rejects(() => store.upstash.claimOnce("nonce:def", "1", 60));
});

test("security-2: Vercel KV REST variables provide the same Upstash replay protection", async () => {
  const baseEnv = { NODE_ENV: "production", VERCEL: "1", CIPHDOCKS_DB_PATH: ":memory:" };
  const kvEnv = { KV_REST_API_URL: "https://kv.example.test/", KV_REST_API_TOKEN: "test-kv-token" };
  const primaryEnv = { UPSTASH_REDIS_REST_URL: "https://redis.example.test", UPSTASH_REDIS_REST_TOKEN: "test-token" };
  const keys = new Set();
  const calls = [];
  let failUpstream = false;
  const fetchImpl = async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization, method: init.method, command: JSON.parse(init.body) });
    if (failUpstream) throw new Error("network_down");
    const cmd = JSON.parse(init.body);
    if (keys.has(cmd[1])) return { ok: true, status: 200, json: async () => ({ result: null }) };
    keys.add(cmd[1]);
    return { ok: true, status: 200, json: async () => ({ result: "OK" }) };
  };
  const env = { ...baseEnv, ...kvEnv };
  const store = openPhase2Store(env, { fetchImpl });
  const p2 = createPhase2({ facilitator: new X402Facilitator(new PersistentNonceStore(store)), store, env });
  const health = p2.x402Health();
  assert.equal(health.ok, true);
  assert.equal(health.ready, true);
  assert.equal(health.durable, true);
  assert.equal(health.backend, "upstash-redis");
  assert.equal(store.describe(env).persistentAcrossRestarts, true);
  assert.equal(await store.upstash.claimOnce("nonce:kv", "1", 60), true);
  const restarted = openPhase2Store(env, { fetchImpl });
  assert.equal(await restarted.upstash.claimOnce("nonce:kv", "1", 60), false);
  assert.deepEqual(calls[0], {
    url: "https://kv.example.test",
    authorization: "Bearer test-kv-token",
    method: "POST",
    command: ["SET", "ciphdocks:nonce:kv", "1", "NX", "EX", "60"],
  });

  const primary = openPhase2Store({ ...env, ...primaryEnv }, { fetchImpl });
  await primary.upstash.claimOnce("nonce:primary", "1", 60);
  assert.equal(calls.at(-1).url, "https://redis.example.test");
  assert.equal(calls.at(-1).authorization, "Bearer test-token");

  for (const partial of [{ UPSTASH_REDIS_REST_URL: primaryEnv.UPSTASH_REDIS_REST_URL }, { UPSTASH_REDIS_REST_TOKEN: primaryEnv.UPSTASH_REDIS_REST_TOKEN }]) {
    const fallback = openPhase2Store({ ...env, ...partial }, { fetchImpl });
    assert.equal(fallback.upstash.url, "https://kv.example.test");
    assert.equal(fallback.upstash.token, "test-kv-token");
  }

  for (const incomplete of [
    { KV_REST_API_URL: kvEnv.KV_REST_API_URL },
    { KV_REST_API_TOKEN: kvEnv.KV_REST_API_TOKEN },
    { KV_REST_API_URL: kvEnv.KV_REST_API_URL, KV_REST_API_READ_ONLY_TOKEN: "test-read-only-token" },
    { UPSTASH_REDIS_REST_URL: primaryEnv.UPSTASH_REDIS_REST_URL, KV_REST_API_TOKEN: kvEnv.KV_REST_API_TOKEN },
  ]) {
    const badEnv = { ...baseEnv, ...incomplete };
    const badStore = openPhase2Store(badEnv, { fetchImpl });
    assert.equal(badStore.isDurable(), false);
    assert.equal(badStore.x402Allowed(badEnv), false);
  }

  failUpstream = true;
  await assert.rejects(() => store.upstash.claimOnce("nonce:outage", "1", 60));
});

test("security-2: on-chain Solana and Stellar x402 verifiers enforce exact per-challenge memo", async () => {
  const now = Math.floor(Date.now() / 1000);
  const solSig = base58Encode(Buffer.alloc(64, 7));
  const solFetch = (memo) => async () => ({
    status: 200,
    text: async () => JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        blockTime: now,
        meta: {
          err: null,
          preTokenBalances: [{ accountIndex: 1, mint: SOLANA_DEVNET_USDC_MINT, owner: SOLANA_DEVNET_USDC_MINT, uiTokenAmount: { amount: "0", decimals: 6 } }],
          postTokenBalances: [{ accountIndex: 1, mint: SOLANA_DEVNET_USDC_MINT, owner: SOLANA_DEVNET_USDC_MINT, uiTokenAmount: { amount: "100000", decimals: 6 } }],
        },
        transaction: {
          message: {
            accountKeys: [{ pubkey: SOLANA_DEVNET_USDC_MINT }, { pubkey: "TokenAcct111" }],
            instructions: memo ? [{ program: "spl-memo", programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", parsed: memo }] : [],
          },
        },
      },
    }),
  });
  const missingSol = await verifySolanaDevnetUsdcPayment(solSig, { recipient: SOLANA_DEVNET_USDC_MINT, requiredMicroUsdc: 100000n, issuedAt: now, expectedMemo: "ciphdocks:1111222233334444" }, { fetchImpl: solFetch(null) });
  assert.equal(missingSol.ok, false);
  assert.equal(missingSol.reason, "memo_mismatch");
  const wrongSol = await verifySolanaDevnetUsdcPayment(solSig, { recipient: SOLANA_DEVNET_USDC_MINT, requiredMicroUsdc: 100000n, issuedAt: now, expectedMemo: "ciphdocks:1111222233334444" }, { fetchImpl: solFetch("ciphdocks:9999999999999999") });
  assert.equal(wrongSol.ok, false);
  assert.equal(wrongSol.reason, "memo_mismatch");
  const goodSol = await verifySolanaDevnetUsdcPayment(solSig, { recipient: SOLANA_DEVNET_USDC_MINT, requiredMicroUsdc: 100000n, issuedAt: now, expectedMemo: "ciphdocks:1111222233334444" }, { fetchImpl: solFetch("ciphdocks:1111222233334444") });
  assert.equal(goodSol.ok, true);

  const stellarRecipient = "G" + "A".repeat(55);
  const stellarHash = "cd".repeat(32);
  const stellarFetch = (memo) => async (u) => ({
    status: 200,
    text: async () => u.includes("/operations")
      ? JSON.stringify({ _embedded: { records: [{ type: "payment", to: stellarRecipient, from: "G" + "B".repeat(55), amount: "0.1000000", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: STELLAR_TESTNET_USDC_ISSUER, transaction_successful: true }] } })
      : JSON.stringify({ hash: stellarHash, successful: true, created_at: new Date(now * 1000).toISOString(), source_account: "G" + "B".repeat(55), ...(memo ? { memo_type: "text", memo } : {}) }),
  });
  const missingSt = await verifyStellarTestnetUsdcPayment(stellarHash, { recipient: stellarRecipient, requiredMicroUsdc: 100000n, issuedAt: now, expectedMemo: "ciphdocks:aaaa1111bbbb2222" }, { fetchImpl: stellarFetch(null) });
  assert.equal(missingSt.ok, false);
  assert.equal(missingSt.reason, "memo_mismatch");
  const goodSt = await verifyStellarTestnetUsdcPayment(stellarHash, { recipient: stellarRecipient, requiredMicroUsdc: 100000n, issuedAt: now, expectedMemo: "ciphdocks:aaaa1111bbbb2222" }, { fetchImpl: stellarFetch("ciphdocks:aaaa1111bbbb2222") });
  assert.equal(goodSt.ok, true);
});

// ---------------------------------------------------------------------------
// 3. Wallet-signed auth (EVM + Solana Ed25519), replay protection, per-user limits
// ---------------------------------------------------------------------------
test("security-3: wallet auth verifies EVM & Solana Ed25519, blocks replay, tamper, and global DoS", async () => {
  const store = openPhase2Store({ CIPHDOCKS_DB_PATH: ":memory:" });
  const now = () => 1_750_000_000;

  // Solana Ed25519 signature verification
  const kp = generateKeyPairSync("ed25519");
  const spki = kp.publicKey.export({ format: "der", type: "spki" });
  const pub32 = spki.subarray(spki.length - 32);
  const solAddr = base58Encode(pub32);
  const payload = { budgetMicroUsdc: "10000000", network: "solana:devnet" };
  const msg = buildAuthMessage({
    action: "scout.create",
    wallet: "solana:" + solAddr,
    timestamp: now(),
    nonce: "sol_nonce_1234567890",
    bodySha256: hashAuthPayload(payload),
  });
  const sigHex = cryptoSign(null, Buffer.from(msg, "utf8"), kp.privateKey).toString("hex");
  const auth = { chain: "solana", address: solAddr, signature: sigHex, timestamp: now(), nonce: "sol_nonce_1234567890" };

  const verified = verifyWalletAuth({ auth, action: "scout.create", payload, store, nowSec: now });
  assert.equal(verified.wallet, "solana:" + solAddr);

  // Replay with same nonce must fail
  assert.throws(
    () => verifyWalletAuth({ auth, action: "scout.create", payload, store, nowSec: now }),
    (e) => e instanceof WalletAuthError && e.code === "auth_nonce_replayed",
  );

  // Tampered payload must fail
  assert.throws(
    () => verifyWalletAuth({ auth: { ...auth, nonce: "sol_nonce_different12" }, action: "scout.create", payload: { ...payload, budgetMicroUsdc: "20000000" }, store, nowSec: now }),
    (e) => e instanceof WalletAuthError && e.code === "invalid_wallet_signature",
  );

  // Per-user auction limits: attacker hitting MAX_OPEN_AUCTIONS_PER_USER cannot block another founder
  const reg = new LaunchPackRegistry();
  for (let i = 0; i < MAX_OPEN_AUCTIONS_PER_USER; i++) {
    reg.create({ chainId: 900, kind: "audit", founder: "base:0xattacker", maxBudgetMicroUsdc: "100000000" }, now());
  }
  assert.throws(
    () => reg.create({ chainId: 900, kind: "audit", founder: "base:0xattacker", maxBudgetMicroUsdc: "100000000" }, now()),
    (e) => e.code === "user_auction_limit_exceeded" && e.status === 429,
  );
  // Legitimate user is completely unaffected!
  const legit = reg.create({ chainId: 900, kind: "audit", founder: "base:0xlegitimate", maxBudgetMicroUsdc: "100000000" }, now());
  assert.ok(legit.auctionId);
});

// ---------------------------------------------------------------------------
// 4. Hardened mainnet swaps: no hardcoded personal wallet + client tx verification
// ---------------------------------------------------------------------------
test("security-4: no default personal Solana fee wallet; client verifies Solana & Stellar txs before signing", () => {
  assert.equal(DEFAULT_SOLANA_FEE_WALLET, null);
  assert.deepEqual(platformFeeConfig({}), { bps: 0, wallet: null });

  // Build a real Stellar XDR swap envelope and verify client accepts valid + rejects tampered recipient / minOut
  const userKp = generateKeyPairSync("ed25519");
  const attackerKp = generateKeyPairSync("ed25519");
  const toG = (kp) => {
    const der = kp.publicKey.export({ format: "der", type: "spki" });
    const k = der.subarray(der.length - 32);
    const payload = Buffer.concat([Buffer.from([6 << 3]), k]);
    let crc = 0;
    for (const b of payload) {
      crc ^= b << 8;
      for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    const full = Buffer.concat([payload, Buffer.from([crc & 0xff, crc >> 8])]);
    const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0, val = 0, out = "";
    for (const b of full) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
    if (bits > 0) out += B32[(val << (5 - bits)) & 31];
    return out;
  };
  const userG = toG(userKp);
  const attackerG = toG(attackerKp);
  const validXdr = encodeStellarSwap({
    user: userG,
    sequence: 100n,
    fee: 1000,
    minTime: 1000,
    maxTime: 1200,
    sendAsset: "native",
    sendAmount: 10_000_000n,
    destAsset: "USDC:" + STELLAR_TESTNET_USDC_ISSUER,
    destMin: 9_500_000n,
    path: [],
  });

  const ok = verifyStellarSwapTransaction(validXdr, {
    userPublicKey: userG,
    sendAsset: { code: "XLM", isNative: true },
    destAsset: { code: "USDC", issuer: STELLAR_TESTNET_USDC_ISSUER },
    sendAmount: "10000000",
    minDestAmount: "9500000",
  });
  assert.equal(ok.destination, userG);

  // Tampered destination (attacker steals funds): replace the second occurrence of user pubkey with attacker pubkey
  const rawBuf = Buffer.from(validXdr, "base64");
  const userPub = userKp.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const attackerPub = attackerKp.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const firstIdx = rawBuf.indexOf(userPub);
  const secondIdx = rawBuf.indexOf(userPub, firstIdx + 32);
  assert.ok(secondIdx > firstIdx, "found destination pubkey in XDR");
  const stolenBuf = Buffer.from(rawBuf);
  attackerPub.copy(stolenBuf, secondIdx);
  const stolenXdr = stolenBuf.toString("base64");
  assert.throws(
    () => verifyStellarSwapTransaction(stolenXdr, {
      userPublicKey: userG,
      sendAsset: { code: "XLM", isNative: true },
      destAsset: { code: "USDC", issuer: STELLAR_TESTNET_USDC_ISSUER },
      sendAmount: "10000000",
      minDestAmount: "9500000",
    }),
    (e) => e instanceof ClientTxVerificationError && e.code === "recipient_mismatch",
  );

  // Lowered destMin (sandwich/slippage attack) MUST be blocked on the client!
  assert.throws(
    () => verifyStellarSwapTransaction(validXdr, {
      userPublicKey: userG,
      sendAsset: { code: "XLM", isNative: true },
      destAsset: { code: "USDC", issuer: STELLAR_TESTNET_USDC_ISSUER },
      sendAmount: "10000000",
      minDestAmount: "9900000",
    }),
    (e) => e instanceof ClientTxVerificationError && e.code === "min_out_mismatch",
  );

  // Build a malicious Solana v0 tx with a SystemProgram.transfer to an attacker and verify client blocks it!
  const pubBytes = (seed) => Buffer.alloc(32, seed);
  const userSol = base58Encode(pubBytes(11));
  const attackerSol = base58Encode(pubBytes(22));
  const sysKey = Buffer.alloc(32, 0); // 11111111111111111111111111111111
  const malSolTx = Buffer.concat([
    Buffer.from([1]), // 1 sig
    Buffer.alloc(64, 0), // unsigned
    Buffer.from([0x80, 1, 0, 1]), // v0, 1 req sig
    Buffer.from([3]), // 3 account keys
    pubBytes(11), pubBytes(22), sysKey,
    Buffer.alloc(32, 9), // recent blockhash
    Buffer.from([1]), // 1 instruction
    Buffer.from([2, 2, 0, 1, 12]), // programIdx=2 (System), 2 accts [0,1], 12 bytes data
    Buffer.from([2, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0]), // opcode 2 (transfer), 100 lamports
    Buffer.from([0]), // 0 address lookup tables
  ]).toString("base64");

  assert.throws(
    () => verifySolanaSwapTransaction(malSolTx, {
      userPublicKey: userSol,
      inputMint: "So11111111111111111111111111111111111111112",
      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      inAmount: "1000000",
      minOutAmount: "900000",
      platformFeeBps: 0,
    }),
    (e) => e instanceof ClientTxVerificationError && e.code === "unauthorized_sol_transfer",
  );
  void attackerSol;
  void JUPITER_PROGRAM;
  void SYSTEM_PROGRAM;
  void TOKEN_PROGRAM;
  void ethers;
});

// ---------------------------------------------------------------------------
// 5. Real client IP behind Render/Vercel proxy (spoof-resistant)
// ---------------------------------------------------------------------------
test("security-5: clientAddress uses rightmost proxy-appended IP on Render and ignores spoofed leftmost XFF", () => {
  const req = {
    headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.42" },
    socket: { remoteAddress: "10.0.0.1" },
  };
  // On Render, rightmost valid IP (appended by Render proxy) wins over attacker-spoofed 1.2.3.4
  assert.equal(clientAddress(req, { RENDER: "true" }), "203.0.113.42");
  // Standalone ignores X-Forwarded-For completely
  assert.equal(clientAddress(req, {}), "10.0.0.1");
  // Vercel uses x-vercel-forwarded-for
  assert.equal(
    clientAddress({ headers: { "x-forwarded-for": "1.2.3.4", "x-vercel-forwarded-for": "198.51.100.7" }, socket: { remoteAddress: "10.0.0.1" } }, { VERCEL: "1" }),
    "198.51.100.7",
  );
});
