// Compiles all CiphDocks Solidity contracts with solc (viaIR, optimizer).
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const solc = require("solc");

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(here, "../contracts");
const out = resolve(here, "../artifacts");
mkdirSync(out, { recursive: true });

const sources = {};
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sol"))) {
  sources[f] = { content: readFileSync(resolve(dir, f), "utf8") };
}
const testDir = resolve(dir, "test");
for (const f of readdirSync(testDir).filter((f) => f.endsWith(".sol"))) {
  sources["test/" + f] = { content: readFileSync(resolve(testDir, f), "utf8") };
}
const input = {
  language: "Solidity",
  sources,
  settings: {
    viaIR: true,
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
};
const output = JSON.parse(solc.compile(JSON.stringify(input)));
const errors = (output.errors || []).filter((e) => e.severity === "error");
const warnings = (output.errors || []).filter((e) => e.severity !== "error");
for (const w of warnings) console.log("warning:", w.formattedMessage.split("\n")[0]);
if (errors.length) {
  for (const e of errors) console.error(e.formattedMessage);
  process.exit(1);
}
for (const [file, contracts] of Object.entries(output.contracts)) {
  for (const [name, c] of Object.entries(contracts)) {
    writeFileSync(resolve(out, name + ".json"), JSON.stringify({
      contractName: name,
      source: file,
      compiler: solc.version(),
      abi: c.abi,
      bytecode: "0x" + c.evm.bytecode.object,
    }, null, 2));
    console.log("compiled", name, "bytes", c.evm.deployedBytecode.object.length / 2);
  }
}
