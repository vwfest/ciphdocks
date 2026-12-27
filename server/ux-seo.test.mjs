// SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.join(root, "packages/web");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const requireWeb = createRequire(path.join(web, "package.json"));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ciphdocks-ux-seo-"));
const load = (p) => import(pathToFileURL(path.join(root, p)).href);

const previousDb = process.env.CIPHDOCKS_DB_PATH;
process.env.CIPHDOCKS_DB_PATH = ":memory:";
const { handleRequest } = await load("server/index.mjs");
const bundled = await load("server/bundle.mjs");

const servers = [];
async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return server.address().port;
}
const direct = await listen(handleRequest);

// Vercel serves files from outputDirectory on its CDN before applying rewrites.
const config = JSON.parse(read("vercel.json"));
const vercelTypes = { ".txt": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8", ".html": "text/html; charset=utf-8" };
const vercel = await listen((req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  const dist = path.join(root, config.outputDirectory);
  let file = path.join(dist, pathname);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    file = null;
    for (const rewrite of config.rewrites) {
      if (rewrite.destination === "/index.html" && new RegExp("^" + rewrite.source + "$").test(pathname)) {
        file = path.join(dist, "index.html");
        break;
      }
    }
  }
  if (!file) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "Content-Type": vercelTypes[path.extname(file)] || "application/octet-stream" });
  res.end(req.method === "HEAD" ? undefined : fs.readFileSync(file));
});

test.after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(temp, { recursive: true, force: true });
  if (previousDb === undefined) delete process.env.CIPHDOCKS_DB_PATH;
  else process.env.CIPHDOCKS_DB_PATH = previousDb;
});

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

test("SEO metadata, canonical URL, and JSON-LD are present in source and production HTML", () => {
  for (const file of ["packages/web/index.html", "packages/web/dist/index.html"]) {
    const html = read(file);
    const title = "CiphDocks — Fair-Launch Sealed-Bid Auctions &amp; Auto-LP on Solana";
    assert.ok(html.includes("<title>" + title + "</title>"), file);
    assert.equal((html.match(/<title>/g) || []).length, 1);
    assert.equal((html.match(/<link rel="canonical"/g) || []).length, 1);
    assert.ok(html.includes('<link rel="canonical" href="https://ciphdocks.com/" />'));
    const meta = (attr, name) => {
      const matches = [...html.matchAll(/<meta\s+([^>]+)>/g)]
        .map((m) => m[1])
        .filter((attrs) => attrs.includes(attr + '="' + name + '"'));
      assert.equal(matches.length, 1, file + " " + name);
      const content = matches[0].match(/content="([^"]*)"/)?.[1];
      assert.ok(content && content.length > 0, name);
      return content;
    };
    assert.ok(meta("name", "description").length >= 50);
    assert.equal(meta("property", "og:type"), "website");
    assert.equal(meta("property", "og:url"), "https://ciphdocks.com/");
    assert.equal(meta("property", "og:title"), title);
    assert.equal(meta("property", "og:site_name"), "CiphDocks");
    meta("property", "og:description");
    assert.equal(meta("name", "twitter:card"), "summary_large_image");
    assert.equal(meta("property", "og:image"), "https://ciphdocks.com/og-image.png");
    assert.equal(meta("property", "og:image:width"), "1200");
    assert.equal(meta("property", "og:image:height"), "630");
    meta("property", "og:image:alt");
    assert.equal(meta("name", "twitter:image"), "https://ciphdocks.com/og-image.png");
    assert.equal(meta("name", "twitter:title"), title);
    meta("name", "twitter:description");

    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    const data = scripts.filter((m) => m[1].includes('type="application/ld+json"'));
    assert.equal(data.length, 1);
    const json = JSON.parse(data[0][2]);
    assert.equal(json["@context"], "https://schema.org");
    assert.equal(json["@type"], "SoftwareApplication");
    assert.equal(json.name, "CiphDocks");
    assert.equal(json.applicationCategory, "FinanceApplication");
    assert.equal(json.operatingSystem, "Web");
    assert.equal(json.url, "https://ciphdocks.com/");
    assert.equal(json.license, "https://www.apache.org/licenses/LICENSE-2.0");
    for (const script of scripts) {
      if (script === data[0]) continue;
      assert.match(script[1], /\bsrc="\/[^"]+"/, "only external executable scripts are allowed");
      assert.equal(script[2].trim(), "");
    }
  }
});

