import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { noderyx } from "../framework/index.js";
import { formatQaReport, inspectProject, qaMarkdown, saveQaRun } from "../framework/qa.js";
import { findRoutes, scan } from "../framework/qa/javascript.js";
import { explainQa, QA_KNOWLEDGE } from "../framework/qa/knowledge.js";
import { inspectProjects } from "../framework/qa/projects.js";
import { createCollector, redact, runtimeIssues } from "../framework/qa/runtime.js";
import { cspAllows } from "../framework/qa/templates.js";

const CLI = fileURLToPath(new URL("../framework/cli.js", import.meta.url));
const page = (body, head = "") => `html lang="en"
  head
    meta name="viewport" content="width=device-width, initial-scale=1"
    meta name="description" content="Test"
    title "Page"
${head}  body
    h1 "Page"
${body}
`;

async function project(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "noderyx-qa-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const all = {
    "package.json": JSON.stringify({ name: "shop", version: "1.0.0", type: "module", dependencies: { "noderyx-framework": "*" } }),
    "noderyx.config.js": "export default {};\n",
    "public/cool.css": "",
    ".env": `APP_KEY=${"k".repeat(43)}\n`,
    "resources/views/home.noderframe": page('    p "Hi"'),
    "resources/mobile/home.noderframe": 'main\n  h1 "Hi"\n',
    ...files
  };
  for (const [name, contents] of Object.entries(all)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), contents);
  }
  return root;
}

const inspect = (root, config = {}, options = {}) => inspectProject(config, { root, syntax: false, ...options });
const codes = (report) => report.issues.map((issue) => issue.code).sort();
const only = (report, code) => report.issues.filter((issue) => issue.code === code);

test("links are checked against routes, including constants and parameters", async (t) => {
  const root = await project(t, {
    "routes/web.js": 'export const ADMIN = "/admin";\n// app.get("/commented", h);\nconst sample = `app.get("/example", h)`;\nexport function register(app) {\n  app.get(`${ADMIN}/posts/:id`, handler);\n  app.get("/about", handler);\n  app.post("/save", handler);\n}\n',
    "resources/views/home.noderframe": page(['a href="/about" "a"', 'a href="/admin/posts/{{post.id}}?tab=1" "b"', 'a href="/commented" "c"', 'a href="/example" "d"', 'a href="/save" "e"', 'a href="/" "f"'].map((line) => `    ${line}`).join("\n"))
  });
  const report = await inspect(root);
  assert.deepEqual(only(report, "view-link").map((issue) => issue.message.match(/\/\w+/)[0]), ["/commented", "/example", "/save"]);
});

test("computed routes lower link findings to suggestions", async (t) => {
  const root = await project(t, {
    "server.js": "for (const path of paths) app.get(path, handler);\n",
    "resources/views/home.noderframe": page('    a href="/somewhere" "Go"')
  });
  const [issue] = only(await inspect(root), "view-link");
  assert.equal(issue.severity, "info");
});

test("the JavaScript reader ignores strings, templates, and regular expressions", () => {
  const source = 'const a = /["\'`{]/; const b = `x ${call({ c: `}` })} app.get("/no", h)`; app.get("/yes", h); /* app.get("/no", h) */';
  const { code, masked } = scan(source);
  assert.equal(code.length, source.length);
  assert.equal(masked.length, source.length);
  assert.deepEqual(findRoutes({ code, masked }, new Map()).routes.map((route) => route.path), ["/yes"]);
});

