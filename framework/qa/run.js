import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { generateKey } from "../security.js";
import { windowsCommand } from "../shell.js";
import { display } from "./files.js";
import { inspectLive } from "./live.js";
import { redact } from "./runtime.js";

const BUILD_CHECK = fileURLToPath(new URL("./build-check.js", import.meta.url));
const FRAMEWORK = fileURLToPath(new URL("..", import.meta.url));
const MAX_LOG = 512 * 1024;
const wait = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** The error and the first line of the project's own code named in some output. */
export function readFailure(output, root) {
  const message = output.match(/^\s*(?:Uncaught\s+)?((?:[A-Z]\w*)?Error(?: \[\w+\])?: .+)$/m)?.[1]
    ?? output.trim().split("\n").at(-1) ?? "";
  for (const match of output.matchAll(/(?:file:\/\/(?:\/(?=[A-Za-z]:))?)?([A-Za-z]:[\\/][^:)\n]+|\/[^:)\n]+):(\d+)/g)) {
    let file = match[1];
    try { file = decodeURIComponent(file); } catch {}
    file = resolve(file);
    if (!file.startsWith(root + sep) || file.includes(`${sep}node_modules${sep}`) || file.startsWith(FRAMEWORK) || !existsSync(file)) continue;
    return { message: redact(message), file: display(root, file), line: Number(match[2]) };
  }
  return { message: redact(message), file: null, line: 1 };
}

