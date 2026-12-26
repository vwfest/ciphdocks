// Unit and adversarial regression tests for non-custodial swap execution.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Interface } from "ethers";
import {
  createSwapExecution, platformFeeConfig, DEFAULT_SOLANA_FEE_WALLET, BASE_ROUTER,
  MISSING_FEE_NOTE, UNSUPPORTED_FEE_NOTE, JUPITER_ERROR_MESSAGES, decodeBaseSwap,
} from "./swap-execution.mjs";
import {
  WSOL, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, JUPITER_PROGRAM, SYSTEM_PROGRAM,
  COMPUTE_BUDGET_PROGRAM, base58Encode, deriveAssociatedTokenAccount, parseSolanaTransaction,
  parseStellarSwap, stellarTransactionHash,
} from "./swap-codecs.mjs";
import { base58Decode, getSwapQuote, _clearQuoteCache, SwapError } from "./swap.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_TREASURY = "BPFLoaderUpgradeab1e11111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const CUSTOM = "Vote111111111111111111111111111111111111111";
const XLM_USER = "GBGQ23E7GY2DVVZHS7NSP5YPYGFNXVWN2MFMTYBJG2RDA3LW2DVSICWE";
const XLM_USDC = {
  mainnet: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};
const EVM = "0x4c29d58ab6f62ae5f8037ef820a2557a8b130123";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const BASE_ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ZERO = "0x0000000000000000000000000000000000000000";
const EXECUTOR = "0x8f10b468b06c6fd214b65f87778827f7d113f996";

function stellarEncode(raw) {
  const payload = Buffer.concat([Buffer.from([6 << 3]), raw]);
  let crc = 0;
  for (const b of payload) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  const all = Buffer.concat([payload, Buffer.from([crc & 255, crc >> 8])]);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0, out = "";
  for (const b of all) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}
function keypair() {
  // Ephemeral keys used only by tests to represent a user's wallet.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { raw, privateKey, solana: base58Encode(raw), stellar: stellarEncode(raw) };
}
const wallet = keypair();
const other = keypair();

function le64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }

function solanaTx(q, user, feeAccount, mutate = () => {}) {
  const wsol = deriveAssociatedTokenAccount(user, WSOL);
  const keys = [user, wsol, SYSTEM_PROGRAM, TOKEN_PROGRAM, JUPITER_PROGRAM, COMPUTE_BUDGET_PROGRAM];
  if (feeAccount) keys.push(feeAccount);
  const instructions = [];
  if (q.inputMint === WSOL) {
    instructions.push({ program: SYSTEM_PROGRAM, accounts: [0, 1], data: Buffer.concat([Buffer.from([2, 0, 0, 0]), le64(q.inAmount)]) });
    instructions.push({ program: TOKEN_PROGRAM, accounts: [1], data: Buffer.from([17]) });
  }
  const slip = Buffer.alloc(2); slip.writeUInt16LE(q.slippageBps);
  instructions.push({
    program: JUPITER_PROGRAM,
    accounts: [0, 1, ...(feeAccount ? [6] : [])],
    data: Buffer.concat([Buffer.from("e517cb977ae3ad2a", "hex"), Buffer.from([0, 0, 0, 0]), le64(q.inAmount), le64(q.outAmount), slip, Buffer.from([q.platformFee?.feeBps ?? 0])]),
  });
  if (q.inputMint === WSOL) instructions.push({ program: TOKEN_PROGRAM, accounts: [1, 0, 0], data: Buffer.from([9]) });
  instructions.unshift({ program: COMPUTE_BUDGET_PROGRAM, accounts: [], data: Buffer.from([2, 64, 13, 3, 0]) });
  const model = { keys, instructions };
  mutate(model);
  const parts = [Buffer.from([1]), Buffer.alloc(64), Buffer.from([128, 1, 0, 4, model.keys.length])];
  for (const k of model.keys) parts.push(Buffer.from(base58Decode(k)));
  parts.push(Buffer.alloc(32, 7), Buffer.from([model.instructions.length]));
  for (const ix of model.instructions) {
    parts.push(Buffer.from([model.keys.indexOf(ix.program), ix.accounts.length, ...ix.accounts, ix.data.length]), ix.data);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts).toString("base64");
}

