import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { ethers } from "ethers";
import {
  NETWORKS,
  X402Facilitator,
  BoundedTtlNonceStore,
  ChallengeRegistry,
  challengeBindingHash,
  signBaseEip3009Payment,
  signStellarPayment,
  signSolanaPayment,
  parseMicroUsdc,
} from "../src/index.ts";

const NOW = 1_800_000_000;
const payer = new ethers.Wallet("0x" + "22".repeat(32));
const recipient = new ethers.Wallet("0x" + "44".repeat(32)).address;
const other = new ethers.Wallet("0x" + "55".repeat(32)).address;

function req(network, payTo, amount = "1000000") {
  return { scheme: "exact", network, asset: NETWORKS[network].usdcAsset, payTo, maxAmountRequired: amount, resource: "/r" };
}

async function basePayment(over = {}, net = "eip155:84532") {
  return signBaseEip3009Payment(payer, net, {
    from: payer.address, to: recipient, value: "1000000", validAfter: NOW - 30, validBefore: NOW + 300,
    nonce: "0x" + "a1".repeat(32), ...over,
  });
}

function ed(network) {
  const kp = generateKeyPairSync("ed25519");
  const der = kp.publicKey.export({ format: "der", type: "spki" }).toString("hex");
  const auth = { from: "PAYER", to: "RECIPIENT", value: "1000000", validAfter: NOW - 30, validBefore: NOW + 300, nonce: "0x" + "b2".repeat(32), publicKeyDerHex: der };
  const p = network === "solana:devnet" ? signSolanaPayment(kp.privateKey, auth) : signStellarPayment(kp.privateKey, network, auth);
  return { kp, der, auth, p };
}

test("adversarial: parseMicroUsdc rejects negative, zero, decimal, exponent, leading zeros, overflow", () => {
  for (const bad of ["-1", "0", "1.5", "1e6", "01", "+5", "", " 1", "0x10", "18446744073709551616", "9".repeat(21), 5, null, undefined]) {
    assert.equal(parseMicroUsdc(bad), null, String(bad));
  }
  assert.equal(parseMicroUsdc("1"), 1n);
  assert.equal(parseMicroUsdc("18446744073709551615"), (1n << 64n) - 1n);
});

test("adversarial: x402 replay of a settled nonce is rejected (Base, Stellar, Solana)", async () => {
  const fac = new X402Facilitator();
  const bp = await basePayment();
  assert.equal(fac.settle(bp, req("eip155:84532", recipient), NOW).settled, true);
  assert.equal(fac.settle(bp, req("eip155:84532", recipient), NOW).reason, "nonce_replayed");
  assert.equal(fac.verify(bp, req("eip155:84532", recipient), NOW).reason, "nonce_replayed");
  for (const n of ["stellar:testnet", "solana:devnet"]) {
    const { p } = ed(n);
    assert.equal(fac.settle(p, req(n, "RECIPIENT"), NOW).settled, true, n);
    assert.equal(fac.settle(p, req(n, "RECIPIENT"), NOW).reason, "nonce_replayed", n);
  }
});