/** The part of the server log written for one failed request. */
function requestFailure(log, path, root) {
  const start = log.search(new RegExp(`^\\[Noderyx 5\\d\\d\\] GET ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\?\\S*)?(?: |$)`, "m"));
  if (start === -1) return null;
  const end = log.indexOf("\n[Noderyx ", start + 1);
  return readFailure(log.slice(start, end === -1 ? undefined : end).replace(/^\[Noderyx \d+\] GET \S+ (?:— )?/, ""), root);
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

function answers(port) {
  return new Promise((done) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    const finish = (result) => { socket.destroy(); done(result); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Start the application on a spare port, open its pages, and stop it again.
 * It uses the project's own .env, so it is never started with production
 * settings.
 */
async function checkApplication({ root, env, routes, entry, startTimeout, add }) {
  if (!existsSync(join(root, entry))) return null;
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "development",
      // QA's own visits must not be recorded or rate limited.
      QA_COLLECT: "false", RATE_LIMIT_MAX: "1000000",
      // A missing key has its own finding and should not hide every other one.
      ...(env.APP_KEY || process.env.APP_KEY ? {} : { APP_KEY: generateKey() })
    }
  });
  let log = "";
  const collect = (chunk) => { log = (log + chunk).slice(-MAX_LOG); };
  child.stdout.on("data", () => {});
  child.stderr.setEncoding("utf8").on("data", collect);
  let stopped = null;
  const exited = new Promise((done) => {
    child.once("error", (error) => { collect(`Error: ${error.message}`); stopped = "error"; done(); });
    child.once("close", (code, signal) => { stopped = signal ?? `exit code ${code}`; done(); });
  });

  try {
    const deadline = Date.now() + startTimeout;
    let ready = false;
    while (!stopped && !ready && Date.now() < deadline) {
      ready = await answers(port);
      if (!ready) await wait(100);
    }
    if (!ready) {
      const failure = readFailure(log, root);
      if (stopped) add("error", "app-start", failure.file ?? entry, failure.line, `The app stops while starting: ${failure.message || stopped}`, failure.file ? `Fix ${failure.file}:${failure.line}, then run QA again.` : `Run node ${entry} to see the full message.`);
      else add("error", "app-start", entry, 1, `The app did not open a port within ${startTimeout / 1000} seconds.`, "Check that it listens on process.env.PORT, and that start-up is not waiting for a database or another service.");
      return null;
    }

    let live;
    try { live = await inspectLive(`http://127.0.0.1:${port}`, { routes }); }
    catch (error) { live = { visited: 0, untested: [], issues: [], stopped: error.message }; }
    if (!stopped) await wait(100); // let the last log lines arrive
    if (stopped) {
      const failure = readFailure(log, root);
      add("error", "app-crash", failure.file ?? entry, failure.line, `The app stopped while pages were being opened: ${failure.message || stopped}`, "Handle the error where it happens. An error outside a request handler, such as in a timer or an unawaited promise, ends the whole process.");
    } else if (live.stopped) add("error", "app-start", entry, 1, live.stopped, `Run node ${entry} and open the page.`);

    const causes = new Map();
    for (const issue of live.issues) {
      if (stopped && /did not answer/.test(issue.message)) continue; // already explained
      const failure = issue.code === "live-error" ? requestFailure(log, issue.file, root) : null;
      if (!failure) {
        add(issue.severity, issue.code, issue.file, issue.line, issue.message, issue.fix);
        continue;
      }
      const cause = [failure.file, failure.line, failure.message].join("|");
      causes.set(cause, { failure, issue, paths: [...(causes.get(cause)?.paths ?? []), issue.file] });
    }
    // Ten pages with one cause are one thing to fix.
    for (const { failure, issue, paths } of causes.values()) {
      const subject = paths.length === 1 ? `${paths[0]} fails` : `${paths.length} pages fail (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", ..." : ""})`;
      add("error", "live-error", failure.file ?? paths[0], failure.line, `${subject}: ${failure.message}`, failure.file ? `Fix ${failure.file}:${failure.line}.` : issue.fix);
    }
    for (const warning of new Set([...log.matchAll(/^\(node:\d+\) (?:\[\w+\] )?(\w*Warning: .+)$/gm)].map((match) => redact(match[1])))) {
      add("info", "app-warning", entry, 1, `Node.js warns while the app runs: ${warning}`, `Run node --trace-warnings ${entry} to see where it comes from.`);
    }
    return { visited: live.visited, untested: live.untested };
  } finally {
    if (!stopped) child.kill();
    await Promise.race([exited, wait(3000)]);
    if (!stopped) child.kill("SIGKILL");
  }
}

/** Build the apps for real, into a temporary folder. */
async function checkBuilds({ root, targets, add }) {
  if (!targets.length || !existsSync(join(root, "noderyx.config.js"))) return [];
  const scratch = await mkdtemp(join(tmpdir(), "noderyx-qa-build-"));
  try {
    const resultFile = join(scratch, "result.json");
    const stderr = await new Promise((done) => {
      execFile(process.execPath, [BUILD_CHECK, scratch, resultFile, targets.join(",")], { cwd: root, timeout: 120_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (_error, _stdout, output) => done(output));
    });
    if (!existsSync(resultFile)) {
      const failure = readFailure(stderr, root);
      add("error", "build-failed", failure.file ?? "noderyx.config.js", failure.line, `The app builds could not run: ${failure.message}`, "Correct the error, then run QA again.");
      return [];
    }
    const results = JSON.parse(await readFile(resultFile, "utf8"));
    for (const result of results.filter((item) => !item.ok)) {
      add("error", "build-failed", "noderyx.config.js", 1, `The ${result.app ? `${result.app} ` : ""}${result.target} build fails: ${redact(result.message)}`, `Correct it, then run: noderyx build:${result.target}`, result.target);
    }
    return results;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Run the project's own `npm test`. */
async function checkTests({ root, manifest, add }) {
  // A test that itself runs QA must not start the tests again.
  if (!manifest?.scripts?.test || process.env.NODERYX_QA_RUN || /no test specified/.test(manifest.scripts.test)) return null;
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const windows = process.platform === "win32";
  const { error, output } = await new Promise((done) => {
    execFile(windows ? windowsCommand("npm", ["test"]) : "npm", windows ? [] : ["test"], {
      cwd: root, shell: windows, timeout: 300_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...env, NODERYX_QA_RUN: "1" }
    }, (failure, stdout, stderr) => done({ error: failure, output: `${stdout}\n${stderr}` }));
  });
  if (!error) return "passed";
  const names = [...new Set([...output.matchAll(/^\s*(?:✖|not ok \d+ -) (.+?)(?: \([\d.]+ms\))?$/gm)].map((match) => match[1]).filter((name) => name !== "failing tests:"))];
  const failure = readFailure(output, root);
  add("error", "tests-failed", failure.file ?? "package.json", failure.line,
    error.killed ? "npm test did not finish within 5 minutes." : names.length ? `${names.length} test${names.length === 1 ? "" : "s"} failed: ${names.slice(0, 3).map((name) => redact(name, 80)).join("; ")}${names.length > 3 ? "; ..." : ""}` : `npm test failed: ${failure.message}`,
    "Run npm test to see the details.");
  return "failed";
}

/** Everything that needs the project to actually run. */
export async function runProject({ root, config, routes, manifest, requested, tests = true, entry = "server.js", startTimeout = 20_000, add: report }) {
  const add = (severity, code, file, line, message, fix, target = "web") => report({ severity, code, target, file, line, message, fix });
  let env = {};
  try { env = parseEnv(await readFile(join(root, ".env"), "utf8")); } catch {}
  if (env.NODE_ENV === "production" || process.env.NODE_ENV === "production") {
    add("warning", "run-skipped", ".env", 1, "The app was not started, because its settings are for production and could change live data.", "Run this on a development computer with NODE_ENV=development and its own database.");
    return { app: null, builds: [], tests: null };
  }
  const wants = (target) => !requested.size || requested.has(target);
  const targets = ["mobile", "native", "desktop"].filter((target) => requested.has(target) || (wants(target) && config[target]));
  // One at a time: the app and its tests may share a database or files.
  const app = wants("web") ? await checkApplication({ root, env, routes, entry, startTimeout, add }) : null;
  const builds = await checkBuilds({ root, targets, add });
  return { app, builds, tests: tests && wants("web") ? await checkTests({ root, manifest, add }) : null };
}