const kyber = new Interface([
  "function swap((address callTarget,address approveTarget,bytes targetData,(address srcToken,address dstToken,address[] srcReceivers,uint256[] srcAmounts,address[] feeReceivers,uint256[] feeAmounts,address dstReceiver,uint256 amount,uint256 minReturnAmount,uint256 flags,bytes permit) desc,bytes clientData) execution)",
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function mock(options = {}) {
  const calls = [];
  const state = { feeExists: true, ...options };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    let body = null;
    if (init.body && init.headers?.["content-type"] === "application/json") body = JSON.parse(init.body);
    else if (init.body) body = String(init.body);
    calls.push({ url: u.toString(), host: u.hostname, body });

    if (u.hostname === "api.mainnet-beta.solana.com") {
      const { method, params } = body;
      const ok = (result) => json({ jsonrpc: "2.0", id: 1, result });
      if (method === "getAccountInfo") {
        const address = params[0];
        if (address === CUSTOM) {
          return ok({ value: { executable: false, owner: TOKEN_2022_PROGRAM, data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true, extensions: [] } } } } });
        }
        if (state.feeRpcError) return json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "unavailable" } });
        const owner = state.feeWallet || TEST_TREASURY;
        for (const [mint, program] of [[USDC, TOKEN_PROGRAM], [WSOL, TOKEN_PROGRAM], [CUSTOM, TOKEN_2022_PROGRAM]]) {
          if (address === deriveAssociatedTokenAccount(owner, mint, program)) {
            if (!state.feeExists) return ok({ value: null });
            return ok({ value: {
              executable: false, owner: state.feeProgram || program,
              data: { parsed: { type: "account", info: {
                mint: state.feeMint || mint, owner: state.feeOwner || owner, state: state.feeState || "initialized",
              } } },
            } });
          }
        }
        return ok({ value: null });
      }
      if (method === "getBalance") return ok({ value: state.lamports ?? 2_000_000_000 });
      if (method === "getTokenAccountsByOwner") {
        const mint = params[1].mint;
        return ok({ value: [{ account: { owner: mint === CUSTOM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM, data: { parsed: { info: {
          owner: params[0], mint, state: "initialized", tokenAmount: { amount: state.tokenBalance ?? "100000000" },
        } } } } }] });
      }
      if (method === "sendRawTransaction") {
        const tx = parseSolanaTransaction(params[0]);
        return ok(base58Encode(tx.signatures[0]));
      }
      if (method === "getSignatureStatuses") {
        return ok({ value: [state.chainStatus ?? { confirmationStatus: "confirmed", err: null }] });
      }
      throw new Error("unexpected rpc " + method);
    }

    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/quote") {
      if (state.jupiterDown) return json({ error: "down" }, 503);
      const fee = Number(u.searchParams.get("platformFeeBps") || 0);
      const out = 1_000_000n - BigInt(fee) * 100n;
      const slip = Number(u.searchParams.get("slippageBps"));
      const q = {
        inputMint: u.searchParams.get("inputMint"), outputMint: u.searchParams.get("outputMint"),
        inAmount: u.searchParams.get("amount"), outAmount: out.toString(),
        otherAmountThreshold: (out * BigInt(10000 - slip) / 10000n).toString(),
        swapMode: "ExactIn", slippageBps: slip,
        platformFee: fee ? { amount: String(fee * 100), feeBps: fee } : null,
        routePlan: [{ swapInfo: { label: "Test DEX" } }],
      };
      if (state.mutateQuote) state.mutateQuote(q);
      return json(q);
    }
    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/swap") {
      const s = {
        swapTransaction: solanaTx(body.quoteResponse, body.userPublicKey, body.feeAccount, state.mutateTx),
        lastValidBlockHeight: 123456,
        simulationError: state.simulationError ?? null,
      };
      if (state.mutateSwap) state.mutateSwap(s);
      return json(s);
    }

    if (u.hostname === "horizon.stellar.org" || u.hostname === "horizon-testnet.stellar.org") {
      const network = u.hostname.includes("testnet") ? "testnet" : "mainnet";
      const issuer = XLM_USDC[network];
      if (u.pathname === "/paths/strict-send") {
        const dest = u.searchParams.get("destination_assets");
        const source = u.searchParams.get("source_asset_type") === "native"
          ? { source_asset_type: "native" }
          : { source_asset_type: u.searchParams.get("source_asset_type"), source_asset_code: u.searchParams.get("source_asset_code"), source_asset_issuer: u.searchParams.get("source_asset_issuer") };
        const destination = dest === "native" ? { destination_asset_type: "native" }
          : { destination_asset_type: dest.split(":")[0].length <= 4 ? "credit_alphanum4" : "credit_alphanum12", destination_asset_code: dest.split(":")[0], destination_asset_issuer: dest.split(":")[1] };
        const record = {
          ...source, source_amount: u.searchParams.get("source_amount"), ...destination,
          destination_amount: "2.0000001", path: state.path ?? [],
        };
        if (state.mutatePath) state.mutatePath(record);
        return json({ _embedded: { records: state.noPath ? [] : [record] } });
      }
      if (u.pathname.startsWith("/accounts/")) {
        if (state.noAccount) return json({}, 404);
        const address = u.pathname.split("/").pop();
        const balances = [{ asset_type: "native", balance: state.xlm ?? "100.0000000", selling_liabilities: "0.0000000" }];
        if (!state.noTrust) balances.push({
          asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: issuer,
          balance: "50.0000000", limit: "1000.0000000", is_authorized: !state.unauthorized,
          selling_liabilities: "0.0000000", buying_liabilities: "0.0000000",
        });
        return json({ account_id: address, sequence: "1000", subentry_count: 1, balances, signers: [] });
      }
      if (u.pathname === "/transactions" && init.method === "POST") {
        const tx = parseStellarSwap(new URLSearchParams(body).get("tx"));
        const hash = stellarTransactionHash(tx, network).toString("hex");
        if (state.stellarFail) return json({ hash, extras: { result_codes: { transaction: "tx_failed", operations: ["op_under_dest_min"] } } }, 400);
        return json({ hash, successful: true });
      }
    }

    if (u.hostname === "aggregator-api.kyberswap.com") {
      if (state.baseDown) return json({}, 503);
      if (u.pathname.endsWith("/routes")) {
        const routeSummary = {
          tokenIn: u.searchParams.get("tokenIn"), tokenOut: u.searchParams.get("tokenOut"),
          amountIn: u.searchParams.get("amountIn"), amountOut: "2000000", routerAddress: BASE_ROUTER,
        };
        return json({ code: 0, data: { routeSummary, routerAddress: state.baseRouter || BASE_ROUTER } });
      }
      if (u.pathname.endsWith("/route/build")) {
        const r = body.routeSummary;
        const desc = {
          srcToken: r.tokenIn, dstToken: r.tokenOut,
          srcReceivers: r.tokenIn === BASE_ETH ? [] : [EXECUTOR],
          srcAmounts: r.tokenIn === BASE_ETH ? [] : [r.amountIn],
          feeReceivers: [], feeAmounts: [], dstReceiver: body.recipient,
          amount: r.amountIn, minReturnAmount: BigInt(r.amountOut) * BigInt(10000 - body.slippageTolerance) / 10000n,
          flags: 512, permit: "0x",
        };
        if (state.mutateBase) state.mutateBase(desc);
        const data = kyber.encodeFunctionData("swap", [[EXECUTOR, ZERO, "0x", desc, "0x"]]);
        return json({ code: 0, data: {
          amountIn: r.amountIn, amountOut: r.amountOut, data, routerAddress: BASE_ROUTER,
          transactionValue: state.baseValue ?? (r.tokenIn === BASE_ETH ? r.amountIn : "0"),
        } });
      }
    }
    if (u.hostname === "mainnet.base.org") {
      let result;
      if (body.method === "eth_getBalance") result = state.eth ?? "0xde0b6b3a7640000";
      else if (body.method === "eth_call") {
        result = body.params[0].data.startsWith("0x70a08231") ? "0x" + (100_000_000n).toString(16) : (state.allowance ?? "0x0");
      }
      return json({ jsonrpc: "2.0", id: 1, result });
    }
    throw new Error("unexpected upstream " + u.toString());
  };
  return { fetchImpl, calls, state };
}

