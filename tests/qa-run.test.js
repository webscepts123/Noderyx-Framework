import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatQaReport, inspectProject } from "../framework/qa.js";
import { applyFixes } from "../framework/qa/fix.js";
import { readFailure } from "../framework/qa/run.js";
import { createDevQa } from "../framework/qa/watch.js";

const CLI = fileURLToPath(new URL("../framework/cli.js", import.meta.url));
const FRAMEWORK = new URL("../framework/index.js", import.meta.url).href;
const HOME = `html lang="en"
  head
    meta name="viewport" content="width=device-width, initial-scale=1"
    meta name="description" content="Test"
    title "Home"
  body
    h1 "Home"
`;
const server = (routes) => `import { noderyx, loadEnvironment } from "${FRAMEWORK}";
loadEnvironment();
const app = noderyx({ requireAppKey: true, views: "resources/views", public: "public" });
app.get("/", ({ render }) => render("home"));
${routes}
app.listen(Number(process.env.PORT), process.env.HOST);
`;

async function project(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "noderyx-qa-run-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const all = {
    "package.json": JSON.stringify({ name: "shop", version: "1.0.0", type: "module" }),
    "noderyx.config.js": "export default {};\n",
    "public/cool.css": "",
    ".env": "APP_KEY=\n",
    "resources/views/home.noderframe": HOME,
    "server.js": server(""),
    ...files
  };
  for (const [name, contents] of Object.entries(all)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), contents);
  }
  return root;
}

const inspect = (root, config = {}, options = {}) => inspectProject(config, { root, syntax: false, run: true, ...options });
const only = (report, code) => report.issues.filter((issue) => issue.code === code);

test("--run starts the app, names the failing line, and stops the app again", async (t) => {
  const root = await project(t, {
    "server.js": server('app.get("/a", () => broken());\napp.get("/b", () => broken());\napp.get("/users/:id", ({ json }) => json({}));\napp.get("/pid", ({ text }) => text(String(process.pid)));\nconsole.error("PID", process.pid);\nfunction broken() { throw new TypeError("no total"); }'),
    // The files the framework adds to its own pages.
    ...Object.fromEntries(["noderyx-native", "noderyx-router", "untitled-live", "error-debug"].map((name) => [`public/${name}.js`, ""])),
    "resources/views/home.noderframe": `${HOME}    img src="{{none}}/public/gone.png" alt=""\n`
  });
  const report = await inspect(root);
  const [failure, ...others] = only(report, "live-error");
  assert.deepEqual(others.map((issue) => issue.message), []);
  assert.equal(failure.file, "server.js");
  assert.equal(failure.line, 10);
  assert.match(failure.message, /^2 pages fail \(\/a, \/b\): TypeError: no total/);
  assert.deepEqual(only(report, "live-asset").map((issue) => issue.file), ["/public/gone.png"]);
  assert.equal(only(report, "live-asset")[0].fix.includes("node_modules"), false);
  assert.deepEqual(report.checked.run.app.untested, ["/users/:id"]);
  assert.match(formatQaReport(report), /Not opened, because they need a real value or a sign-in: \/users\/:id/);
  assert.equal(existsSync(join(root, ".noderyx")), false, "QA's own visits are not recorded");
});

test("an app that cannot start is reported with the reason and place", async (t) => {
  const root = await project(t, { "app/config.js": "const settings = undefined;\nexport default settings.port;\n", "server.js": 'import "./app/config.js";\n' });
  const [issue] = only(await inspect(root), "app-start");
  assert.equal(issue.file, "app/config.js");
  assert.equal(issue.line, 2);
  assert.match(issue.message, /stops while starting: TypeError/);
});

test("an app that never listens does not hang QA", async (t) => {
  const root = await project(t, { "server.js": "setInterval(() => {}, 1000);\n" });
  const [issue] = only(await inspect(root, {}, { startTimeout: 500 }), "app-start");
  assert.match(issue.message, /did not open a port within 0\.5 seconds/);
});

test("a crash while pages are open is reported once", async (t) => {
  const root = await project(t, { "server.js": server('app.get("/later", ({ text }) => {\n  setImmediate(() => { throw new Error("outside"); });\n  return new Promise(() => {});\n});') });
  const report = await inspect(root);
  assert.equal(only(report, "app-crash").length, 1);
  assert.match(only(report, "app-crash")[0].message, /Error: outside/);
  assert.equal(only(report, "live-error").length, 0);
});

test("production settings are never started", async (t) => {
  const root = await project(t, {
    ".env": `NODE_ENV=production\nAPP_KEY=${"k".repeat(43)}\n`,
    "server.js": 'import { writeFileSync } from "node:fs";\nwriteFileSync("started.txt", "");\n'
  });
  const report = await inspect(root);
  assert.equal(only(report, "run-skipped").length, 1);
  assert.equal(existsSync(join(root, "started.txt")), false);
});