test("robots.txt and sitemap.xml are built and served with correct content types", async () => {
  const robots = read("packages/web/public/robots.txt");
  assert.match(robots, /^User-agent: \*\nAllow: \/\n/m);
  assert.ok(robots.includes("Sitemap: https://ciphdocks.com/sitemap.xml"));
  const sitemap = read("packages/web/public/sitemap.xml");
  assert.ok(sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(sitemap.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
  assert.deepEqual([...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]), ["https://ciphdocks.com/"]);

  const hosts = [["Render", direct], ["Vercel static output", vercel]];
  if (bundled.handleRequest) hosts.push(["Render bundle", await listen(bundled.handleRequest)]);
  for (const [name, content, type] of [
    ["robots.txt", robots, /^text\/plain/],
    ["sitemap.xml", sitemap, /^application\/xml/],
  ]) {
    assert.equal(read("packages/web/dist/" + name), content);
    for (const [host, port] of hosts) {
      const url = "http://127.0.0.1:" + port + "/" + name;
      const res = await fetch(url, { headers: { accept: "text/html,*/*" } });
      assert.equal(res.status, 200, host + " " + name);
      assert.match(res.headers.get("content-type") || "", type, host + " " + name);
      assert.equal(await res.text(), content, host + " " + name);
      const head = await fetch(url, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
    }
  }
  const csp = (await fetch("http://127.0.0.1:" + direct + "/")).headers.get("content-security-policy");
  assert.equal(csp, "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' https://api.devnet.solana.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
});

test("frontend contains no forbidden references, raw HTML injection, or unsafe external links", () => {
  // Assemble restricted terms so this test does not itself introduce them.
  const terms = [
    ["VW", "FEST"], ["C", "DOCK"], ["Pump", "\\.fun"], ["Mob", "sters"],
    ["A", "GPL"], ["Live ", "Tour"], ["Phase ", "2"],
    ["dangerously", "SetInnerHTML"],
  ].map((parts) => parts.join(""));
  const forbidden = new RegExp(terms.join("|"), "i");
  const files = [
    ...walk(path.join(web, "src")),
    path.join(web, "index.html"),
    path.join(web, "public/robots.txt"),
    path.join(web, "public/sitemap.xml"),
  ];
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const visible = source.split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("import ")).join("\n");
    assert.doesNotMatch(visible, forbidden, path.relative(root, file));
    for (const match of source.matchAll(/<a\b[^>]*>/g)) {
      const anchor = match[0];
      if (anchor.includes('target="_blank"') || /href="https?:/.test(anchor)) {
        assert.ok(anchor.includes('rel="noopener noreferrer"'), path.relative(root, file) + ": " + anchor);
      }
    }
  }
});

test("landing, How It Works, and Security & Audits tabs render independently", async () => {
  let esbuild;
  try {
    esbuild = requireWeb("esbuild");
  } catch {
    const viteRequire = createRequire(requireWeb.resolve("vite"));
    esbuild = viteRequire("esbuild");
  }
  const outfile = path.join(temp, "app.cjs");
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
    define: { "import.meta.env.VITE_ENABLE_MAINNET_SWAP": "undefined", "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "empty" },
    logLevel: "silent",
    outfile,
  });
  const app = createRequire(outfile)(outfile);
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const oldWindow = globalThis.window;
  const render = (search) => {
    globalThis.window = {
      location: { search, href: "http://localhost/" + search },
      localStorage: { getItem: () => null, setItem: () => {} },
      matchMedia: () => ({ matches: false }),
    };
    return app.render().replaceAll("<!-- -->", "");
  };
  try {
    const home = render("");
    assert.match(home, /id="panel-overview"/);
    for (const text of ["Launch on Devnet", "Explore Security &amp; Audits", "How It Works", "Builders &amp; Engineers", "Everyday Buyers", "Solana Ecosystem"]) {
      assert.ok(home.includes(text), text);
    }
    assert.doesNotMatch(home, /id="lp-agent-proof"|data-testid="treasury-cliff-badge"|id="sec-scorecard"/);

    const security = render("?tab=security");
    assert.match(security, /id="panel-security"/);
    assert.match(security, /id="tab-security"[^>]*aria-selected="true"|aria-selected="true"[^>]*id="tab-security"/);
    for (const text of [
      "8se5AudS94Uok6UZqaHYPUXTwpHuc3V6zGqsgZfHDyZm",
      "537435860", "220,240 bytes",
      "114b484d4b4de3d97165d2802dd86b3814068f29188489c149fcbd0398677b34",
      "CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW",
      "EqzjTMhmXdqJBG43yhFwJadXNdhwJJLHp749p1WSyM9s",
      "9ccGiwEZgH93atBsW4BGpv7MJYB3aY39hENWYrvR1CwW",
      "3xeMGcaCsR9L9CS7UppWLnaNYb46XZwdNe6YkpUcu2gb",
      "H96QYif5mrWiPN7MPWRFUpHQFdVrmH8UNUs6qZuCvhWm",
      "5257HuGaePJ4t6H3Bjn5jabfNHWF8gQe4MdHw5e5TMv4yAtrFYasKuopeZycypKVS6xNBb6JzTFGRfwHnaz3S6T5",
      "2MGXb9mrwJ9KCqbV2PQsZ7tBb9FfjT7P1dgi72FcDJzF6j3E8sGfN2tNHP6zfPQHeZgFrZ7mvJZWR1nQuww1qSpV",
      "366,633 CU", "355,600 CU", "Custom(52)", 'id="lp-agent-proof"', 'id="sec-launch6"',
    ]) assert.ok(security.includes(text), text);

    const how = render("?tab=how-it-works");
    assert.match(how, /id="panel-how-it-works"/);
    assert.match(how, /<svg/);
    for (const text of ["600,000", "200,000", "0% Creator Day-1 Unlock", "$0.10 per token", "Bidder C"]) {
      assert.ok(how.includes(text), text);
    }

    const create = render("?tab=launches&view=create");
    for (const text of ["Public Auction Share", "Team 1-Year Lock", "Minimum Raise Goal (USDC)", "Auto-Liquidity Reserve", "Liquidity USDC Share (%)", "Step 1:", "Step 2:", "Step 3:"]) {
      assert.ok(create.includes(text), text);
    }
    for (const html of [home, security, how, create]) {
      assert.doesNotMatch(html, /id="tab-swap"|id="panel-swap"/);
    }
  } finally {
    if (hadWindow) globalThis.window = oldWindow;
    else delete globalThis.window;
  }
});
