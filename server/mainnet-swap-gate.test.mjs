import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainnetSwapEnabled, resolveAppTab } from "../packages/web/src/mainnet-swap.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.join(root, "packages/web");
const requireWeb = createRequire(path.join(web, "package.json"));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ciphdocks-swap-gate-"));
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const outbound = [];

delete process.env.VERCEL;
delete process.env.CIPHDOCKS_PERSISTENT_DB_PATH;
for (const key of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN"]) {
  delete process.env[key];
}
process.env.CIPHDOCKS_DB_PATH = ":memory:";
delete process.env.ENABLE_MAINNET_SWAP;

globalThis.fetch = async (...args) => {
  outbound.push(String(args[0]));
  throw new Error("unexpected outbound request");
};

const load = (p) => import(pathToFileURL(path.join(root, p)).href);
const { handleRequest } = await load("server/index.mjs");
const { default: vercel } = await load("server/vercel-handler.mjs");
const { default: bundledServer } = await (async () => {
  const m = await load("server/bundle.mjs");
  return { default: m.handleRequest };
})();
const { default: bundledVercel } = await load("api/index.mjs");

const routes = ["tokens", "balances", "quote", "build-tx", "broadcast", "status", "validate-token"];
const disabledValues = [undefined, "", "false", "1", "TRUE", "True", " true", "true ", "yes"];
const servers = [];
const entries = {};

function setFlag(value) {
  if (value === undefined) delete process.env.ENABLE_MAINNET_SWAP;
  else process.env.ENABLE_MAINNET_SWAP = value;
}

for (const [name, handler] of Object.entries({ direct: handleRequest, vercel, bundledServer, bundledVercel })) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  entries[name] = server.address().port;
}

test.after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  fs.rmSync(temp, { recursive: true, force: true });
});

function request(port, method, urlPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (body !== undefined) {
      h["content-type"] ??= "application/json";
      h["content-length"] = String(Buffer.byteLength(body));
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.setTimeout(10000, () => req.destroy(new Error("request timeout")));
    req.end(body);
  });
}

function variants(name, p) {
  if (name === "direct" || name === "bundledServer") return [p];
  const captured = p.slice("/api/".length);
  const out = [p];
  if (/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(captured) || /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(captured)) {
    out.push(p + "?__ciphdocks_route=" + captured);
    out.push("/api/index?__ciphdocks_route=" + captured);
    out.push("/api/index.mjs?__ciphdocks_route=" + captured);
  }
  return out;
}

function assertDisabled(res, method, label) {
  assert.equal(res.status, 503, label + " -> " + res.text);
  assert.equal(res.headers["cache-control"], "no-store", label);
  assert.match(res.headers["content-type"], /application\/json/, label);
  if (method === "HEAD") assert.equal(res.text, "", label);
  else assert.deepEqual(res.json, { error: "mainnet_swap_disabled" }, label);
}

for (const value of disabledValues) {
  test("Mainnet Swap is locked down when ENABLE_MAINNET_SWAP is " + (value === undefined ? "unset" : JSON.stringify(value)), async () => {
    setFlag(value);
    outbound.length = 0;
    for (const [name, port] of Object.entries(entries)) {
      for (const route of routes) {
        for (const p of variants(name, "/api/swap/" + route)) {
          for (const method of ["GET", "POST", "HEAD"]) {
            const res = await request(port, method, p, method === "POST" ? { body: "{}" } : {});
            assertDisabled(res, method, name + " " + method + " " + p);
          }
        }
      }
      for (const p of ["/api/health", "/api/x402/health", "/api/deployments"]) {
        const res = await request(port, "GET", p);
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.mainnetSwapEnabled, false, name + " " + p);
      }
    }
    assert.deepEqual(outbound, []);
  });
}

