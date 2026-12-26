// Test harness: compiles CiphDocksBidVerifier.sol with solc and deploys it to
// a local EVM (@ethereumjs/vm) so the generated verifier is exercised for real.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { Common, Hardfork, Mainnet } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes } from "@ethereumjs/util";

const require = createRequire(import.meta.url);
const solc = require("solc");

export function compileSolidity(sourcePath) {
  const source = readFileSync(sourcePath, "utf8");
  const input = JSON.stringify({
    language: "Solidity",
    sources: { "CiphDocksBidVerifier.sol": { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  });
  const output = JSON.parse(solc.compile(input));
  const errors = (output.errors || []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const contracts = output.contracts["CiphDocksBidVerifier.sol"];
  const name = Object.keys(contracts)[0];
  const c = contracts[name];
  return { name, abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, compiler: solc.version() };
}

export async function deployVerifier(sourcePath) {
  const compiled = compileSolidity(sourcePath);
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const caller = createAddressFromString("0x" + "11".repeat(20));
  const deploy = await vm.evm.runCall({
    caller,
    data: hexToBytes(compiled.bytecode),
    gasLimit: 30_000_000n,
  });
  if (deploy.execResult.exceptionError) {
    throw new Error("deploy failed: " + deploy.execResult.exceptionError.error);
  }
  const address = deploy.createdAddress;
  const iface = new ethers.Interface(compiled.abi);

  async function verify(calldata) {
    const data = iface.encodeFunctionData("verifyProof", [
      calldata.pA,
      calldata.pB,
      calldata.pC,
      calldata.pubSignals,
    ]);
    const res = await vm.evm.runCall({
      caller,
      to: address,
      data: hexToBytes(data),
      gasLimit: 30_000_000n,
    });
    if (res.execResult.exceptionError) {
      return { ok: false, reverted: true, error: res.execResult.exceptionError.error };
    }
    const [ok] = iface.decodeFunctionResult("verifyProof", "0x" + Buffer.from(res.execResult.returnValue).toString("hex"));
    return { ok: Boolean(ok), reverted: false, gasUsed: res.execResult.executionGasUsed };
  }

  return { compiled, address: address.toString(), verify };
}