const sol = (extra = {}) => ({ chain: "solana", userPublicKey: wallet.solana, fromToken: "SOL", toToken: "USDC", amount: "0.01", slippageBps: 50, ...extra });
const stellar = (extra = {}) => ({ chain: "stellar", network: "testnet", userPublicKey: XLM_USER, fromToken: "XLM", toToken: "USDC-TESTNET", amount: "1", slippageBps: 50, ...extra });
const base = (extra = {}) => ({ chain: "base", userPublicKey: EVM, fromToken: "ETH", toToken: "USDC", amount: "0.01", slippageBps: 50, ...extra });

function setup(options = {}, env = { CIPHDOCKS_SOLANA_FEE_RECIPIENT: TEST_TREASURY }) {
  const m = mock(options);
  let time = Date.now();
  const engine = createSwapExecution({ fetchImpl: m.fetchImpl, env, now: () => time });
  return { ...m, engine, advance: (ms) => { time += ms; } };
}
async function rejects(promise, status, code) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof SwapError, "unexpected error: " + e);
    if (status !== undefined) assert.equal(e.status, status, e.code);
    if (code !== undefined) assert.equal(e.code, code);
    return true;
  });
}

test("ATA derivation matches known Solana mainnet addresses and separates Token-2022", () => {
  assert.equal(DEFAULT_SOLANA_FEE_WALLET, null);
  assert.equal(platformFeeConfig({}).bps, 0);
  assert.equal(platformFeeConfig({}).wallet, null);
  const ataUsdc = deriveAssociatedTokenAccount(TEST_TREASURY, USDC);
  assert.equal(typeof ataUsdc, "string");
  assert.notEqual(deriveAssociatedTokenAccount(TEST_TREASURY, CUSTOM, TOKEN_2022_PROGRAM), deriveAssociatedTokenAccount(TEST_TREASURY, CUSTOM));
  assert.throws(() => deriveAssociatedTokenAccount("bad", USDC));
  assert.throws(() => deriveAssociatedTokenAccount(wallet.solana, USDC, SYSTEM_PROGRAM));
});

test("Solana builds an unsigned Jupiter transaction with the configured 0.25% fee", async () => {
  const t = setup();
  const r = await t.engine.build(sol());
  assert.equal(r.chain, "solana");
  assert.equal(r.network, "mainnet");
  assert.equal(r.executionMode, "wallet_sign");
  assert.equal(r.platformFeeBps, 25);
  assert.equal(r.platformFeeApplied, true);
  assert.equal(r.feeRecipient, TEST_TREASURY);
  assert.equal(r.feeAccount, deriveAssociatedTokenAccount(TEST_TREASURY, USDC));
  assert.equal(r.explorerBaseUrl, "https://solscan.io/tx/");
  assert.equal(r.lastValidBlockHeight, 123456);
  const tx = parseSolanaTransaction(r.swapTransaction);
  assert.equal(tx.version, 0);
  assert.equal(tx.keys[0], wallet.solana);
  assert.ok(tx.signatures[0].every((b) => b === 0));
  const quote = t.calls.find((c) => c.url.includes("/swap/v1/quote"));
  assert.equal(new URL(quote.url).searchParams.get("platformFeeBps"), "25");
  const swap = t.calls.find((c) => c.url.endsWith("/swap/v1/swap")).body;
  assert.equal(swap.userPublicKey, wallet.solana);
  assert.equal(swap.wrapAndUnwrapSol, true);
  assert.equal(swap.dynamicComputeUnitLimit, true);
  assert.equal(swap.prioritizationFeeLamports, "auto");
  assert.equal(swap.feeAccount, r.feeAccount);
  assert.equal(r.txHash, undefined);
});

test("missing fee ATA omits Jupiter fee parameters and reports 0%", async () => {
  const t = setup({ feeExists: false });
  const r = await t.engine.build(sol());
  assert.equal(r.platformFeeBps, 0);
  assert.equal(r.platformFeeApplied, false);
  assert.equal(r.feeAccount, null);
  assert.equal(r.feeNote, MISSING_FEE_NOTE);
  assert.equal(new URL(t.calls.find((c) => c.url.includes("/quote?")).url).searchParams.has("platformFeeBps"), false);
  assert.equal(Object.hasOwn(t.calls.find((c) => c.url.endsWith("/swap/v1/swap")).body, "feeAccount"), false);
});

test("frozen, mismatched, or unverifiable fee accounts never receive a platform fee", async () => {
  for (const options of [
    { feeState: "frozen" }, { feeOwner: other.solana }, { feeMint: WSOL },
    { feeProgram: TOKEN_2022_PROGRAM }, { feeRpcError: true },
  ]) {
    const r = await setup(options).engine.build(sol());
    assert.equal(r.platformFeeApplied, false, JSON.stringify(options));
    assert.equal(r.platformFeeBps, 0);
  }
});

test("fee account checks are cached briefly and refreshed", async () => {
  const t = setup();
  const count = () => t.calls.filter((c) => c.body?.method === "getAccountInfo").length;
  await t.engine.build(sol());
  await t.engine.build(sol());
  assert.equal(count(), 1);
  t.state.feeExists = false;
  t.advance(16_000);
  const r = await t.engine.build(sol());
  assert.equal(count(), 2);
  assert.equal(r.platformFeeBps, 0);
});

test("server fee configuration is clamped and supports disabling fees", async () => {
  assert.equal(platformFeeConfig({ CIPHDOCKS_SOLANA_FEE_RECIPIENT: TEST_TREASURY }).bps, 25);
  assert.equal(platformFeeConfig({ CIPHDOCKS_SWAP_FEE_BPS: "500", CIPHDOCKS_SOLANA_FEE_RECIPIENT: TEST_TREASURY }).bps, 100);
  assert.equal(platformFeeConfig({ CIPHDOCKS_SWAP_FEE_BPS: "-5", CIPHDOCKS_SOLANA_FEE_RECIPIENT: TEST_TREASURY }).bps, 0);
  assert.throws(() => platformFeeConfig({ CIPHDOCKS_SWAP_FEE_BPS: "abc" }), (e) => e.code === "invalid_fee_configuration");
  assert.throws(() => platformFeeConfig({ CIPHDOCKS_SOLANA_FEE_WALLET: "bad" }), (e) => e.code === "invalid_fee_configuration");
  const disabled = setup({}, { CIPHDOCKS_SWAP_FEE_BPS: "0" });
  assert.equal((await disabled.engine.build(sol())).platformFeeBps, 0);
  const custom = setup({ feeWallet: other.solana }, { CIPHDOCKS_SWAP_FEE_BPS: "40", CIPHDOCKS_SOLANA_FEE_WALLET: other.solana });
  const r = await custom.engine.build(sol());
  assert.equal(r.platformFeeBps, 40);
  assert.equal(r.feeRecipient, other.solana);
});