test("adversarial: Solana payment verifies; cross-chain replay Solana<->Stellar rejected", () => {
  const fac = new X402Facilitator();
  const { p } = ed("solana:devnet");
  assert.equal(fac.verify(p, req("solana:devnet", "RECIPIENT"), NOW).valid, true);
  // Present a Solana payment as Stellar (same Ed25519 family) -> network/asset mismatch or bad signature
  const asStellar = { ...structuredClone(p), network: "stellar:testnet", asset: NETWORKS["stellar:testnet"].usdcAsset };
  assert.equal(fac.verify(asStellar, req("stellar:testnet", "RECIPIENT"), NOW).valid, false);
  const s = ed("stellar:testnet");
  const asSol = { ...structuredClone(s.p), network: "solana:devnet", asset: NETWORKS["solana:devnet"].usdcAsset };
  assert.equal(fac.verify(asSol, req("solana:devnet", "RECIPIENT"), NOW).reason, "invalid_signature");
  // Wrong Solana USDC mint
  const wrongMint = { ...structuredClone(p), asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" };
  assert.equal(fac.verify(wrongMint, req("solana:devnet", "RECIPIENT"), NOW).reason, "asset_mismatch");
});

test("adversarial: Ed25519 payer cannot escape replay by relabelling 'from'", () => {
  const fac = new X402Facilitator();
  const { kp, auth, p } = ed("solana:devnet");
  assert.equal(fac.settle(p, req("solana:devnet", "RECIPIENT"), NOW).settled, true);
  const relabelAuth = { ...auth, from: "SOMEONE_ELSE" };
  const relabel = signSolanaPayment(kp.privateKey, relabelAuth);
  assert.equal(fac.settle(relabel, req("solana:devnet", "RECIPIENT"), NOW).reason, "nonce_replayed");
});

test("adversarial: expired, future-skew, over-long validity window rejected", async () => {
  const fac = new X402Facilitator();
  const p = await basePayment();
  assert.equal(fac.verify(p, req("eip155:84532", recipient), NOW + 300).reason, "expired");
  const future = await basePayment({ validAfter: NOW + 600, validBefore: NOW + 900 });
  assert.equal(fac.verify(future, req("eip155:84532", recipient), NOW).reason, "future_skew");
  const long = await basePayment({ validAfter: NOW - 30, validBefore: NOW + 30 * 24 * 3600 });
  assert.equal(fac.verify(long, req("eip155:84532", recipient), NOW).reason, "validity_window_too_long");
  const inverted = await basePayment({ validAfter: NOW + 10, validBefore: NOW - 10 });
  assert.equal(fac.verify(inverted, req("eip155:84532", recipient), NOW).reason, "invalid_time");
  const strTime = await basePayment();
  strTime.payload.authorization.validBefore = String(NOW + 300);
  assert.equal(fac.verify(strTime, req("eip155:84532", recipient), NOW).valid, false);
});

test("adversarial: wrong chain, wrong recipient, wrong asset rejected", async () => {
  const fac = new X402Facilitator();
  const p = await basePayment();
  assert.equal(fac.verify(p, req("eip155:8453", recipient), NOW).reason, "network_mismatch");
  // Signed on Sepolia, claimed as mainnet
  const claimed = { ...structuredClone(p), network: "eip155:8453", asset: NETWORKS["eip155:8453"].usdcAsset };
  assert.equal(fac.verify(claimed, { ...req("eip155:8453", recipient), asset: NETWORKS["eip155:8453"].usdcAsset }, NOW).valid, false);
  assert.equal(fac.verify(p, req("eip155:84532", other), NOW).reason, "recipient_mismatch");
  const badAsset = { ...structuredClone(p), asset: other };
  assert.equal(fac.verify(badAsset, req("eip155:84532", recipient), NOW).reason, "asset_mismatch");
  const proto = { ...structuredClone(p), network: "__proto__" };
  assert.equal(fac.verify(proto, { ...req("eip155:84532", recipient), network: "__proto__" }, NOW).valid, false);
  const ctor = { ...structuredClone(p), network: "constructor" };
  assert.equal(fac.verify(ctor, { ...req("eip155:84532", recipient), network: "constructor" }, NOW).valid, false);
});

test("adversarial: underpayment, overpayment, negative, zero, non-canonical and overflow amounts rejected", async () => {
  const fac = new X402Facilitator();
  const r = req("eip155:84532", recipient);
  assert.equal(fac.verify(await basePayment({ value: "999999" }), r, NOW).reason, "insufficient_amount");
  assert.equal(fac.verify(await basePayment({ value: "1000001" }), r, NOW).reason, "amount_not_exact");
  for (const [v, reason] of [["0", "invalid_amount"], ["01000000", "invalid_amount"], ["-1000000", "invalid_amount"], ["1.0", "invalid_amount"], ["1e6", "invalid_amount"]]) {
    // Tampered after signing -> rejected (signature no longer matches).
    const tampered = await basePayment();
    tampered.payload.authorization.value = v;
    assert.equal(fac.verify(tampered, r, NOW).valid, false, v);
    // Signed as-is by the payer -> rejected for the amount itself (except values EIP-712 cannot encode).
    if (v !== "-1000000" && v !== "1.0" && v !== "1e6") {
      const signed = await basePayment({ value: v });
      assert.equal(fac.verify(signed, r, NOW).reason, reason, "signed " + v);
    }
  }
  const big = await basePayment({ value: "18446744073709551616" });
  assert.equal(fac.verify(big, r, NOW).reason, "amount_overflow");
  for (const bad of ["-1", "0", "1.5", "01000000"]) {
    assert.equal(fac.verify(await basePayment(), { ...r, maxAmountRequired: bad }, NOW).reason, "invalid_required_amount", bad);
  }
});

test("adversarial: ECDSA signature malleability (high-s) rejected", async () => {
  const fac = new X402Facilitator();
  const p = await basePayment();
  const sig = ethers.Signature.from(p.payload.signature);
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const highS = N - BigInt(sig.s);
  const v2 = sig.v === 27 ? 28 : 27;
  const mal = structuredClone(p);
  mal.payload.signature = sig.r + highS.toString(16).padStart(64, "0") + v2.toString(16);
  assert.ok(highS > N / 2n);
  assert.ok(["malleable_signature", "invalid_signature"].includes(fac.verify(mal, req("eip155:84532", recipient), NOW).reason));
  assert.equal(fac.verify(mal, req("eip155:84532", recipient), NOW).valid, false);
  assert.equal(fac.settle(mal, req("eip155:84532", recipient), NOW).settled, false);
});

test("adversarial: malformed Ed25519 keys/signatures rejected without throwing", () => {
  const fac = new X402Facilitator();
  const { p } = ed("stellar:testnet");
  for (const der of ["", "00", "zz".repeat(44), "302a300506032b6570032100" + "00".repeat(31)]) {
    const q = structuredClone(p);
    q.payload.authorization.publicKeyDerHex = der;
    assert.equal(fac.verify(q, req("stellar:testnet", "RECIPIENT"), NOW).valid, false);
  }
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const q = structuredClone(p);
  q.payload.authorization.publicKeyDerHex = rsa.publicKey.export({ format: "der", type: "spki" }).toString("hex");
  assert.equal(fac.verify(q, req("stellar:testnet", "RECIPIENT"), NOW).reason, "invalid_public_key");
  const s = structuredClone(p);
  s.payload.signatureHex = s.payload.signatureHex + "00";
  assert.equal(fac.verify(s, req("stellar:testnet", "RECIPIENT"), NOW).reason, "invalid_signature");
  assert.equal(fac.verify(null, req("stellar:testnet", "RECIPIENT"), NOW).valid, false);
  assert.equal(fac.verify([], req("stellar:testnet", "RECIPIENT"), NOW).valid, false);
});

test("adversarial: bounded TTL nonce registry caps memory and never evicts live nonces", () => {
  let now = NOW;
  const store = new BoundedTtlNonceStore(3, 100, () => now);
  store.add("a", NOW + 50);
  store.add("b", NOW + 50);
  store.add("c", NOW + 50);
  assert.throws(() => store.add("d", NOW + 50), /nonce_store_full/);
  assert.equal(store.has("a"), true);
  now = NOW + 51;
  assert.equal(store.has("a"), false); // expired -> pruned
  store.add("d", now + 50);
  assert.equal(store.size(), 1);
});

// ---------------------------------------------------------------- challenges
function issue(reg, over = {}, now = NOW) {
  return reg.issue({ network: "eip155:84532", recipient, maxAmountMicroUsdc: "1000000", ...over }, now);
}

async function payFor(ch, over = {}) {
  const p = await basePayment({ to: ch.recipient, value: ch.maxAmountMicroUsdc, nonce: ch.nonce, validAfter: NOW - 5, validBefore: ch.expiresAt, ...over });
  p.challengeId = ch.challengeId;
  return p;
}

function binding(ch) {
  return { challengeId: ch.challengeId, network: ch.network, asset: ch.asset, recipient: ch.recipient, amountMicroUsdc: ch.maxAmountMicroUsdc, nonce: ch.nonce, expiresAt: ch.expiresAt };
}

test("challenge binds all fields and verifies + settles once", async () => {
  const reg = new ChallengeRegistry();
  const fac = new X402Facilitator();
  const ch = issue(reg);
  assert.equal(ch.chainId, 84532);
  assert.equal(ch.bindingHash, challengeBindingHash(ch));
  assert.equal(reg.check(ch, NOW).ok, true);
  const p = await payFor(ch);
  const r = req("eip155:84532", ch.recipient, ch.maxAmountMicroUsdc);
  assert.equal(fac.verify(p, r, NOW, binding(ch)).valid, true);
  assert.equal(fac.settle(p, r, NOW, binding(ch)).settled, true);
  assert.equal(reg.consume(ch.challengeId), true);
  assert.equal(reg.consume(ch.challengeId), false);
  assert.equal(reg.check(ch, NOW).reason, "challenge_replayed");
});

test("adversarial: tampering any challenge field is rejected", () => {
  const reg = new ChallengeRegistry();
  const ch = issue(reg);
  const tam = [
    { recipient: other }, { maxAmountMicroUsdc: "1" }, { chainId: 8453 }, { network: "eip155:8453" },
    { asset: NETWORKS["eip155:8453"].usdcAsset }, { nonce: "0x" + "00".repeat(32) }, { expiresAt: ch.expiresAt + 1000 },
    { bindingHash: "0x" + "00".repeat(32) }, { mac: "0x" + "00".repeat(32) }, { resource: "/other" },
  ];
  for (const t of tam) assert.equal(reg.check({ ...ch, ...t }, NOW).reason, "challenge_tampered", JSON.stringify(t));
  // attacker re-computes binding hash after tampering but cannot forge MAC
  const forged = { ...ch, recipient: other };
  forged.bindingHash = challengeBindingHash(forged);
  assert.equal(reg.check(forged, NOW).reason, "challenge_tampered");
  // challenge issued by a different facilitator instance (different HMAC key)
  const otherReg = new ChallengeRegistry();
  assert.equal(otherReg.check(ch, NOW).reason, "unknown_challenge");
});

test("adversarial: expired challenge, challenge replay, and payment not bound to challenge rejected", async () => {
  const reg = new ChallengeRegistry();
  const fac = new X402Facilitator();
  const ch = issue(reg, { ttlSeconds: 60 });
  assert.equal(reg.check(ch, NOW + 60).reason, "challenge_expired");
  const p = await payFor(ch);
  const r = req("eip155:84532", ch.recipient);
  assert.equal(fac.verify(p, r, NOW + 60, binding(ch)).reason, "challenge_expired");
  // payment without challengeId cannot satisfy a challenge
  const unbound = structuredClone(p);
  delete unbound.challengeId;
  assert.equal(fac.verify(unbound, r, NOW, binding(ch)).reason, "challenge_mismatch");
  // payment bound to a challenge cannot be settled outside challenge verification
  assert.equal(fac.verify(p, r, NOW).reason, "challenge_required");
  // payment using a different nonce than the challenge
  const wrongNonce = await payFor(ch, { nonce: "0x" + "c3".repeat(32) });
  assert.equal(fac.verify(wrongNonce, r, NOW, binding(ch)).reason, "challenge_nonce_mismatch");
  // payment to a different recipient than the challenge
  const wrongTo = await payFor(ch, { to: other });
  assert.equal(fac.verify(wrongTo, req("eip155:84532", other), NOW, binding(ch)).reason, "recipient_mismatch");
});

test("adversarial: challenge issuance validates network, amount, ttl and bounds capacity", () => {
  const reg = new ChallengeRegistry({ capacity: 2 });
  assert.throws(() => issue(reg, { network: "solana:mainnet" }), /unsupported_network/);
  for (const bad of ["-5", "0", "1.2", "01"]) assert.throws(() => issue(reg, { maxAmountMicroUsdc: bad }), /invalid_amount/);
  assert.throws(() => issue(reg, { ttlSeconds: 0 }), /invalid_ttl/);
  assert.throws(() => issue(reg, { ttlSeconds: 100000 }), /invalid_ttl/);
  assert.throws(() => issue(reg, { recipient: "<script>" }), /invalid_recipient/);
  issue(reg); issue(reg);
  assert.throws(() => reg.issue({ network: "eip155:84532", recipient, maxAmountMicroUsdc: "5" }, NOW), /challenge_capacity_exceeded/);
  // after expiry, capacity frees up
  reg.issue({ network: "eip155:84532", recipient, maxAmountMicroUsdc: "5" }, NOW + 1000);
});

test("challenge works for Stellar Testnet and Solana Devnet", () => {
  const reg = new ChallengeRegistry();
  const fac = new X402Facilitator();
  for (const [n, chainId, rcpt] of [["stellar:testnet", 2001, "GRECIPIENT"], ["solana:devnet", 900, "SOLRECIPIENT"]]) {
    const ch = reg.issue({ network: n, recipient: rcpt, maxAmountMicroUsdc: "1000000" }, NOW);
    assert.equal(ch.chainId, chainId);
    const { kp, der } = ed(n);
    const auth = { from: "PAYER", to: rcpt, value: "1000000", validAfter: NOW - 5, validBefore: ch.expiresAt, nonce: ch.nonce, publicKeyDerHex: der };
    const p = n === "solana:devnet" ? signSolanaPayment(kp.privateKey, auth) : signStellarPayment(kp.privateKey, n, auth);
    p.challengeId = ch.challengeId;
    const r = req(n, rcpt);
    assert.equal(fac.settle(p, r, NOW, binding(ch)).settled, true, n);
    assert.equal(fac.settle(p, r, NOW, binding(ch)).reason, "nonce_replayed", n);
  }
});
