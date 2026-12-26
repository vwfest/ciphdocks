import { handleRequest } from "./index.mjs";

const ROUTE_PARAM = "__ciphdocks_route";

function reject(res, status, error) {
  const body = JSON.stringify({ error });
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' https://api.devnet.solana.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

// Vercel normally preserves the original URL. The rewrite also carries the
// captured path for runtimes that replace it with the destination function URL.
export default async function vercelHandler(req, res) {
  const original = req.url || "/";
  if (Buffer.byteLength(original) > 4096) {
    reject(res, 414, "uri_too_long");
    return;
  }
  if (!original.startsWith("/") || original.startsWith("//")) {
    reject(res, 400, "bad_path");
    return;
  }

  const q = original.indexOf("?");
  let pathname = q === -1 ? original : original.slice(0, q);
  const query = q === -1 ? null : original.slice(q + 1);
  const kept = [];
  const routes = [];

  if (query !== null) {
    for (const part of query.split("&")) {
      const eq = part.indexOf("=");
      const rawKey = eq === -1 ? part : part.slice(0, eq);
      const key = new URLSearchParams(part).keys().next().value;
      if (key === ROUTE_PARAM || rawKey === ROUTE_PARAM) {
        routes.push(new URLSearchParams(part).get(ROUTE_PARAM) ?? "");
      } else {
        kept.push(part);
      }
    }
  }

  if (routes.length > 1) {
    reject(res, 400, "bad_path");
    return;
  }

  if (routes.length === 1) {
    const route = routes[0];
    // All application API routes are simple path segments. Reject traversal,
    // encoded separators, and query injection instead of normalizing them.
    if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(route) && route !== "") {
      reject(res, 404, "not_found");
      return;
    }
    const restored = "/api/" + route;
    if (pathname === "/api/index" || pathname === "/api/index.mjs") {
      pathname = restored;
    } else if (pathname !== restored) {
      reject(res, 400, "bad_path");
      return;
    }
  }

  if (pathname !== "/api" && !pathname.startsWith("/api/")) {
    reject(res, 404, "not_found");
    return;
  }
  if (pathname === "/api") {
    pathname = "/api/";
  }

  const restoredQuery = routes.length === 1 ? kept.join("&") : query;
  req.url = pathname + (restoredQuery !== null && (restoredQuery !== "" || routes.length === 0) ? "?" + restoredQuery : "");
  return handleRequest(req, res);
}
