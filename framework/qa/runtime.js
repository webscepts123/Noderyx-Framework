import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { display } from "./files.js";

export const QA_DIRECTORY = ".noderyx/qa";
const EVENTS = "runtime.jsonl";
const ROTATED = "runtime.1.jsonl";
const MAX_BYTES = 1024 * 1024;
export const SLOW_MS = 1000;

/** Create the QA folder with its own ignore rule, so it is never committed. */
export function qaDirectory(root) {
  const directory = join(root, QA_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  const ignore = join(directory, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  return directory;
}

/**
 * Error messages often quote data. Remove what could identify a person or open
 * an account before anything is written to disk.
 */
export function redact(value, limit = 300) {
  return String(value ?? "")
    .slice(0, limit * 4)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\b(password|passwd|secret|token|api[_-]?key|authorization|cookie)(["']?\s*[=:]\s*)(?:bearer\s+)?["']?[^\s"',;]+/gi, "$1$2[redacted]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]")
    .replace(/\b\d{6,}\b/g, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

/**
 * Records problems while the app runs, in the project's own .noderyx/qa folder.
 * Nothing leaves the machine, and request bodies, query strings, headers,
 * cookies, and IP addresses are never written.
 */
export function createCollector(root = process.cwd()) {
  let file = null;
  let size = 0;
  let failed = false;

  function record(event) {
    if (failed) return;
    try {
      if (!file) {
        file = join(qaDirectory(root), EVENTS);
        size = existsSync(file) ? statSync(file).size : 0;
      }
      const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
      if (size + line.length > MAX_BYTES) {
        renameSync(file, join(root, QA_DIRECTORY, ROTATED));
        size = 0;
      }
      appendFileSync(file, line);
      size += Buffer.byteLength(line);
    } catch (error) {
      // A read-only disk must never break the application.
      failed = true;
      console.warn(`[Noderyx QA] Runtime collection stopped: ${error.message}`);
    }
  }

  return {
    error(error, { status, request, route, frame }) {
      const base = { status, method: request.method, route: route ?? null };
      if (status === 404) {
        // Only a miss reached from this site's own pages is a broken link.
        // Everything else is typing mistakes and scanners.
        let referer;
        try { referer = new URL(request.headers.referer); } catch { return; }
        if (referer.host !== request.headers.host) return;
        record({ type: "not-found", ...base, path: redact(request.url.split("?")[0], 200), from: redact(referer.pathname, 200) });
      } else if (status === 419 || status >= 500) {
        record({
          type: "error", ...base,
          name: String(error?.name ?? "Error").slice(0, 60),
          code: error?.code ? String(error.code).slice(0, 60) : null,
          message: redact(error?.message ?? error),
          file: frame ? display(root, frame.file) : null,
          line: frame?.line ?? null
        });
      }
    },
    slow(ms, { request, route }) {
      record({ type: "slow", method: request.method, route, ms: Math.round(ms) });
    }
  };
}

function readEvents(root) {
  return [ROTATED, EVENTS].flatMap((name) => {
    const file = join(root, QA_DIRECTORY, name);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").split("\n").flatMap((line) => {
      try {
        const event = JSON.parse(line);
        return event && typeof event === "object" ? [event] : [];
      } catch { return []; }
    });
  });
}

function hint(event) {
  if (event.status === 419) return "Reload the form and submit again. If it repeats, check that the form uses method=\"post\" on this site and that APP_KEY does not change between restarts.";
  if (event.code === "APP_KEY_MISSING" || event.code === "APP_KEY_INVALID") return "Run: npx noderyx spark:key";
  if (event.status === 502) return "Start the database and check the DB_ settings in .env, then run npm run migrate:status.";
  if (/View not found/.test(event.message)) return "Create the view, or correct the name passed to render().";
  return event.file ? `Fix ${event.file}:${event.line}, then request the page again.` : "Request the page again with npm run dev and read the stack trace.";
}

/** Turn what the running app recorded into findings, grouped by cause. */
export function runtimeIssues(root) {
  const groups = new Map();
  const events = readEvents(root);
  for (const event of events) {
    const key = [event.type, event.route, event.path, event.status, event.name, event.message, event.file, event.line].join("|");
    const group = groups.get(key) ?? { event, count: 0, slowest: 0, last: "" };
    group.count += 1;
    group.slowest = Math.max(group.slowest, event.ms ?? 0);
    if (String(event.at) > group.last) group.last = String(event.at);
    groups.set(key, group);
  }

  const log = `${QA_DIRECTORY}/${EVENTS}`;
  const issues = [...groups.values()].map(({ event, count, slowest, last }) => {
    const seen = `${count} time${count === 1 ? "" : "s"}, last ${last.slice(0, 16).replace("T", " ")} UTC`;
    const where = `${event.method} ${event.route ?? "(no route)"}`;
    if (event.type === "not-found") {
      return { severity: "warning", code: "runtime-not-found", target: "web", file: log, line: 1, count, message: `${event.path} was opened from a link on ${event.from} and does not exist (${seen}).`, fix: "Correct the link on that page or register the route." };
    }
    if (event.type === "slow") {
      return { severity: "info", code: "runtime-slow", target: "web", file: log, line: 1, count, message: `${where} took up to ${slowest} ms (${seen}).`, fix: "Look for database queries in a loop, missing indexes, or calls to other services on this route." };
    }
    const source = event.file ? resolve(root, event.file) : null;
    // An edit after the last failure probably fixed it; say so, do not hide it.
    const edited = source && existsSync(source) && statSync(source).mtimeMs > Date.parse(last);
    return {
      severity: edited ? "info" : "warning", code: "runtime-error", target: "web",
      file: event.file ?? log, line: event.line ?? 1, count,
      message: `${where} failed with ${event.status}: ${event.message || event.name} (${seen})${edited ? ". The file changed since, so this may be fixed." : "."}`,
      fix: hint(event)
    };
  });
  return { events: events.length, issues };
}
