import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const evmArtifact = path.join(root, "packages/contracts-evm/artifacts/CiphDocksAuctionEscrow.json");
if (!fs.existsSync(evmArtifact)) {
  run(process.execPath, [path.join(root, "packages/contracts-evm/scripts/compile.mjs")]);
}

const webDist = path.join(root, "packages/web/dist/index.html");
const serverBundle = path.join(root, "server/bundle.mjs");
const vercelBundle = path.join(root, "server/vercel-bundle.mjs");

if (!fs.existsSync(webDist)) {
  run("pnpm", ["--filter", "@ciphdocks/web", "build"]);
}
if (!fs.existsSync(serverBundle) || !fs.existsSync(vercelBundle)) {
  run(process.execPath, [path.join(root, "scripts/bundle-server.mjs")]);
}