test("disabled gate covers unknown swap routes, path variants, and attempted overrides", async () => {
  setFlag(undefined);
  outbound.length = 0;
  const paths = [
    "/api/swap", "/api/swap/", "/api/swap/unknown", "/api/swap/tokens/",
    "/API/SWAP/tokens", "/api//swap/tokens",
    "/api/%73wap/tokens", "/api/swap%2Ftokens",
    "/api/swap/tokens?ENABLE_MAINNET_SWAP=true&VITE_ENABLE_MAINNET_SWAP=true",
  ];
  for (const p of paths) {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const res = await request(entries.direct, method, p, {
        headers: { "x-enable-mainnet-swap": "true", origin: "https://example.invalid" },
        ...(method === "POST" ? { body: "not-json" } : {}),
      });
      assertDisabled(res, method, method + " " + p);
    }
  }
  for (const name of ["vercel", "bundledVercel"]) {
    for (const captured of ["swap", "swap/", "swap/unknown"]) {
      const p = "/api/index?__ciphdocks_route=" + captured;
      assertDisabled(await request(entries[name], "POST", p, { body: "not-json" }), "POST", name + " " + p);
    }
    // Conflicting rewrite parameters must not reach an enabled swap handler.
    const conflict = await request(entries[name], "GET", "/api/health?__ciphdocks_route=swap/tokens");
    assert.equal(conflict.status, 400);
  }
  const config = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  assert.deepEqual(fs.readdirSync(path.join(root, "api")), ["index.mjs"]);
  assert.equal(config.rewrites[0].source, "/api/:__ciphdocks_route(.*)");
  assert.equal(config.rewrites[0].destination, "/api/index?__ciphdocks_route=:__ciphdocks_route");
  assert.deepEqual(outbound, []);
});

test("ENABLE_MAINNET_SWAP=true restores every swap route on local and Vercel handlers", async () => {
  setFlag("true");
  outbound.length = 0;
  for (const [name, port] of Object.entries(entries)) {
    for (const route of routes) {
      for (const p of variants(name, "/api/swap/" + route)) {
        if (route === "tokens") {
          const res = await request(port, "GET", p + (p.includes("?") ? "&" : "?") + "chain=solana");
          assert.equal(res.status, 200, name + " " + p + " -> " + res.text);
          assert.ok(JSON.stringify(res.json).includes("SOL"));
        } else {
          const method = route === "balances" ? "GET" : "POST";
          const res = await request(port, method, p, method === "POST" ? { body: "{}" } : {});
          assert.equal(res.status, 400, name + " " + method + " " + p + " -> " + res.text);
          assert.notEqual(res.json.error, "mainnet_swap_disabled");
        }
      }
    }
    for (const p of ["/api/health", "/api/x402/health", "/api/deployments"]) {
      const res = await request(port, "GET", p);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.mainnetSwapEnabled, true, name + " " + p);
    }
  }
  // Disabling again takes effect immediately on the same running server.
  setFlag(undefined);
  assertDisabled(await request(entries.direct, "GET", "/api/swap/tokens"), "GET", "disabled again");
  assert.deepEqual(outbound, []);
});

test("frontend flag is strict and disabled Swap deep links fall back to Launches", () => {
  for (const value of [...disabledValues, null, true, 1, {}, []]) {
    assert.equal(isMainnetSwapEnabled(value), false);
    assert.equal(resolveAppTab("swap", isMainnetSwapEnabled(value)), "launches");
    assert.equal(resolveAppTab("SWAP", isMainnetSwapEnabled(value)), "launches");
  }
  assert.equal(isMainnetSwapEnabled("true"), true);
  assert.equal(resolveAppTab("swap", true), "swap");
  assert.equal(resolveAppTab(null, false), "launches");
  assert.equal(resolveAppTab("agents", false), "agents");
  assert.equal(resolveAppTab("unknown", false), "launches");
});

function findEsbuild() {
  const candidates = [
    path.join(root, "node_modules/.pnpm/node_modules/esbuild"),
    path.join(web, "node_modules/esbuild"),
    path.join(root, "node_modules/esbuild"),
  ];
  const pnpm = path.join(root, "node_modules/.pnpm");
  if (fs.existsSync(pnpm)) {
    for (const name of fs.readdirSync(pnpm)) {
      if (name.startsWith("esbuild@")) candidates.push(path.join(pnpm, name, "node_modules/esbuild"));
    }
  }
  const found = candidates.find((p) => fs.existsSync(path.join(p, "package.json")));
  assert.ok(found, "existing esbuild installation is required");
  return createRequire(path.join(found, "package.json"))(found);
}

