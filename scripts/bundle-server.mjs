import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const candidates = [
  path.join(root, "node_modules/.pnpm/node_modules/esbuild/bin/esbuild"),
  path.join(root, "packages/web/node_modules/esbuild/bin/esbuild"),
  path.join(root, "node_modules/esbuild/bin/esbuild"),
];

function findEsbuild() {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  const pnpmDir = path.join(root, "node_modules/.pnpm");
  if (fs.existsSync(pnpmDir)) {
    for (const name of fs.readdirSync(pnpmDir)) {
      if (!name.startsWith("esbuild@")) continue;
      const bin = path.join(pnpmDir, name, "node_modules/esbuild/bin/esbuild");
      if (fs.existsSync(bin)) return bin;
    }
  }
  return null;
}

const esbuild = findEsbuild();
if (!esbuild) {
  console.error("esbuild not found; cannot bundle production server");
  process.exit(1);
}

const outfile = path.join(root, "server/bundle.mjs");
const result = spawnSync(esbuild, [
  path.join(root, "server/index.mjs"),
  "--bundle",
  "--platform=node",
  "--format=esm",
  "--target=node20",
  "--outfile=" + outfile,
  "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
], { stdio: "inherit", cwd: root });

if (result.status !== 0) process.exit(result.status ?? 1);
console.log("bundled server -> server/bundle.mjs");

const vercelOutfile = path.join(root, "server/vercel-bundle.mjs");
const vercelResult = spawnSync(esbuild, [
  path.join(root, "server/vercel-handler.mjs"),
  "--bundle",
  "--platform=node",
  "--format=esm",
  "--target=node20",
  "--outfile=" + vercelOutfile,
  "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
], { stdio: "inherit", cwd: root });

if (vercelResult.status !== 0) process.exit(vercelResult.status ?? 1);
console.log("bundled Vercel handler -> server/vercel-bundle.mjs");