test("reverse swaps use the output mint fee account and Token-2022 metadata is preserved", async () => {
  const reverse = await setup().engine.build(sol({ fromToken: "USDC", toToken: "SOL", amount: "1" }));
  assert.equal(reverse.feeAccount, deriveAssociatedTokenAccount(TEST_TREASURY, WSOL));
  const custom = await setup().engine.build(sol({ toToken: CUSTOM }));
  assert.equal(custom.feeAccount, null);
  assert.equal(custom.platformFeeBps, 0);
  assert.equal(custom.quoteSummary.toToken.decimals, 6);
});

test("invalid execution inputs are rejected before any upstream request", async () => {
  const cases = [
    null, [], {}, sol({ chain: "ethereum" }), sol({ chain: "__proto__" }),
    sol({ network: "devnet" }), sol({ network: null }),
    sol({ userPublicKey: "bad" }), sol({ userPublicKey: SYSTEM_PROGRAM }),
    sol({ fromToken: "bad" }), sol({ toToken: "https://evil.example" }),
    sol({ toToken: WSOL }), sol({ toToken: "USDC-DEVNET" }),
    ...["0", "-1", "1e3", "NaN", "", 1, null, "0.0000000001"].map((amount) => sol({ amount })),
    ...[0, -1, 501, 9999, 1.5, null, "", "abc", true].map((slippageBps) => sol({ slippageBps })),
    stellar({ userPublicKey: XLM_USER.slice(0, -1) + "A" }),
    stellar({ toToken: "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" }),
    stellar({ toToken: "native" }),
    base({ userPublicKey: ZERO }), base({ toToken: "WETH" }),
  ];
  for (const c of cases) {
    const t = setup();
    await rejects(t.engine.build(c), 400);
    assert.equal(t.calls.length, 0, JSON.stringify(c));
  }
  for (const slippageBps of [1, 500]) await setup().engine.build(sol({ slippageBps }));
});

test("client cannot inject fees, RPC endpoints, recipients, or swap targets", async () => {
  for (const extra of [
    { feeAccount: other.solana }, { platformFeeBps: 0 }, { feeRecipient: other.solana },
    { rpcUrl: "http://127.0.0.1" }, { to: EVM }, { destinationTokenAccount: other.solana },
    { quoteResponse: {} }, { privateKey: "never accepted" },
  ]) {
    const t = setup();
    await rejects(t.engine.build(sol(extra)), 400, "unsupported_parameter");
    assert.equal(t.calls.length, 0);
  }
});

test("tampered Jupiter quotes and transactions are rejected", async () => {
  const cases = [
    { mutateQuote: (q) => { q.outputMint = WSOL; } },
    { mutateQuote: (q) => { q.inAmount = "1"; } },
    { mutateQuote: (q) => { q.otherAmountThreshold = "1"; } },
    { mutateQuote: (q) => { q.platformFee.feeBps = 100; } },
    { mutateSwap: (s) => { s.swapTransaction = "not-base64"; } },
    { mutateSwap: (s) => { delete s.lastValidBlockHeight; } },
    { mutateTx: (m) => { m.keys[0] = other.solana; } },
    { mutateTx: (m) => { m.instructions.find((i) => i.program === SYSTEM_PROGRAM).accounts[1] = 0; } },
    { mutateTx: (m) => { m.instructions.push({ program: TOKEN_PROGRAM, accounts: [1, 0, 0], data: Buffer.from([4]) }); } },
    { mutateTx: (m) => { m.keys.push(other.solana); m.instructions.push({ program: other.solana, accounts: [0], data: Buffer.from([1]) }); } },
    { mutateTx: (m) => { const ix = m.instructions.find((i) => i.program === JUPITER_PROGRAM); ix.data[ix.data.length - 1] = 0; } },
    { mutateTx: (m) => { const ix = m.instructions.find((i) => i.program === JUPITER_PROGRAM); ix.accounts = [0, 1]; } },
  ];
  for (const c of cases) await rejects(setup(c).engine.build(sol()), 502);
});

test("insufficient funds, simulation failures, and upstream outages never produce fallback transactions", async () => {
  await rejects(setup({ lamports: 1 }).engine.build(sol()), 422, "insufficient_balance");
  await rejects(setup({ tokenBalance: "0" }).engine.build(sol({ fromToken: "USDC", toToken: "SOL" })), 422, "insufficient_balance");
  await rejects(setup({ simulationError: { error: "failed" } }).engine.build(sol()), 422, "swap_simulation_failed");
  await rejects(setup({ jupiterDown: true }).engine.build(sol()), 502, "swap_upstream_unavailable");
  await rejects(setup().engine.build(sol({ minOutAmount: "9999999" })), 409, "quote_changed");
  await rejects(setup().engine.build(sol({ expectedPlatformFeeBps: 0 })), 409, "fee_changed");
});

test("Stellar builds bounded unsigned path payments on mainnet and testnet", async () => {
  for (const network of ["mainnet", "testnet"]) {
    const r = await setup().engine.build(stellar({
      network, userPublicKey: wallet.stellar,
      toToken: network === "mainnet" ? "USDC" : "USDC-TESTNET",
    }));
    assert.equal(r.executionMode, "wallet_sign");
    assert.equal(r.platformFeeBps, 0);
    assert.equal(r.feeNote, "Stellar native SDEX path payment (0% platform fee)");
    assert.equal(r.networkPassphrase, network === "mainnet" ? "Public Global Stellar Network ; September 2015" : "Test SDF Network ; September 2015");
    assert.equal(r.explorerBaseUrl, "https://stellar.expert/explorer/" + (network === "mainnet" ? "public" : "testnet") + "/tx/");
    const tx = parseStellarSwap(r.unsignedXdr);
    assert.deepEqual(tx.source, wallet.raw);
    assert.deepEqual(tx.destination, wallet.raw);
    assert.equal(tx.sequence, 1001n);
    assert.equal(tx.sendAmount, 10_000_000n);
    assert.equal(tx.destMin, 20_000_001n * 9950n / 10000n);
    assert.equal(r.destMin, "1.99");
    assert.equal(tx.maxTime - tx.minTime, 300);
    assert.equal(tx.signatures.length, 0);
    assert.equal(tx.destAsset.code, "USDC");
    assert.notDeepEqual(stellarTransactionHash(tx, "mainnet"), stellarTransactionHash(tx, "testnet"));
  }
});