for (const value of [undefined, "true", "TRUE"]) {
  test("frontend build and rendered UI with VITE_ENABLE_MAINNET_SWAP " + (value === undefined ? "unset" : JSON.stringify(value)), async () => {
    const enabled = value === "true";
    const vite = await import(pathToFileURL(requireWeb.resolve("vite")).href);
    const previous = process.env.VITE_ENABLE_MAINNET_SWAP;
    if (value === undefined) delete process.env.VITE_ENABLE_MAINNET_SWAP;
    else process.env.VITE_ENABLE_MAINNET_SWAP = value;

    const outDir = path.join(temp, "web-" + String(value));
    try {
      await vite.build({
        root: web,
        configFile: path.join(web, "vite.config.ts"),
        logLevel: "error",
        build: { outDir, emptyOutDir: true },
      });
    } finally {
      if (previous === undefined) delete process.env.VITE_ENABLE_MAINNET_SWAP;
      else process.env.VITE_ENABLE_MAINNET_SWAP = previous;
    }

    const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
    const assets = fs.readdirSync(path.join(outDir, "assets"));
    const js = assets.filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(outDir, "assets", f), "utf8")).join("\n");
    if (enabled) {
      assert.match(html, /verified DEX swap/);
      assert.match(js, /Verified Swaps/);
    } else {
      assert.doesNotMatch(html, /swap/i);
      assert.doesNotMatch(js, /Verified Swaps|Client-verified swaps|Mainnet · Swap/);
    }

    // Render the real App component for the default URL and a Swap deep link.
    const esbuild = findEsbuild();
    const outfile = path.join(temp, "app-" + String(value) + ".cjs");
    await esbuild.build({
      stdin: {
        contents: 'import React from "react"; import { renderToString } from "react-dom/server"; import { App } from "./src/App.tsx"; export const render = () => renderToString(React.createElement(App));',
        resolveDir: web,
        loader: "tsx",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      jsx: "automatic",
      define: {
        "import.meta.env.VITE_ENABLE_MAINNET_SWAP": value === undefined ? "undefined" : JSON.stringify(value),
        "process.env.NODE_ENV": '"production"',
      },
      loader: { ".css": "empty" },
      logLevel: "silent",
      outfile,
    });
    const app = createRequire(outfile)(outfile);
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    const oldWindow = globalThis.window;
    try {
      for (const search of ["", "?tab=overview", "?tab=launches", "?tab=agents", "?tab=swap", "?tab=SWAP"]) {
        globalThis.window = {
          location: { search, href: "http://localhost/" + search },
          localStorage: { getItem: () => null, setItem: () => {} },
          matchMedia: () => ({ matches: false }),
        };
        const rendered = app.render();
        const overview = search === "" || search === "?tab=overview";
        assert.match(rendered, /id="tab-overview"/);
        if (overview) {
          assert.match(rendered, /id="panel-overview"/);
          assert.doesNotMatch(rendered, /id="panel-launches"|id="panel-agents"|id="panel-swap"/);
        }
        if (enabled) {
          assert.match(rendered, /id="tab-swap"/);
          if (!overview) {
            assert.match(rendered, /Verified Swaps/);
            assert.match(rendered, /Client-verified swaps/);
          }
          if (overview) {
            assert.match(rendered, /Devnet \/ Testnet Only · Experimental &amp; Unaudited/);
          } else {
            assert.doesNotMatch(rendered, /Devnet \/ Testnet Only/);
          }
          if (search.toLowerCase() === "?tab=swap") {
            assert.match(rendered, /id="panel-swap"/);
            assert.match(rendered, /Mainnet · Swap/);
          } else if (!overview && search !== "?tab=agents") {
            assert.match(rendered, /id="panel-launches"/);
          }
        } else {
          assert.doesNotMatch(rendered, /id="tab-swap"|id="panel-swap"|Mainnet · Swap/);
          assert.doesNotMatch(rendered, /Verified Swaps|Client-verified swaps|multi-chain swaps/i);
          assert.match(rendered, /Devnet \/ Testnet Only · Experimental &amp; Unaudited/);
          if (!overview) {
            assert.match(rendered, search === "?tab=agents" ? /id="panel-agents"/ : /id="panel-launches"/);
          }
        }
      }
    } finally {
      if (hadWindow) globalThis.window = oldWindow;
      else delete globalThis.window;
    }
  });
}
