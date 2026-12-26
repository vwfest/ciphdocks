// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  DEMO_ATTACKS,
  DEMO_COMMAND,
  DEMO_ERRORS,
  formatDemoError,
  solscanDevnetTx,
  validateDemoReceipt,
  verifyDemoLive,
} from "../packages/web/src/solana/adversarial-demo.ts";
import { auctionPda, treasuryPda, treasuryVaultPda } from "../packages/web/src/solana/devnet.ts";

const load = (relative) => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), "utf8"));
const receipt = load("../packages/web/src/solana/adversarial-demo-receipts.json");
const fixture = load("./fixtures/adversarial-demo-devnet.json");

function mock(data = fixture, calls = []) {
  return async (url, init) => {
    assert.equal(url, "https://api.devnet.solana.com");
    assert.equal(init.method, "POST");
    const body = JSON.parse(String(init.body));
    calls.push(body);
    const key = body.method + ":" + body.params[0];
    assert.ok(key in data, "Unexpected RPC request: " + key);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: data[key] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
}

function mutateAccount(data, address, fn) {
  const account = data["getAccountInfo:" + address].value;
  const bytes = Buffer.from(account.data[0], "base64");
  fn(bytes);
  account.data[0] = bytes.toString("base64");
}

test("adversarial demo receipt has a valid Devnet schema and derived PDAs", async () => {
  assert.doesNotThrow(() => validateDemoReceipt(receipt));
  assert.equal(receipt.cluster, "devnet");
  assert.equal(receipt.programId, "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm");
  const id = BigInt(receipt.auctionId);
  assert.equal((await auctionPda(id))[0], receipt.addresses.auction);
  assert.equal((await treasuryPda(id, receipt.addresses.launchMint))[0], receipt.addresses.treasury);
  assert.equal((await treasuryVaultPda(id, receipt.addresses.launchMint))[0], receipt.addresses.vaultTokenAccount);
  for (const mutate of [
    (r) => { r.cluster = "mainnet-beta"; },
    (r) => { r.programId = r.addresses.creator; },
    (r) => { r.attacks.pop(); },
    (r) => { r.attacks[0].commitment = "confirmed"; },
    (r) => { r.attacks[1].signature = r.attacks[0].signature; },
    (r) => { r.attacks[3].feePayer = r.addresses.agent; },
    (r) => { r.addresses.rogue = r.addresses.agent; },
  ]) {
    const copy = structuredClone(receipt);
    mutate(copy);
    assert.throws(() => validateDemoReceipt(copy));
  }
  assert.throws(() => validateDemoReceipt(null));
});

test("adversarial demo links point only to Solscan Devnet transactions", () => {
  for (const tx of [...receipt.setup, ...receipt.attacks, ...receipt.cleanup]) {
    assert.equal(solscanDevnetTx(tx.signature), "https://solscan.io/tx/" + tx.signature + "?cluster=devnet");
    assert.equal(tx.url, solscanDevnetTx(tx.signature));
  }
  for (const bad of ["", "javascript:alert(1)", receipt.addresses.creator, "0".repeat(88), receipt.attacks[0].signature + "?cluster=mainnet"]) {
    assert.throws(() => solscanDevnetTx(bad));
  }
  const copy = structuredClone(receipt);
  copy.attacks[0].url = copy.attacks[0].url.replace("cluster=devnet", "cluster=mainnet");
  assert.throws(() => validateDemoReceipt(copy), /Solscan/);
});

test("adversarial demo error mappings match the Rust program", () => {
  const rust = fs.readFileSync(new URL("../packages/contracts-solana/src/error.rs", import.meta.url), "utf8");
  for (const [code, name] of Object.entries(DEMO_ERRORS)) {
    assert.match(rust, new RegExp("\\b" + name + "\\s*=\\s*" + code + "\\b"));
    assert.equal(formatDemoError(Number(code)), "Custom(" + code + ") " + name);
  }
  assert.deepEqual(receipt.attacks.map((a) => a.errorCode), [46, 46, 46, 31, 31, 45, 2, 2]);
  assert.equal(DEMO_ATTACKS.length, receipt.attacks.length);
  assert.match(receipt.attacks[1].note, /cliff check fires first/);
  assert.throws(() => formatDemoError(999));
  for (const mutate of [
    (r) => { r.attacks[3].errorCode = 2; },
    (r) => { r.attacks[3].errorName = "NotSigner"; },
    (r) => { r.attacks[0].metaError = null; },
    (r) => { r.attacks[5].metaError.InstructionError[0] = 1; },
  ]) {
    const copy = structuredClone(receipt);
    mutate(copy);
    assert.throws(() => validateDemoReceipt(copy));
  }
});

test("adversarial demo preserves the full locked balance and zero spending", () => {
  assert.equal(receipt.before.tokenBalance, "500000000000");
  assert.equal(receipt.after.tokenBalance, receipt.before.tokenBalance);
  assert.equal(receipt.before.treasury.totalSpent, "0");
  assert.equal(receipt.after.treasury.totalSpent, "0");
  assert.deepEqual(receipt.after.treasury, receipt.before.treasury);
  for (const mutate of [
    (r) => { r.after.tokenBalance = "499999999999"; },
    (r) => { r.after.treasury.totalSpent = "1"; },
    (r) => { r.after.treasury.agentSpender = r.addresses.rogue; },
    (r) => { r.after.treasury.epochSpendCap = "20000"; },
    (r) => { r.after.treasury.cliffTs = r.after.treasury.createdAt; },
    (r) => { r.after.mint.mintAuthority = r.addresses.creator; },
    (r) => { r.after.mint.freezeAuthority = r.addresses.creator; },
    (r) => { r.integrity.unchanged = false; },
  ]) {
    const copy = structuredClone(receipt);
    mutate(copy);
    assert.throws(() => validateDemoReceipt(copy));
  }
});

test("live adversarial verification reads finalized accounts directly from Devnet", async () => {
  const calls = [];
  const result = await verifyDemoLive(receipt, undefined, mock(fixture, calls));
  assert.equal(result.snapshot.tokenBalance, "500000000000");
  assert.equal(result.snapshot.treasury.totalSpent, "0");
  assert.equal(result.saleSupply, "300000000000");
  assert.deepEqual([...new Set(calls.map((c) => c.method))].sort(), ["getAccountInfo", "getTokenAccountBalance"]);
  assert.ok(calls.every((c) => c.params[1].commitment === "finalized"));
});

test("live adversarial verification fails closed on changed accounts and RPC errors", async () => {
  const a = receipt.addresses;
  const cases = [
    (d) => { d["getAccountInfo:" + a.treasury].value = null; },
    (d) => { d["getAccountInfo:" + a.treasury].value.owner = a.creator; },
    (d) => { d["getTokenAccountBalance:" + a.vaultTokenAccount].value.amount = "1"; },
    (d) => { mutateAccount(d, a.treasury, (b) => b.writeBigUInt64LE(1n, 161)); },
    (d) => { mutateAccount(d, a.treasury, (b) => b.writeBigUInt64LE(20000n, 137)); },
    (d) => { mutateAccount(d, a.launchMint, (b) => b.writeUInt32LE(1, 0)); },
    (d) => { mutateAccount(d, a.launchMint, (b) => b.writeUInt32LE(1, 46)); },
    (d) => { mutateAccount(d, a.vaultTokenAccount, (b) => { b[32] ^= 1; }); },
  ];
  for (const change of cases) {
    const data = structuredClone(fixture);
    change(data);
    await assert.rejects(verifyDemoLive(receipt, undefined, mock(data)));
  }
  await assert.rejects(verifyDemoLive(receipt, undefined, async () => new Response("", { status: 429 })), /429/);
  await assert.rejects(verifyDemoLive(receipt, undefined, async () =>
    new Response(JSON.stringify({ error: { code: -32000, message: "failed" } }))), /invalid response/);
  const redirected = structuredClone(receipt);
  redirected.addresses.auction = redirected.addresses.creator;
  await assert.rejects(verifyDemoLive(redirected, undefined, mock()), /derived PDAs/);
});

test("adversarial demo is wired into the app and reclaims both temporary wallets", () => {
  const app = fs.readFileSync(new URL("../packages/web/src/App.tsx", import.meta.url), "utf8");
  const security = fs.readFileSync(new URL("../packages/web/src/components/SecurityPage.tsx", import.meta.url), "utf8");
  assert.match(app, /<SecurityPage/);
  assert.match(security, /<AdversarialAgentProofPanel/);
  assert.ok(fs.existsSync(new URL("../scripts/demo-adversarial-agent-devnet.mjs", import.meta.url)));
  assert.equal(DEMO_COMMAND, "node --experimental-strip-types scripts/demo-adversarial-agent-devnet.mjs");
  assert.equal(receipt.cleanup.length, 2);
  for (const c of receipt.cleanup) {
    assert.ok(BigInt(c.returnedLamports) > 0n);
    assert.ok(BigInt(c.returnedLamports) + BigInt(c.feeLamports) <= 5_000_000n);
  }
});