test("broken controllers, views, imports, and route order are found", async (t) => {
  const root = await project(t, {
    "app/Base.js": 'import { Controller } from "noderyx-framework";\nexport class Base extends Controller { async shared() {} }\n',
    "app/Shop.js": 'import { Base } from "./Base.js";\nimport { gone } from "./Base.js";\nimport x from "./Nope.js";\nimport y from "left-pad";\nimport { notReal } from "noderyx-framework";\nexport class Shop extends Base {\n  async index() { return this.render("missing"); }\n}\n',
    "server.js": 'app.get("/a", Shop.handle("index"));\napp.get("/b", Shop.handle("shared"));\napp.get("/c", Shop.handle("absent"));\napp.get("/c", Shop.handle("index"));\napp.get("/p/:id", h);\napp.get("/p/new", h);\nfunction later(app) { app.get("/p/new", h); }\n'
  });
  const report = await inspect(root);
  assert.deepEqual(only(report, "controller-action").map((issue) => issue.line), [3]);
  assert.deepEqual(only(report, "missing-view").map((issue) => issue.line), [7]);
  assert.deepEqual(only(report, "missing-export").map((issue) => issue.line), [2, 5]);
  assert.deepEqual(only(report, "missing-import").map((issue) => issue.line), [3]);
  assert.deepEqual(only(report, "missing-dependency").map((issue) => issue.line), [4]);
  assert.deepEqual(only(report, "duplicate-route").map((issue) => issue.line), [4]);
  assert.deepEqual(only(report, "shadowed-route").map((issue) => issue.line), [6]);
});

test("letter case that only fails on Linux is an error", async (t) => {
  const root = await project(t, {
    "public/Logo.svg": "<svg/>",
    "app/Helper.js": "export const a = 1;\n",
    "server.js": 'import { a } from "./app/helper.js";\nrender("Home", {});\n',
    "resources/views/home.noderframe": page('    img src="/public/logo.svg" alt=""\n    img src="/public/none.png" alt=""')
  });
  const report = await inspect(root);
  assert.deepEqual(only(report, "filename-case").map((issue) => issue.file).sort(), ["resources/views/home.noderframe", "server.js", "server.js"]);
  assert.equal(only(report, "missing-asset").length, 1);
});

test("broken JavaScript is reported with its line", async (t) => {
  const root = await project(t, { "app/bad.js": "export const ok = 1;\nexport const broken = ;\n" });
  const [issue] = only(await inspect(root, {}, { syntax: true }), "javascript-syntax");
  assert.equal(issue.file, "app/bad.js");
  assert.equal(issue.line, 2);
});

test("views are checked for silent mistakes", async (t) => {
  const root = await project(t, {
    "server.js": 'app.get("/", ({ render }) => render("home", { title: "x", items: [] }));\napp.post("/save", h);\n',
    "resources/views/home.noderframe": page([
      'p "{{title}} {{missing}}"',
      "if guarded",
      '  p "{{guarded.name}}"',
      "for item in items",
      '  p id="same" "{{item.name}}"',
      "if a",
      '  p id="either" "1"',
      "else",
      '  p id="either" "2"',
      'p id="twice" "1"',
      'p id="twice" "2"',
      'p "{{ price * 2 }}"',
      'form method="post" action="/save"',
      '  label "Name"',
      '    input name="name"',
      '  input name="bare" required',
      '  button type="submit" "Save"',
      'form method="post" action="/nowhere"',
      '  button aria-label="Go"',
      'button onclick="go()"',
      "  span",
      'p style="color:red" "Red"',
      'form method="get" action="/"',
      '  input type="password" name="p" aria-label="Password"',
      "Card"
    ].map((line) => `    ${line}`).join("\n").replace(/\n {4}Card$/, ""))
  });
  assert.deepEqual(codes(await inspect(root)), [
    "boolean-attribute", "control-name", "csp-inline-style", "duplicate-id", "duplicate-id", "form-route",
    "inline-handler", "input-label", "password-in-url", "placeholder-syntax", "undefined-data"
  ]);
});

test("unknown components are errors and defined ones are not", async (t) => {
  const root = await project(t, { "resources/views/home.noderframe": `component Card(title)\n  h1 "{{title}}"\n${page('    Card title="Yes"\n    Crad title="No"')}` });
  const report = await inspect(root);
  assert.deepEqual(only(report, "unknown-component").map((issue) => issue.message.split(" ")[1]), ["Crad"]);
});

test("the content security policy decides which other sites may load", async (t) => {
  assert.equal(cspAllows("https://a.example.com/x.js", ["'self'", "https://*.example.com"]), true);
  assert.equal(cspAllows("https://example.com.evil.test/x.js", ["https://example.com"]), false);
  assert.equal(cspAllows("http://cdn.test/x.js", ["https://cdn.test"]), false);
  const root = await project(t, { "resources/views/home.noderframe": page("", '    script src="https://cdn.test/x.js"\n') });
  assert.equal(only(await inspect(root), "csp-external").length, 1);
  assert.equal(only(await inspect(root, { security: { headers: { scriptSrc: ["'self'", "https://cdn.test"] } } }), "csp-external").length, 0);
});