test("Stellar rejects missing trustlines, insufficient balances, and mismatched paths", async () => {
  await rejects(setup({ noTrust: true }).engine.build(stellar()), 422, "stellar_missing_trustline");
  await rejects(setup({ unauthorized: true }).engine.build(stellar()), 422, "stellar_trustline_unauthorized");
  await rejects(setup({ xlm: "1.0000000" }).engine.build(stellar()), 422, "insufficient_balance");
  await rejects(setup({ noAccount: true }).engine.build(stellar()), 422, "stellar_account_not_found");
  await rejects(setup({ noPath: true }).engine.build(stellar()), 422, "no_quote_available");
  await rejects(setup({ mutatePath: (r) => { r.destination_asset_issuer = XLM_USDC.mainnet; } }).engine.build(stellar()), 422, "no_quote_available");
  await rejects(setup({ path: Array(6).fill({ asset_type: "native" }) }).engine.build(stellar()), 422, "no_quote_available");
  await rejects(setup({ mutatePath: (r) => { r.destination_amount = "0.0000001"; } }).engine.build(stellar({ slippageBps: 1 })), 422, "swap_amount_too_small");
});

function signSolana(encoded, key = wallet) {
  const b = Buffer.from(encoded, "base64");
  sign(null, b.subarray(65), key.privateKey).copy(b, 1);
  return b.toString("base64");
}
function signStellar(encoded, network = "testnet", key = wallet) {
  const b = Buffer.from(encoded, "base64");
  const tx = parseStellarSwap(encoded);
  const signature = sign(null, stellarTransactionHash(tx, network), key.privateKey);
  const count = Buffer.alloc(4); count.writeUInt32BE(1);
  const len = Buffer.alloc(4); len.writeUInt32BE(64);
  return Buffer.concat([b.subarray(0, b.length - 4), count, key.raw.subarray(-4), len, signature]).toString("base64");
}

test("Solana relay verifies signatures, binds the issued message, and prevents duplicate submission", async () => {
  const t = setup();
  const r = await t.engine.build(sol());
  const req = { chain: "solana", network: "mainnet", signedTransaction: signSolana(r.swapTransaction), broadcastReceipt: r.broadcastReceipt };
  await rejects(t.engine.broadcast({ ...req, signedTransaction: r.swapTransaction }), 400, "invalid_signature");
  await rejects(t.engine.broadcast({ ...req, signedTransaction: signSolana(r.swapTransaction, other) }), 400, "invalid_signature");
  await rejects(t.engine.broadcast({ ...req, broadcastReceipt: r.broadcastReceipt + "x" }), 400, "invalid_swap_receipt");
  await rejects(t.engine.broadcast({ ...req, rpcUrl: "https://evil.example" }), 400, "unsupported_parameter");
  const changed = Buffer.from(req.signedTransaction, "base64");
  changed[70] ^= 1;
  await rejects(t.engine.broadcast({ ...req, signedTransaction: changed.toString("base64") }), 400);
  const sent = await t.engine.broadcast(req);
  assert.equal(sent.status, "submitted");
  assert.equal(sent.txHash, base58Encode(Buffer.from(req.signedTransaction, "base64").subarray(1, 65)));
  await rejects(t.engine.broadcast(req), 409, "transaction_already_submitted");
  const status = await t.engine.status({ chain: "solana", network: "mainnet", txHash: sent.txHash });
  assert.equal(status.status, "confirmed");
  t.state.chainStatus = { confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } };
  assert.equal((await t.engine.status({ chain: "solana", network: "mainnet", txHash: sent.txHash })).status, "failed");
});

test("Stellar relay verifies network-specific signatures and reports real failures", async () => {
  const t = setup();
  const r = await t.engine.build(stellar({ userPublicKey: wallet.stellar }));
  const req = { chain: "stellar", network: "testnet", signedTransaction: signStellar(r.unsignedXdr), broadcastReceipt: r.broadcastReceipt };
  await rejects(t.engine.broadcast({ ...req, signedTransaction: r.unsignedXdr }), 400, "invalid_signature");
  await rejects(t.engine.broadcast({ ...req, signedTransaction: signStellar(r.unsignedXdr, "mainnet") }), 400, "invalid_signature");
  await rejects(t.engine.broadcast({ ...req, network: "mainnet" }), 400, "invalid_swap_receipt");
  const sent = await t.engine.broadcast(req);
  assert.equal(sent.status, "confirmed");
  assert.match(sent.txHash, /^[0-9a-f]{64}$/);

  const f = setup({ stellarFail: true });
  const fr = await f.engine.build(stellar({ userPublicKey: wallet.stellar }));
  await rejects(f.engine.broadcast({ chain: "stellar", network: "testnet", signedTransaction: signStellar(fr.unsignedXdr), broadcastReceipt: fr.broadcastReceipt }), 422, "transaction_failed");

  const e = setup();
  const er = await e.engine.build(stellar({ userPublicKey: wallet.stellar }));
  e.advance(301_000);
  await rejects(e.engine.broadcast({ chain: "stellar", network: "testnet", signedTransaction: signStellar(er.unsignedXdr), broadcastReceipt: er.broadcastReceipt }), 400, "transaction_expired");
});

test("Base returns pinned KyberSwap transactions and exact token approvals", async () => {
  const r = await setup().engine.build(base());
  assert.equal(r.executionMode, "wallet_sign");
  assert.equal(r.chainId, 8453);
  assert.equal(r.to, BASE_ROUTER);
  assert.equal(BigInt(r.value), 10_000_000_000_000_000n);
  assert.equal(r.platformFeeBps, 0);
  assert.equal(decodeBaseSwap(r.data).dstReceiver, EVM);
  assert.equal(r.approval, null);

  const token = await setup().engine.build(base({ fromToken: "USDC", toToken: "ETH", amount: "1" }));
  assert.equal(token.value, "0x0");
  assert.equal(token.approval.to, BASE_USDC);
  assert.equal(token.approval.spender, BASE_ROUTER);
  assert.equal(token.approval.amount, "1000000");
  assert.equal(BigInt("0x" + token.approval.data.slice(-64)), 1_000_000n);
});

