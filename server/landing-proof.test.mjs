import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fetchLandingProof, PROOF_ACCOUNTS } from "../packages/web/src/solana/landing-proof.ts";

const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/landing-devnet.json", import.meta.url), "utf8"));

function mock(data = fixture, status = 200) {
  return (async (url, init) => {
    assert.equal(url, "https://api.devnet.solana.com");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.method, "getMultipleAccounts");
    assert.deepEqual(body.params[0].slice(0, 4), PROOF_ACCOUNTS.map((a) => a.address));
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  });
}

test("landing proof reads and decodes Solana Devnet accounts", async () => {
  const proof = await fetchLandingProof(undefined, mock());
  assert.equal(proof.slot, fixture.result.context.slot);
  assert.deepEqual(proof.accounts.map((a) => a.status), ["verified", "verified", "verified", "verified"]);
  assert.deepEqual(proof.accounts.map((a) => a.bytes), [36, 83, 2235, 171]);
  assert.ok(proof.accounts.every((a) => a.ownerMatches));
  assert.deepEqual(proof.mint, { supply: "1,000,000", auctionPercent: "30%", mintRevoked: true, freezeRevoked: true });
  assert.match(proof.accounts[3].detail, /365-day cliff/);
});

test("landing proof does not verify missing, mismatched, or malformed accounts", async () => {
  const data = structuredClone(fixture);
  data.result.value[0].executable = false;
  data.result.value[1].owner = "11111111111111111111111111111111";
  data.result.value[2] = null;
  data.result.value[3].data = ["AA==", "base64"];
  const proof = await fetchLandingProof(undefined, mock(data));
  assert.deepEqual(proof.accounts.map((a) => a.status), ["mismatch", "mismatch", "missing", "mismatch"]);
  assert.equal(proof.accounts[1].ownerMatches, false);
});

test("landing proof rejects rate limits and invalid RPC responses", async () => {
  await assert.rejects(fetchLandingProof(undefined, mock({}, 429)), /429/);
  await assert.rejects(fetchLandingProof(undefined, mock({ error: { code: -32005, message: "rate limited" } })), /invalid response/);
  await assert.rejects(fetchLandingProof(undefined, mock({ result: { context: { slot: 1 }, value: [] } })), /invalid response/);
});

test("all hosting configurations allow only same-origin and Solana Devnet RPC connections", () => {
  const expected = "connect-src 'self' https://api.devnet.solana.com;";
  for (const file of ["../vercel.json", "./index.mjs", "./vercel-handler.mjs"]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(source.includes(expected), file);
  }
});