test("security problems are reported without repeating the secret", async (t) => {
  const key = `sk-ant-${"a1B2".repeat(8)}`;
  const root = await project(t, {
    ".env": "NODE_ENV=production\nAPP_DEBUG=true\nAPP_KEY=tooshort\nCORS_ORIGINS=*\nSESSION_SECURE=false\n",
    ".gitignore": "node_modules/\n",
    ".env.example": "APP_KEY=\n",
    "public/backup.sql": "",
    "app/db.js": `const key = "${key}";\ndb.query(\`SELECT * FROM users WHERE id = \${id}\`);\nprocess.env.EXTRA;\n`,
    "server.js": 'app.post("/account", h);\n'
  });
  const report = await inspect(root, { security: { csrf: { exempt: ["/account", "/api"] } } });
  assert.deepEqual(codes(report), ["app-key", "cors-any", "csrf-exempt", "env-not-ignored", "env-undocumented", "exposed-file", "hardcoded-secret", "insecure-session", "production-debug", "sql-interpolation"]);
  assert.ok(!JSON.stringify(report).includes(key));
  assert.ok(!JSON.stringify(report).includes("tooshort"));
});

test("mobile, native, and desktop builds are checked when asked for or set up", async (t) => {
  const root = await project(t, {
    "resources/views/home.noderframe": page('    a href="/account" "Account"'),
    "server.js": 'app.get("/account", h);\n',
    "resources/mobile/home.noderframe": 'main\n  img src="/public/a.png" alt=""\n  input type="checkbox" name="ok"\n  input type="text"\n  video src="/x.mp4"\n'
  });
  const config = {
    mobile: { appId: "com.example.shop", appName: "Shop", views: "resources/views", data: { apiToken: "x" } },
    native: { views: "resources/mobile", entry: "start" },
    desktop: { apiUrl: "http://localhost:3000", devTools: true, window: { width: 400 } },
    security: { cors: [] }
  };
  const quiet = await inspect(root, config);
  assert.deepEqual(quiet.checked.notSetUp, ["mobile", "native", "desktop"]);
  assert.ok(!codes(quiet).some((code) => code.startsWith("app-")));
  assert.deepEqual(codes(quiet), ["native-image-url", "native-input-name", "native-input-type", "native-unsupported"]);

  const full = await inspect(root, config, { target: "all" });
  const byTarget = (target) => [...new Set(full.issues.filter((issue) => issue.target === target).map((issue) => issue.code))].sort();
  assert.deepEqual(byTarget("mobile"), ["app-bundled-secret", "app-id-placeholder", "app-server-links"]);
  assert.ok(byTarget("native").includes("app-entry"));
  assert.deepEqual(byTarget("desktop"), ["app-api-url", "app-bundled-secret", "app-cors", "app-id-placeholder", "desktop-devtools", "desktop-window"]);

  const desktop = await inspect(root, config, { target: "desktop" });
  assert.ok(desktop.issues.length && desktop.issues.every((issue) => issue.target === "desktop"));
  await assert.rejects(() => inspect(root, config, { target: "watch" }), /Unknown QA target: watch/);

  await mkdir(join(root, "platforms/desktop"), { recursive: true });
  const started = await inspect(root, { ...config, desktop: { ...config.desktop, out: "platforms/desktop" } });
  assert.deepEqual(started.checked.platforms, ["web", "desktop"]);
});

test("apps that share an ID and settings the builder refuses are errors", async (t) => {
  const root = await project(t, { "resources/mobile/a/home.noderframe": 'main\n  h1 "A"\n', "resources/mobile/b/home.noderframe": 'main\n  h1 "B"\n' });
  const apps = { a: { appId: "com.acme.app" }, b: { appId: "com.acme.app" } };
  assert.equal(only(await inspect(root, { mobile: { apps } }, { target: "mobile" }), "app-id-duplicate").length, 1);
  assert.equal(only(await inspect(root, { mobile: { appId: "nope" } }), "app-config").length, 1);
});