test("Base rejects redirected routers, recipients, values, and weakened minimums", async () => {
  for (const options of [
    { baseRouter: EVM },
    { mutateBase: (d) => { d.dstReceiver = "0x1111111111111111111111111111111111111111"; } },
    { mutateBase: (d) => { d.minReturnAmount = 1n; } },
    { mutateBase: (d) => { d.feeReceivers = [EVM]; d.feeAmounts = [1]; } },
    { baseValue: "1" },
  ]) await rejects(setup(options).engine.build(base()), 502);
});

test("Base Sepolia or disabled Base execution returns an honest 501", async () => {
  for (const [t, input] of [
    [setup(), base({ network: "sepolia", toToken: "USDC-SEPOLIA" })],
    [setup({}, { CIPHDOCKS_BASE_EXECUTION: "disabled" }), base()],
  ]) {
    const r = await t.engine.build(input);
    assert.equal(r.status, 501);
    assert.equal(r.body.executionMode, "quote_only");
    assert.match(r.body.message, /Base DEX router/);
    assert.equal(r.body.data, undefined);
    assert.equal(t.calls.length, 0);
  }
});

test("quote previews include the same platform fee as execution", async () => {
  _clearQuoteCache();
  const input = { chain: "solana", fromToken: "SOL", toToken: "USDC", amount: "0.01", slippageBps: 50 };
  const q = await setup().engine.quote(input, getSwapQuote);
  assert.equal(q.live, true);
  assert.equal(q.platformFeeBps, 25);
  assert.equal(q.outAmount, "997500");
  _clearQuoteCache();
  const missing = await setup({ feeExists: false }).engine.quote(input, getSwapQuote);
  assert.equal(missing.platformFeeBps, 0);
  assert.equal(missing.feeNote, MISSING_FEE_NOTE);
  const b = await setup().engine.quote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount: "1" }, getSwapQuote);
  assert.equal(b.quoteSource, "kyberswap_live");
  const unavailable = await setup({ baseDown: true }).engine.quote({ chain: "base", fromToken: "ETH", toToken: "USDC", amount: "1" }, getSwapQuote);
  assert.equal(unavailable.live, false);
  assert.equal(unavailable.executionMode, "quote_only");
  _clearQuoteCache();
});

test("server execution code does not read wallet secrets or sign blockchain transactions", () => {
  for (const file of ["swap-execution.mjs", "swap-codecs.mjs"]) {
    const s = fs.readFileSync(path.join(root, "server", file), "utf8");
    assert.doesNotMatch(s, /readFile|generateKeyPair|createPrivateKey|Keypair|fromSecret|\bsign\s*\(/);
    const envs = [...s.matchAll(/env\.([A-Z0-9_]+)/g)].map((m) => m[1]);
    for (const name of envs) assert.ok(["CIPHDOCKS_SWAP_FEE_BPS", "CIPHDOCKS_SOLANA_FEE_RECIPIENT", "CIPHDOCKS_SOLANA_FEE_WALLET", "CIPHDOCKS_BASE_EXECUTION", "VERCEL", "CIPHDOCKS_SWAP_RECEIPT_SECRET"].includes(name), name);
  }
});


// Token-2022, fee fallback, transient retry, and error-mapping regressions.
function intercepted(handler, options = {}) {
  const m = mock(options);
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body && init.headers?.["content-type"] === "application/json" ? JSON.parse(init.body) : null;
    const custom = await handler({ u, body, m });
    if (custom) {
      m.calls.push({ url: u.toString(), host: u.hostname, body });
      return custom;
    }
    return m.fetchImpl(url, init);
  };
  return { ...m, engine: createSwapExecution({ fetchImpl, env: { CIPHDOCKS_SOLANA_FEE_RECIPIENT: TEST_TREASURY } }) };
}
const jupCalls = (t, endpoint) => t.calls.filter((c) => c.host === "lite-api.jup.ag" && new URL(c.url).pathname === "/swap/v1/" + endpoint);
const preview = (toToken = "USDC") => ({ chain: "solana", fromToken: "SOL", toToken, amount: "0.01", slippageBps: 50 });
const basePreview = async () => ({
  chain: "solana", live: true, amountIn: "10000000", slippageBps: 50,
  outAmount: "1000000", toToken: { decimals: 6 },
});
function assertFree(r) {
  assert.equal(r.platformFeeBps, 0);
  assert.equal(r.platformFeeApplied, false);
  assert.equal(r.feeAccount, null);
  assert.equal(r.feeRecipient, null);
  assert.equal(r.feeNote, UNSUPPORTED_FEE_NOTE);
  assert.equal(r.platformFeeAmount, undefined);
  assert.equal(r.quoteSummary?.platformFeeAmount, undefined);
}
function txFee(r) {
  const tx = parseSolanaTransaction(r.swapTransaction);
  const ix = tx.instructions.find((i) => i.program === JUPITER_PROGRAM);
  return ix.data[ix.data.length - 1];
}

test("Token-2022 output quotes and builds without a platform fee even when the fee ATA exists", async () => {
  const t = setup();
  const q = await t.engine.quote(preview(CUSTOM), basePreview);
  assert.equal(q.live, true);
  assertFree(q);
  const r = await t.engine.build(sol({ toToken: CUSTOM, expectedPlatformFeeBps: 0 }));
  assertFree(r);
  assert.equal(txFee(r), 0);
  for (const c of jupCalls(t, "quote")) assert.equal(new URL(c.url).searchParams.has("platformFeeBps"), false);
  for (const c of jupCalls(t, "swap")) {
    assert.equal(Object.hasOwn(c.body, "feeAccount"), false);
    assert.equal(c.body.quoteResponse.platformFee, null);
  }
  const classic = await t.engine.build(sol());
  assert.equal(classic.platformFeeBps, 25);
  assert.equal(classic.platformFeeApplied, true);
  assert.equal(txFee(classic), 25);
  assert.equal(classic.feeRecipient, TEST_TREASURY);
  const selling = await t.engine.build(sol({ fromToken: CUSTOM, toToken: "USDC", amount: "1" }));
  assert.equal(selling.platformFeeBps, 25);
});

