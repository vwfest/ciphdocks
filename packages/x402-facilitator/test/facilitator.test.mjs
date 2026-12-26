import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { ethers } from "ethers";
import {
  NETWORKS,
  X402Facilitator,
  signBaseEip3009Payment,
  signStellarPayment,
  encodePaymentHeader,
  decodePaymentHeader,
} from "../src/index.ts";

const NOW = 1_800_000_000;
const BASE_NET = "eip155:84532";
const STELLAR_NET = "stellar:testnet";

const payerWallet = new ethers.Wallet("0x" + "22".repeat(32));
const otherWallet = new ethers.Wallet("0x" + "33".repeat(32));
const recipientEvm = new ethers.Wallet("0x" + "44".repeat(32)).address;

const baseReq = {
  scheme: "exact",
  network: BASE_NET,
  asset: NETWORKS[BASE_NET].usdcAsset,
  payTo: recipientEvm,
  maxAmountRequired: "1000000", // 1 USDC
  resource: "/api/scout/launch-scan",
};

test("Base EIP-3009 USDC payment verifies and settles once; replay is rejected", async () => {
  const fac = new X402Facilitator();
  const payload = await signBaseEip3009Payment(payerWallet, BASE_NET, {
    from: payerWallet.address,
    to: recipientEvm,
    value: "1000000",
    validAfter: NOW - 60,
    validBefore: NOW + 300,
    nonce: "0x" + "aa".repeat(32),
  });

  const v = fac.verify(payload, baseReq, NOW);
  assert.equal(v.valid, true);
  assert.equal(v.payer.toLowerCase(), payerWallet.address.toLowerCase());
  assert.equal(v.amount, 1_000_000n);

  const s1 = fac.settle(payload, baseReq, NOW);
  assert.equal(s1.settled, true);
  assert.ok(s1.txRef.startsWith("0x"));

  // Replay with same nonce must fail
  const s2 = fac.settle(payload, baseReq, NOW);
  assert.equal(s2.settled, false);
  assert.equal(s2.reason, "nonce_replayed");
});

test("Base EIP-3009 rejects wrong recipient, insufficient amount, expired, wrong network, tampered sig", async () => {
  const fac = new X402Facilitator();
  const baseAuth = {
    from: payerWallet.address,
    to: recipientEvm,
    value: "1000000",
    validAfter: NOW - 60,
    validBefore: NOW + 300,
    nonce: "0x" + "bb".repeat(32),
  };

  // Wrong recipient
  const badTo = await signBaseEip3009Payment(payerWallet, BASE_NET, { ...baseAuth, to: otherWallet.address });
  assert.equal(fac.verify(badTo, baseReq, NOW).reason, "recipient_mismatch");

  // Insufficient amount
  const lowAmt = await signBaseEip3009Payment(payerWallet, BASE_NET, { ...baseAuth, value: "999999" });
  assert.equal(fac.verify(lowAmt, baseReq, NOW).reason, "insufficient_amount");

  // Expired
  const valid = await signBaseEip3009Payment(payerWallet, BASE_NET, baseAuth);
  assert.equal(fac.verify(valid, baseReq, NOW + 300).reason, "expired");
  assert.equal(fac.verify(valid, baseReq, NOW - 61).reason, "not_yet_valid");

  // Wrong network (signed for Base Sepolia, verified against Base Mainnet)
  const mainnetReq = { ...baseReq, network: "eip155:8453", asset: NETWORKS["eip155:8453"].usdcAsset };
  assert.equal(fac.verify(valid, mainnetReq, NOW).reason, "network_mismatch");

  // Forged signer (otherWallet signs claiming from = payerWallet)
  const forged = await signBaseEip3009Payment(otherWallet, BASE_NET, baseAuth);
  assert.equal(fac.verify(forged, baseReq, NOW).reason, "invalid_signature");
});

test("Stellar Ed25519 USDC payment verifies, settles, and rejects replay & tampering", () => {
  const fac = new X402Facilitator();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubDerHex = publicKey.export({ format: "der", type: "spki" }).toString("hex");
  const stellarReq = {
    scheme: "exact",
    network: STELLAR_NET,
    asset: NETWORKS[STELLAR_NET].usdcAsset,
    payTo: "GCTEST_RECIPIENT_CIPHDOCKS",
    maxAmountRequired: "500000", // 0.5 USDC
    resource: "/api/scout/sdex-quote",
  };
  const payload = signStellarPayment(privateKey, STELLAR_NET, {
    from: "GCTEST_PAYER_AGENT",
    to: stellarReq.payTo,
    value: "500000",
    validAfter: NOW - 10,
    validBefore: NOW + 120,
    nonce: "0x" + "cc".repeat(32),
    publicKeyDerHex: pubDerHex,
  });

  // Round-trip base64url header encoding
  const decoded = decodePaymentHeader(encodePaymentHeader(payload));
  assert.deepEqual(decoded, payload);

  const s1 = fac.settle(decoded, stellarReq, NOW);
  assert.equal(s1.settled, true);
  assert.equal(s1.amount, 500_000n);

  // Replay rejected
  assert.equal(fac.settle(decoded, stellarReq, NOW).reason, "nonce_replayed");

  // Tampered amount rejected
  const tampered = structuredClone(payload);
  tampered.payload.authorization.nonce = "0x" + "dd".repeat(32);
  tampered.payload.authorization.value = "900000";
  assert.equal(fac.verify(tampered, stellarReq, NOW).reason, "invalid_signature");
});