test("qa.ignore hides accepted findings and counts them", async (t) => {
  const root = await project(t, { "resources/views/home.noderframe": page('    img src="/public/a.png"') });
  const report = await inspect(root, { qa: { ignore: ["missing-asset", "image-alt:resources/views/admin"] } });
  assert.deepEqual(codes(report), ["image-alt"]);
  assert.equal(report.ignored, 1);
});

test("the text report groups repeats, and each run is compared with the last", async (t) => {
  const image = '    img src="/public/cool.css"\n';
  const root = await project(t, { "resources/views/home.noderframe": page(image.repeat(5)) });
  const first = await inspect(root);
  assert.match(formatQaReport(first), /home\.noderframe:8, .*\(\+2 more\)/);
  assert.match(qaMarkdown(first), /\(\+4 more\)/);
  assert.equal(await saveQaRun(first), null);
  await writeFile(join(root, "resources/views/home.noderframe"), page('    button'));
  assert.deepEqual(await saveQaRun(await inspect(root)), { added: 1, fixed: 1 });
  assert.equal(await readFile(join(root, ".noderyx/qa/.gitignore"), "utf8"), "*\n");
});

test("recorded text is stripped of personal data and credentials", () => {
  const text = redact(`mysql://root:hunter2@db/x jo@example.com password=hunter2 token: "abc" ${"Ab3_".repeat(10)} 4111111111111111`);
  for (const secret of ["hunter2", "jo@", "abc", "Ab3_", "4111"]) assert.ok(!text.includes(secret), text);
});

test("a running app records failures, broken links, and nothing private", async (t) => {
  const root = await project(t, { "app/boom.js": "" });
  const app = noderyx({ security: { csrf: false, session: false, rateLimit: false }, qa: false });
  app.qa = createCollector(root);
  app.get("/users/:id", () => { throw new Error("Lookup failed for jo@example.com"); });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  t.mock.method(console, "error", () => {});
  for (let index = 0; index < 2; index += 1) await fetch(`${base}/users/42?token=private-value`, { headers: { cookie: "a=cookie-value" } });
  await fetch(`${base}/typo?q=private-value`, { headers: { referer: `${base}/shop?x=private-value` } });
  await fetch(`${base}/wp-login.php`);

  const log = await readFile(join(root, ".noderyx/qa/runtime.jsonl"), "utf8");
  for (const secret of ["private-value", "cookie-value", "jo@example.com", "/users/42", "127.0.0.1", "wp-login"]) assert.ok(!log.includes(secret), secret);
  const { events, issues } = runtimeIssues(root);
  assert.equal(events, 3);
  const [error] = issues.filter((issue) => issue.code === "runtime-error");
  assert.equal(error.count, 2);
  assert.match(error.message, /GET \/users\/:id failed with 500/);
  assert.match(issues.find((issue) => issue.code === "runtime-not-found").message, /\/typo was opened from a link on \/shop/);
});

test("a recorded error becomes a suggestion once its file changes", async (t) => {
  const root = await project(t, { "app/a.js": "x", ".noderyx/qa/runtime.jsonl": `not json\n${JSON.stringify({ at: "2026-01-02T00:00:00.000Z", type: "error", status: 500, method: "GET", route: "/", name: "Error", message: "m", file: "app/a.js", line: 1 })}\n` });
  assert.equal(runtimeIssues(root).issues[0].severity, "info");
  await utimes(join(root, "app/a.js"), new Date("2026-01-01"), new Date("2026-01-01"));
  assert.equal(runtimeIssues(root).issues[0].severity, "warning");
});

test("collection is off unless the development server or QA_COLLECT asks", (t) => {
  const names = ["QA_COLLECT", "NODERYX_DEV_SERVER"];
  const before = names.map((name) => process.env[name]);
  t.after(() => names.forEach((name, index) => { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; }));
  names.forEach((name) => delete process.env[name]);
  const collects = (environment) => Boolean(noderyx({ environment, security: { csrf: false, session: false } }).qa);
  assert.equal(collects("development"), false);
  process.env.NODERYX_DEV_SERVER = "true";
  assert.equal(collects("development"), true);
  assert.equal(collects("production"), false);
  process.env.QA_COLLECT = "false";
  assert.equal(collects("development"), false);
  process.env.QA_COLLECT = "true";
  assert.equal(collects("production"), true);
});