test("rejected fee-bearing Jupiter swap refreshes a fee-free quote and transaction once", async () => {
  for (const status of [400, 404, 422]) {
    const t = intercepted(({ u, body }) => {
      if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/swap" && body.feeAccount) {
        return json({ error: "Invalid fee account for this route" }, status);
      }
    });
    const r = await t.engine.build(sol());
    assertFree(r);
    assert.equal(txFee(r), 0);
    const quotes = jupCalls(t, "quote");
    const swaps = jupCalls(t, "swap");
    assert.equal(quotes.length, 2);
    assert.equal(new URL(quotes[0].url).searchParams.get("platformFeeBps"), "25");
    assert.equal(new URL(quotes[1].url).searchParams.has("platformFeeBps"), false);
    assert.equal(swaps.length, 2);
    assert.equal(Object.hasOwn(swaps[1].body, "feeAccount"), false);
    assert.equal(swaps[1].body.quoteResponse.platformFee, null);
    assert.equal(swaps[1].body.userPublicKey, wallet.solana);
  }
});

test("rejected fee-bearing Jupiter quote falls back for both preview and execution", async () => {
  const t = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/quote" && u.searchParams.has("platformFeeBps")) {
      return json({ error: "Platform fees are not supported" }, 400);
    }
  });
  const q = await t.engine.quote(preview(), basePreview);
  assert.equal(q.live, true);
  assertFree(q);
  assert.equal(q.outAmount, "1000000");
  assertFree(await t.engine.build(sol()));
});

test("fee fallback remains bounded and preserves transaction, price, and balance checks", async () => {
  const rejectFee = ({ u, body }) => {
    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/swap" && body.feeAccount) {
      return json({ error: "Unsupported fee account" }, 400);
    }
  };
  const tampered = intercepted(rejectFee, { mutateTx: (m) => { m.keys[0] = other.solana; } });
  await rejects(tampered.engine.build(sol()), 502);

  const hiddenFee = intercepted(rejectFee, {
    mutateTx: (m) => { m.instructions.find((i) => i.program === JUPITER_PROGRAM).data[m.instructions.find((i) => i.program === JUPITER_PROGRAM).data.length - 1] = 25; },
  });
  await rejects(hiddenFee.engine.build(sol()), 502, "jupiter_instruction_mismatch");

  const mismatched = intercepted(rejectFee, {
    mutateQuote: (q) => { if (!q.platformFee) q.outputMint = WSOL; },
  });
  await rejects(mismatched.engine.build(sol()), 502, "jupiter_quote_mismatch");

  const price = intercepted(rejectFee, {
    mutateQuote: (q) => { if (!q.platformFee) { q.outAmount = "900000"; q.otherAmountThreshold = "895500"; } },
  });
  await rejects(price.engine.build(sol({ minOutAmount: "990000" })), 409, "quote_changed");

  const poor = intercepted(rejectFee, { lamports: 1 });
  await rejects(poor.engine.build(sol()), 422, "insufficient_balance");
  assert.ok(jupCalls(poor, "swap").length <= 1);

  const always = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/swap") return json({ error: "Insufficient liquidity" }, 400);
  });
  await rejects(always.engine.build(sol()), 422, "insufficient_liquidity");
  assert.equal(jupCalls(always, "swap").length, 2);

  const token = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/swap") return json({ error: "Token-2022 transfer hook unsupported" }, 400);
  });
  await rejects(token.engine.build(sol({ toToken: CUSTOM })), 422, "token_2022_restriction");
  assert.equal(jupCalls(token, "swap").length, 1);

  for (const extra of [{ platformFeeBps: 0 }, { feeAccount: other.solana }, { feeRecipient: other.solana }]) {
    const t = setup();
    await rejects(t.engine.build(sol({ toToken: CUSTOM, ...extra })), 400, "unsupported_parameter");
    assert.equal(t.calls.length, 0);
  }
});

test("Jupiter client errors map to specific safe messages", async () => {
  const cases = [
    [400, { errorCode: "COULD_NOT_FIND_ANY_ROUTE", error: "No routes found" }, "insufficient_liquidity"],
    [400, { error: "Insufficient liquidity" }, "insufficient_liquidity"],
    [400, { error: "Quote expired" }, "swap_route_expired"],
    [400, { error: "Blockhash not found" }, "swap_route_expired"],
    [422, { error: "Token-2022 mint is restricted" }, "token_2022_restriction"],
    [400, { errorCode: "TOKEN_NOT_TRADABLE" }, "token_not_tradable"],
    [400, { error: "Insufficient funds" }, "insufficient_balance"],
    [404, { error: "not found" }, "jupiter_swap_rejected"],
  ];
  for (const endpoint of ["quote", "swap"]) {
    for (const [status, data, code] of cases) {
      const t = intercepted(({ u }) => {
        if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/" + endpoint) {
          return json({ ...data, message: "<script>alert(1)</script> internal-secret-detail" }, status);
        }
      });
      await assert.rejects(t.engine.build(sol({ toToken: CUSTOM })), (e) => {
        assert.equal(e.status, 422);
        assert.equal(e.code, code);
        assert.equal(e.details.message, JUPITER_ERROR_MESSAGES[code]);
        assert.doesNotMatch(JSON.stringify({ message: e.message, details: e.details }), /script|internal-secret-detail/);
        return true;
      });
    }
  }
  const html = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag") return new Response("<html>upstream proxy error</html>", { status: 400 });
  });
  await rejects(html.engine.build(sol({ toToken: CUSTOM })), 422, "jupiter_swap_rejected");

  const huge = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag") return new Response("x".repeat(1024 * 1024 + 1), { status: 400 });
  });
  await rejects(huge.engine.build(sol()), 502, "upstream_too_large");
});

test("transient Solana preparation failures retry once without dropping classic token fees", async () => {
  for (const target of ["quote", "swap", "getBalance"]) {
    let failed = false;
    const t = intercepted(({ u, body }) => {
      const hit = target === "getBalance" ? body?.method === "getBalance" :
        u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/" + target;
      if (hit && !failed) { failed = true; return json({ message: "Too many requests" }, 429); }
    });
    const r = await t.engine.build(sol());
    assert.equal(r.platformFeeBps, 25);
    assert.equal(r.platformFeeApplied, true);
  }

  const limited = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/swap") return json({ message: "Too many requests" }, 429);
  });
  await rejects(limited.engine.build(sol()), 429, "rate_limited");
  assert.equal(jupCalls(limited, "swap").length, 2);
  assert.ok(jupCalls(limited, "swap").every((c) => c.body.feeAccount));

  const longWait = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag") return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
  });
  await rejects(longWait.engine.build(sol()), 429, "rate_limited");
  assert.equal(jupCalls(longWait, "quote").length, 1);

  const down = intercepted(({ u }) => {
    if (u.hostname === "lite-api.jup.ag" && u.pathname === "/swap/v1/swap") return json({ error: "down" }, 503);
  });
  await rejects(down.engine.build(sol()), 502, "swap_upstream_unavailable");
  assert.equal(jupCalls(down, "swap").length, 2);
  assert.ok(jupCalls(down, "swap").every((c) => c.body.feeAccount));

  const security = intercepted(() => null, { mutateQuote: (q) => { q.platformFee.feeBps = 0; } });
  await rejects(security.engine.build(sol()), 502, "jupiter_fee_mismatch");
  assert.equal(jupCalls(security, "quote").length, 1);
});

