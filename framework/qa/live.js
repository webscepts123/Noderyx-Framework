import { UNKNOWN } from "./javascript.js";
import { routeMatches } from "./routes.js";

const FRAMEWORK_FILES = new Set(["cool.css", "error-debug.js", "json-viewer.js", "noderyx-native.js", "noderyx-router.js", "untitled-live.js"]);
const UNSAFE = /log-?out|sign-?out|delete|remove|destroy|unsubscribe|download|export/i;

/**
 * Visit a running app the way a person clicking links would: GET requests only,
 * on its own origin, signed out. Finds what reading source code cannot.
 */
export async function inspectLive(base, { routes = [], limit = 100, timeout = 10_000, slow = 1000 } = {}) {
  let origin;
  try { ({ origin } = new URL(base)); } catch { throw new Error(`Not a web address: ${base} (example: http://localhost:3000)`); }
  if (!/^https?:/.test(origin)) throw new Error(`Not a web address: ${base} (example: http://localhost:3000)`);

  const issues = [];
  const add = (severity, code, path, message, fix) => issues.push({ severity, code, target: "web", file: path, line: 1, message, fix });
  const queue = [{ path: "/", from: null }];
  for (const route of routes) {
    if (route.method === "GET" && !route.path.includes(":") && !route.path.includes(UNKNOWN)) queue.push({ path: route.path, from: null });
  }
  const seen = new Set();
  const assets = new Map();
  let missingPolicy = false;
  let visited = 0;

  while (queue.length && visited < limit) {
    const { path, from } = queue.shift();
    if (seen.has(path) || UNSAFE.test(path)) continue;
    seen.add(path);
    visited += 1;
    const started = performance.now();
    let response;
    let body = "";
    try {
      response = await fetch(`${origin}${path}`, { headers: { accept: "text/html,*/*" }, redirect: "manual", signal: AbortSignal.timeout(timeout) });
      if (/text\/html/.test(response.headers.get("content-type") ?? "")) body = await response.text();
      else await response.body?.cancel();
    } catch (error) {
      if (visited === 1) throw new Error(`No answer from ${origin}. Start the app first with: npm run dev`);
      add("error", "live-error", path, `${path} did not answer: ${error.name === "TimeoutError" ? `no response in ${timeout / 1000} seconds` : error.message}.`, "Request the page and read the server log.");
      continue;
    }
    const elapsed = Math.round(performance.now() - started);
    const source = from ? ` It is linked from ${from}.` : "";
    if (response.status === 429) {
      add("info", "live-limited", path, `The rate limiter stopped the crawl after ${visited} pages.`, "Raise RATE_LIMIT_MAX while testing, or wait a minute and run it again.");
      break;
    }
    if (response.status >= 500) add("error", "live-error", path, `${path} fails with ${response.status}.${source}`, "Open the page with npm run dev to see the failing line.");
    else if (response.status === 404 && from) add("warning", "live-not-found", path, `${path} is not found.${source}`, "Correct the link or register the route.");
    if (elapsed > slow) add("info", "live-slow", path, `${path} took ${elapsed} ms.`, "Look for slow queries or calls to other services on this route.");

    for (const [tag, address] of body.matchAll(/<(?:script|img|link)\b[^>]*?\s(?:src|href)="([^"]+)"[^>]*>/gi)) {
      if (/^<link/i.test(tag) && !/rel="(?:stylesheet|icon|manifest|apple-touch-icon|preload)/i.test(tag)) continue;
      let asset;
      try { asset = new URL(address.replaceAll("&amp;", "&"), `${origin}${path}`); } catch { continue; }
      if (asset.origin === origin && !assets.has(asset.pathname)) assets.set(asset.pathname, { url: asset.href, from: path });
    }

    const location = response.headers.get("location");
    const links = [...body.matchAll(/<a\b[^>]*?\shref="([^"]+)"/gi)].map((match) => match[1].replaceAll("&amp;", "&"))
      .filter((href) => !href.startsWith("/__noderyx/")); // links on the debug page, not part of the site
    if (location) links.push(location);
    for (const link of links) {
      let next;
      try { next = new URL(link, `${origin}${path}`); } catch { continue; }
      if (next.origin === origin && !next.pathname.startsWith("/public/")) queue.push({ path: next.pathname, from: path });
    }
    if (!body || response.status >= 400) continue;
    if (!response.headers.get("content-security-policy")) missingPolicy = true;
  }
  for (const [path, { url, from }] of assets) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      await response.body?.cancel();
      if (response.status >= 400 && response.status !== 429) add("warning", "live-asset", path, `${path}, used on ${from}, answers ${response.status}.`, FRAMEWORK_FILES.has(path.replace("/public/", ""))
        ? `The framework adds this file to its pages. Copy it from node_modules/noderyx-framework${path} to ${path.slice(1)}.` : "Add the file under public/ or correct the address.");
    } catch (error) {
      add("warning", "live-asset", path, `${path}, used on ${from}, could not be loaded: ${error.message}.`, "Request the file and read the server log.");
    }
  }
  if (missingPolicy) add("warning", "live-headers", "/", "Pages are sent without a Content-Security-Policy.", "Remove headers.contentSecurityPolicy: false, or check that a proxy is not removing the header.");
  // Say what was not opened, so a clean result is not taken for full coverage.
  const untested = [...new Set(routes.filter((route) => route.method === "GET" && ![...seen].some((path) => routeMatches(route.path, path))).map((route) => route.path.replaceAll(UNKNOWN, "*")))];
  return { origin, visited, untested, issues };
}