test("--url visits the running site and never opens destructive links", async (t) => {
  const root = await project(t);
  const visited = [];
  const app = noderyx({ security: { csrf: false, session: false, rateLimit: false }, qa: false });
  const html = (path, body) => app.get(path, ({ text }) => { visited.push(path); return text(body, 200, "text/html"); });
  html("/", '<a href="/ok">a</a><a class="x" href="/gone">b</a><a href="/logout">c</a><a href="https://example.com/x">d</a>');
  html("/ok", "<p>Write {{name}} in a view</p>");
  html("/logout", "bye");
  app.get("/fails", () => { throw new Error("no"); });
  await writeFile(join(root, "server.js"), 'app.get("/fails", h);\n');
  t.mock.method(console, "error", () => {});
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const report = await inspect(root, {}, { url: `http://127.0.0.1:${server.address().port}` });
  assert.deepEqual(codes(report), ["live-error", "live-not-found"]);
  assert.deepEqual(visited, ["/", "/ok"]);
  await assert.rejects(() => inspect(root, {}, { url: "http://127.0.0.1:1" }), /Start the app first/);
});

test("every reported code is explained", async () => {
  const folder = fileURLToPath(new URL("../framework/qa/", import.meta.url));
  const files = [fileURLToPath(new URL("../framework/qa.js", import.meta.url)), ...(await readdir(folder)).map((name) => join(folder, name))];
  const used = new Set();
  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(/(?:"(?:error|warning|info)"|"info"\)?),\s*"([a-z][a-z-]+)"|\bcode: "([a-z][a-z-]+)"/g)) used.add(match[1] ?? match[2]);
  }
  used.delete("warning");
  used.delete("info");
  assert.ok(used.size > 60, `found ${used.size}`);
  assert.deepEqual([...used].filter((code) => !QA_KNOWLEDGE[code]), []);
  assert.deepEqual(Object.keys(QA_KNOWLEDGE).filter((code) => !used.has(code)), []);
  assert.match(explainQa("csrf-exempt"), /Read more: docs\/SECURITY\.md/);
  assert.throws(() => explainQa("nope"), /Unknown QA code/);
});

test("qa:projects collects several projects without writing to them", async (t) => {
  const broken = page("    button");
  const root = await project(t, {
    "sites/a/package.json": '{"name":"site-a"}', "sites/a/noderyx.config.js": 'console.log("noise"); export default {};', "sites/a/public/cool.css": "", "sites/a/resources/views/home.noderframe": broken,
    "sites/b/package.json": '{"name":"site-b"}', "sites/b/noderyx.config.js": 'throw new Error("bad config");'
  });
  const summary = await inspectProjects([join(root, "sites")]);
  assert.equal(summary.counts.projects, 2);
  assert.ok(summary.common.some((item) => item.code === "control-name"));
  assert.match(summary.projects.find((item) => item.failed).failed, /bad config/);
  assert.equal(summary.ok, false);
  assert.equal(existsSync(join(root, "sites/a/.noderyx")), false);
  await assert.rejects(() => inspectProjects([join(root, "public")]), /No Noderyx projects found/);
});

test("a newly created project passes QA, and the CLI writes reports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "noderyx-qa-new-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  assert.equal(cli(root, "new", "fresh", "--no-install").status, 0);
  const app = join(root, "fresh");
  for (const name of ["noderyx-native", "noderyx-router", "untitled-live", "error-debug", "json-viewer"]) assert.ok(existsSync(join(app, "public", `${name}.js`)), name);
  // The generated config imports the package, which --no-install leaves out.
  await rm(join(app, "noderyx.config.js"));
  await writeFile(join(app, "noderyx.config.js"), "export default {};\n");
  const result = cli(app, "qa", "--json", "--out=qa-results/report.md");
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.issues.filter((issue) => issue.severity !== "info").map((issue) => `${issue.code} ${issue.file}:${issue.line} ${issue.message}`), []);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(join(app, "qa-results/report.md"), "utf8"), /^# QA report: fresh/);
});
