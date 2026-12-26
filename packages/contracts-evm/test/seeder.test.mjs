// Adversarial tests for CiphDocksV2LpSeeder on a local EVM (Base Sepolia chain id 84532).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { Common, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "../../../node_modules/.pnpm/@ethereumjs+block@10.2.0/node_modules/@ethereumjs/block/dist/esm/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ART = resolve(HERE, "../artifacts");
const artifact = (n) => JSON.parse(readFileSync(resolve(ART, n + ".json"), "utf8"));

const keys = {
  escrow: "0x" + "e1".repeat(32),
  stranger: "0x" + "d1".repeat(32),
};
const wallets = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, new ethers.Wallet(v)]));
const addr = Object.fromEntries(Object.entries(wallets).map(([k, w]) => [k, w.address]));

let vm, common, currentBlock, currentTime = 1_800_000_000n;
const caller = createAddressFromString("0x" + "11".repeat(20));

async function setTime(ts) {
  currentTime = BigInt(ts);
  currentBlock = createBlock({ header: { timestamp: currentTime, number: 1n, gasLimit: 30_000_000n } }, { common });
}

async function deploy(name, args = []) {
  const art = artifact(name);
  const iface = new ethers.Interface(art.abi);
  const data = art.bytecode + (args.length ? iface.encodeDeploy(args).slice(2) : "");
  const res = await vm.evm.runCall({ caller, data: hexToBytes(data), gasLimit: 30_000_000n, block: currentBlock });
  if (res.execResult.exceptionError) throw new Error("deploy " + name + " failed: " + res.execResult.exceptionError.error);
  return { address: res.createdAddress.toString(), iface, name };
}

async function send(c, fn, args = [], from = "stranger") {
  const data = c.iface.encodeFunctionData(fn, args);
  const res = await vm.evm.runCall({
    caller: createAddressFromString(addr[from] ?? from),
    to: createAddressFromString(c.address),
    data: hexToBytes(data),
    gasLimit: 30_000_000n,
    block: currentBlock,
  });
  if (res.execResult.exceptionError) {
    let reason = res.execResult.exceptionError.error;
    const ret = bytesToHex(res.execResult.returnValue);
    if (ret && ret !== "0x") {
      try { reason = c.iface.parseError(ret)?.name ?? ret; } catch { reason = ret.slice(0, 10); }
    }
    return { ok: false, reason };
  }
  const decoded = c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  return { ok: true, value: decoded.length === 1 ? decoded[0] : decoded };
}

async function must(c, fn, args = [], from = "stranger") {
  const r = await send(c, fn, args, from);
  assert.equal(r.ok, true, fn + " failed: " + r.reason);
  return r.value;
}

async function expectRevert(c, fn, args, from, reason) {
  const r = await send(c, fn, args, from);
  assert.equal(r.ok, false, fn + " unexpectedly succeeded");
  if (reason) assert.equal(r.reason, reason, fn + " reverted with " + r.reason);
}

const bal = async (token, who) => must(token, "balanceOf", [addr[who] ?? who]);

test.before(async () => {
  common = new Common({ chain: { ...((await import("@ethereumjs/common")).Sepolia), chainId: 84532, name: "base-sepolia" }, hardfork: Hardfork.Cancun });
  vm = await createVM({ common });
  await setTime(currentTime);
});

async function fixture() {
  const usdc = await deploy("MockERC20", ["USDC"]);
  const launch = await deploy("MockERC20", ["LAUNCH"]);
  const factory = await deploy("MockV2Factory");
  const router = await deploy("MockV2Router", [factory.address]);
  // Deploy seeder first with escrow unset, then bind the escrow EOA used as the only caller.
  const seeder = await deploy("CiphDocksV2LpSeeder", [ethers.ZeroAddress, router.address, factory.address, usdc.address]);
  await must(seeder, "bindEscrow", [addr.escrow], "0x" + "11".repeat(20));
  await must(usdc, "mint", [addr.escrow, 1_000_000n]);
  await must(launch, "mint", [addr.escrow, 1_000_000n]);
  await must(usdc, "approve", [seeder.address, ethers.MaxUint256], "escrow");
  await must(launch, "approve", [seeder.address, ethers.MaxUint256], "escrow");
  return { usdc, launch, factory, router, seeder };
}