test("mobile, native, and desktop are built for real without touching the project", async (t) => {
  const config = { mobile: { appId: "com.acme.shop", views: "resources/views" }, native: { views: "resources/mobile" }, desktop: {} };
  const root = await project(t, {
    "noderyx.config.js": `export default ${JSON.stringify(config)};\n`,
    "resources/mobile/home.noderframe": 'main\n  h1 "Hi"\n'
  });
  const before = (await readdir(root, { recursive: true })).sort();
  const report = await inspect(root, config, { tests: false });
  assert.deepEqual(report.checked.run.builds.map((item) => [item.target, item.ok, item.pages]), [["mobile", true, 1], ["native", true, 1], ["desktop", true, 1]]);
  assert.deepEqual((await readdir(root, { recursive: true })).sort(), before);

  await writeFile(join(root, "resources/mobile/home.noderframe"), "main\n  Missing\n");
  const [failed] = only(await inspect(root, config, { target: "native" }), "build-failed");
  assert.equal(failed.target, "native");
  assert.match(failed.message, /unknown component: Missing/);
});

test("the project's own tests are run and failures are named", async (t) => {
  const root = await project(t, {
    "package.json": JSON.stringify({ name: "shop", type: "module", scripts: { test: "node --test" } }),
    "shop.test.js": 'import test from "node:test";\ntest("adds tax", () => { throw new Error("wrong"); });\ntest("works", () => {});\n'
  });
  const report = await inspect(root);
  assert.equal(report.checked.run.tests, "failed");
  assert.match(only(report, "tests-failed")[0].message, /^1 test failed: adds tax$/);
  assert.equal((await inspect(root, {}, { tests: false })).checked.run.tests, null);
});

test("--fix repairs only what has one right answer and keeps line endings", async (t) => {
  const view = `${HOME}    // input name="note" required\n    img src="/public/logo.svg" alt="required"\n    label "Name"\n      input name="required" title="is required" required autofocus\n    button\n`.replaceAll("\n", "\r\n");
  const root = await project(t, {
    "public/Logo.svg": "<svg/>", "app/Tax.js": "export const rate = 1;\n", "routes/web.js": 'import { rate } from "../app/tax.js";\n',
    ".gitignore": "node_modules/", "resources/views/home.noderframe": view
  });
  const fixed = await applyFixes(await inspect(root, {}, { run: false }));
  assert.equal(fixed.length, 5);
  assert.equal(await readFile(join(root, "resources/views/home.noderframe"), "utf8"), view
    .replace("/public/logo.svg", "/public/Logo.svg")
    .replace('title="is required" required autofocus', 'title="is required" required="" autofocus=""'));
  assert.equal(await readFile(join(root, "routes/web.js"), "utf8"), 'import { rate } from "../app/Tax.js";\n');
  assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "node_modules/\n.env\n");
  const after = await inspect(root, {}, { run: false });
  assert.deepEqual(after.issues.filter((issue) => issue.edit), []);
  assert.equal(only(after, "control-name").length, 1);
});

test("the development check speaks only when errors appear or go away", async () => {
  const error = { severity: "error", file: "a.js", line: 1, message: "Broken", fix: "Mend it" };
  const reports = [{ issues: [{ severity: "warning" }] }, { issues: [error] }, { issues: [error] }, { failed: "bad config" }, { issues: [] }, { issues: [] }];
  const output = [];
  const qa = createDevQa("unused", { log: (text) => output.push(text.trim()), inspect: async () => reports.shift() });
  while (reports.length) await qa.check();
  qa.close();
  assert.deepEqual(output, ["QA found 1 error:\n✗ a.js:1  Broken\n  Fix: Mend it", "QA found 1 error:\n✗ bad config", "✓ QA: the errors are fixed."]);
});

test("serve --watch reports an error in the terminal after a save", { timeout: 30_000 }, async (t) => {
  const root = await project(t);
  const child = spawn(process.execPath, [CLI, "serve", "--watch", "--port=auto", "--host=127.0.0.1"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const until = async (pattern) => {
    const deadline = Date.now() + 10_000;
    while (!pattern.test(output)) {
      assert.ok(Date.now() < deadline, `expected ${pattern} in:\n${output}`);
      await new Promise((done) => { setTimeout(done, 50); });
    }
  };
  // Stop the server before the project folder is removed. Windows does not
  // pass a kill on to the server that the CLI started, so end the whole tree.
  const stop = async () => {
    const closed = new Promise((done) => child.once("close", done));
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
    else child.kill();
    await closed;
  };
  try {
  await until(/Watching: enabled/);
  await new Promise((done) => { setTimeout(done, 1000); });
  await writeFile(join(root, "resources/views/home.noderframe"), `${HOME}    marquee "x"\n`);
  await until(/QA found 1 error:\s+✗ resources\/views\/home\.noderframe:8/);
  await writeFile(join(root, "resources/views/home.noderframe"), HOME);
  await until(/QA: the errors are fixed/);
  } finally {
    await stop();
  }
});

test("failure output is read without naming framework or package files", () => {
  const result = readFailure("Error: Boom\n    at x (/elsewhere/node_modules/y/z.js:3:1)", process.cwd());
  assert.deepEqual(result, { message: "Error: Boom", file: null, line: 1 });
});

test("the CLI exits with an error when the app is broken", async (t) => {
  const root = await project(t, { "server.js": 'throw new Error("nope");\n' });
  const result = spawnSync(process.execPath, [CLI, "qa", "--run", "--no-save"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /app-start {2}server\.js:1/);
});