test("public UI uses product names and high-contrast theme link colors", () => {
  const src = path.join(root, "packages", "web", "src");
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  for (const file of walk(src)) {
    const text = fs.readFileSync(file, "utf8").split(String.fromCharCode(10)).filter((line) => !line.trim().startsWith("//")).join(String.fromCharCode(10));
    assert.doesNotMatch(text, /Phase[ -]+[12]\b|Phase 1 \+ 2|Live Tour/i, file);
  }
  assert.match(fs.readFileSync(path.join(src, "App.tsx"), "utf8"), /label: "Agents"/);
  assert.match(fs.readFileSync(path.join(src, "components", "Phase2Panel.tsx"), "utf8"), /<h2>x402 Facilitator &amp; Authenticated Agents<\/h2>/);
  const css = fs.readFileSync(path.join(src, "styles.css"), "utf8");
  assert.match(css, /\.app\.dark a, \.app\.dark a:link, \.app\.dark a:visited \{ color: #60a5fa; \}/);
  assert.match(css, /\.app\.dark a:hover \{ color: #93c5fd; \}/);
  assert.match(css, /\.app\.light a, \.app\.light a:link, \.app\.light a:visited \{ color: #1d4ed8; \}/);
  assert.match(css, /\.app\.light a:hover \{ color: #1e40af; \}/);
});

// HTTP-level integration with a deterministic upstream mock.
const PORT = 34829;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ciphdocks-execution-"));
let child;
function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: PORT, method, path: url,
      headers: { ...(payload === null ? {} : { "content-type": "application/json" }), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let data; try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, body: data });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test.before(async () => {
  const fixture = path.join(temp, "preload.mjs");
  const source = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const start = source.indexOf("function le64");
  const end = source.indexOf("const sol = ");
  assert.ok(start > 0 && end > start);
  const url = (p) => JSON.stringify(pathToFileURL(path.join(root, p)).href);
  const imports = [
    "import { createRequire } from 'node:module'; const { Interface } = createRequire(" + url("package.json") + ")('ethers');",
    "import { base58Decode } from " + url("server/swap.mjs") + ";",
    "import { WSOL, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, JUPITER_PROGRAM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, base58Encode, deriveAssociatedTokenAccount, parseSolanaTransaction, parseStellarSwap, stellarTransactionHash } from " + url("server/swap-codecs.mjs") + ";",
    "import { BASE_ROUTER } from " + url("server/swap-execution.mjs") + ";",
    "const TEST_TREASURY=" + JSON.stringify(TEST_TREASURY) + ", USDC=" + JSON.stringify(USDC) + ", CUSTOM=" + JSON.stringify(CUSTOM) + ";",
    "const XLM_USDC=" + JSON.stringify(XLM_USDC) + ";",
    "const BASE_ETH=" + JSON.stringify(BASE_ETH) + ", ZERO=" + JSON.stringify(ZERO) + ", EXECUTOR=" + JSON.stringify(EXECUTOR) + ";",
  ].join("\n");
  fs.writeFileSync(fixture, imports + "\n" + source.slice(start, end) + "\nglobalThis.fetch = mock().fetchImpl;\n");
  child = spawn(process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(fixture).href, "server/index.mjs"], {
    cwd: root,
    env: { ...process.env, ENABLE_MAINNET_SWAP: "true", PORT: String(PORT), CIPHDOCKS_DB_PATH: path.join(temp, "db.wal"), CIPHDOCKS_SWAP_FEE_BPS: "25", CIPHDOCKS_SOLANA_FEE_RECIPIENT: TEST_TREASURY },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await request("GET", "/api/health")).status === 200) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start: " + stderr);
});
test.after(() => {
  if (child) child.kill("SIGKILL");
  fs.rmSync(temp, { recursive: true, force: true });
});

test("HTTP build-tx returns unsigned transactions and enforces validation", async () => {
  const s = await request("POST", "/api/swap/build-tx", sol());
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.platformFeeBps, 25);
  const x = await request("POST", "/api/swap/build-tx", stellar());
  assert.equal(x.status, 200, JSON.stringify(x.body));
  assert.ok(parseStellarSwap(x.body.unsignedXdr));
  const b = await request("POST", "/api/swap/build-tx", base());
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const unavailable = await request("POST", "/api/swap/build-tx", base({ network: "sepolia", toToken: "USDC-SEPOLIA" }));
  assert.equal(unavailable.status, 501);
  assert.equal(unavailable.body.executionMode, "quote_only");

  for (const bad of [
    sol({ slippageBps: 9999 }), sol({ userPublicKey: "bad" }), sol({ amount: "-1" }),
    sol({ amount: "0" }), sol({ toToken: "SOL" }), sol({ chain: "unknown" }),
    sol({ feeAccount: other.solana }), sol({ platformFeeBps: 0 }), [],
  ]) {
    const r = await request("POST", "/api/swap/build-tx", bad);
    assert.equal(r.status, 400, JSON.stringify(r.body));
  }
  assert.equal((await request("GET", "/api/swap/build-tx")).status, 405);
  assert.equal((await request("POST", "/api/swap/build-tx", "{")).status, 400);
  assert.equal((await request("POST", "/api/swap/build-tx", sol(), { "content-type": "text/plain" })).status, 415);
  assert.equal((await request("POST", "/api/swap/build-tx", sol(), { origin: "https://evil.example" })).status, 403);
  assert.equal((await request("POST", "/api/swap/broadcast", { chain: "solana", network: "mainnet", signedTransaction: s.body.swapTransaction })).status, 400);
});