test("seeder: escrow seeds pair, LP goes to escrow, residuals return", async () => {
  const { usdc, launch, factory, router, seeder } = await fixture();
  await must(router, "setMode", [2]); // partial fill returns half
  const escrowUsdcBefore = await bal(usdc, "escrow");
  const escrowTokBefore = await bal(launch, "escrow");
  await must(seeder, "seed", [launch.address, usdc.address, 1_000n, 2_000n], "escrow");
  const pair = await must(factory, "getPair", [usdc.address, launch.address]);
  const pairC = { address: pair, iface: launch.iface };
  assert.equal(await bal(pairC, addr.escrow), 1_500n); // half of 1000 + half of 2000
  assert.equal(escrowUsdcBefore - (await bal(usdc, "escrow")), 1_000n);
  assert.equal(escrowTokBefore - (await bal(launch, "escrow")), 500n);
  assert.equal(await bal(usdc, seeder.address), 0n);
  assert.equal(await bal(launch, seeder.address), 0n);
  assert.equal(await must(usdc, "allowance", [seeder.address, router.address]), 0n);
  assert.equal(await must(launch, "allowance", [seeder.address, router.address]), 0n);
});

test("EXPLOIT: unauthorized caller cannot seed or configure", async () => {
  const { usdc, launch, seeder } = await fixture();
  await expectRevert(seeder, "seed", [launch.address, usdc.address, 100n, 100n], "stranger", "Unauthorized");
  await expectRevert(seeder, "seedLp", [launch.address, 100n, 100n, 0n, 0n, 0n, currentTime + 100n], "stranger", "Unauthorized");
  await expectRevert(seeder, "configure", [1n, 1n, 1n, 60n], "stranger", "Unauthorized");
  await expectRevert(seeder, "bindEscrow", [addr.stranger], "stranger", "Unauthorized");
});

test("EXPLOIT: malicious router minting zero LP is rejected", async () => {
  const { usdc, launch, router, seeder } = await fixture();
  await must(router, "setMode", [1]);
  await expectRevert(seeder, "seed", [launch.address, usdc.address, 100n, 100n], "escrow", "Slippage");
});

test("EXPLOIT: factory returning USDC as the pair is rejected", async () => {
  const { usdc, launch, factory, seeder } = await fixture();
  await must(factory, "setOverride", [usdc.address]);
  await expectRevert(seeder, "seed", [launch.address, usdc.address, 100n, 100n], "escrow", "InvalidPair");
});

test("EXPLOIT: slippage floor rejects a partial fill below minLpOut", async () => {
  const { usdc, launch, seeder } = await fixture();
  await must(seeder, "configure", [0n, 0n, 10_000n, 0n], "escrow");
  await expectRevert(seeder, "seed", [launch.address, usdc.address, 100n, 100n], "escrow", "Slippage");
});

test("EXPLOIT: expired deadline is rejected", async () => {
  const { launch, seeder } = await fixture();
  await expectRevert(seeder, "seedLp", [launch.address, 100n, 100n, 0n, 0n, 0n, currentTime - 1n], "escrow", "DeadlinePassed");
});

test("EXPLOIT: reentrant callback during addLiquidity cannot re-enter seed", async () => {
  const { usdc, launch, router, seeder } = await fixture();
  await must(router, "setMode", [3]);
  const data = seeder.iface.encodeFunctionData("seed", [launch.address, usdc.address, 10n, 10n]);
  await must(router, "setReenter", [seeder.address, data]);
  await must(seeder, "seed", [launch.address, usdc.address, 100n, 100n], "escrow");
  assert.equal(await must(router, "lastReenterOk"), false);
});
