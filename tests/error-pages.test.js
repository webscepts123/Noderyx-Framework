import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { noderyx } from "../framework/index.js";
import { inspectProject } from "../framework/qa.js";

const CLI = resolve("framework/cli.js");

async function project(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "noderyx-errors-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(root, "resources/views"), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = join(root, "resources/views", `${name}.noderframe`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  }
  return root;
}

async function serve(t, root, configure = () => {}, options = {}) {
  const app = noderyx({
    name: "Shop", views: join(root, "resources/views"), ...options,
    security: { appKey: "x".repeat(40), rateLimit: false, exposeErrors: false, ...options.security }
  });
  app.get("/stop/:status", ({ params, abort }) => abort(Number(params.status)));
  app.get("/crash", () => { throw new Error("secret detail"); });
  configure(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  const logged = t.mock.method(console, "error", () => {});
  return {
    app, logged,
    get: async (path) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { accept: "text/html" } });
      return { status: response.status, headers: response.headers, body: await response.text() };
    }
  };
}

test("the framework's page covers every error in a project with none", async (t) => {
  const { get } = await serve(t, await project(t));
  const missing = await get("/nowhere");
  assert.equal(missing.status, 404);
  assert.match(missing.body, /class="cool-error-page"/);
  assert.match(missing.body, /<title>404 — Page not found \| Shop<\/title>/);
  assert.match(missing.body, /Lost in the routes/);
  assert.match((await get("/stop/429")).body, /429[\s\S]*Request problem[\s\S]*Too many requests/);
  const crash = await get("/crash");
  assert.equal(crash.status, 500);
  assert.match(crash.body, /Something went wrong/);
  assert.doesNotMatch(crash.body, /secret detail/);
});

test("a project's own pages win, the most specific first", async (t) => {
  const { get, app } = await serve(t, await project(t, {
    "errors/404": `p "own 404 {{title}} {{requestId}}"`,
    "errors/4xx": `p "own 4xx {{status}}"`,
    "errors/500": `p "own 500 {{status}}"`,
    "pages/lost": `p "chosen {{status}}"`
  }));
  const missing = await get("/nowhere");
  assert.match(missing.body, new RegExp(`own 404 Page not found ${missing.headers.get("x-request-id")}`));
  assert.match((await get("/stop/403")).body, /own 4xx 403/);
  assert.match((await get("/crash")).body, /own 500 500/);
  assert.match((await get("/stop/503")).body, /own 500 503/);

  app.errorPage(404, "pages/lost");
  assert.match((await get("/nowhere")).body, /chosen 404/);
  assert.match((await get("/stop/403")).body, /own 4xx 403/);
  app.errorPage({ default: "pages/lost" });
  assert.match((await get("/crash")).body, /chosen 500/);
});

test("a 500 page is not used for a missing page, and default covers the rest", async (t) => {
  const only500 = await serve(t, await project(t, { "errors/500": `p "own 500"` }));
  assert.match((await only500.get("/nowhere")).body, /cool-error-page/);
  const all = await serve(t, await project(t, { "errors/default": `p "own {{status}}"` }));
  assert.match((await all.get("/nowhere")).body, /own 404/);
  assert.match((await all.get("/crash")).body, /own 500/);
});

test("a mistake in a custom page falls back to the framework's page", async (t) => {
  const { get, logged } = await serve(t, await project(t, { "errors/404": `div\n  Missing x="1"` }), (app) => {
    app.errorPage(403, "pages/gone");
  });
  const missing = await get("/nowhere");
  assert.equal(missing.status, 404);
  assert.match(missing.body, /cool-error-page/);
  assert.match((await get("/stop/403")).body, /cool-error-page/);
  const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(lines.some((line) => /error page failed\].*errors\/404\.noderframe/.test(line)));
  assert.ok(lines.some((line) => /error page for 403 was not found: pages\/gone/.test(line)));
});

test("errorPage refuses what it cannot use", () => {
  const app = noderyx({ security: { appKey: "x".repeat(40) } });
  for (const key of [200, 600, "4x", "404/../x"]) assert.throws(() => app.errorPage(key, "x"), /An error page is for a status/);
  assert.throws(() => app.errorPage(404), /needs the name of a view/);
});

test("the preview shows the visitor's page during development only", async (t) => {
  const root = await project(t, { "errors/404": `html\n  body\n    p "mine {{message}}"` });
  const development = await serve(t, root, undefined, { environment: "development", security: { exposeErrors: true } });
  const preview = await development.get("/__noderyx/errors/404");
  assert.equal(preview.status, 404);
  assert.match(preview.body, /mine The page you requested could not be found\./);
  assert.match(preview.body, /untitled-live\.js/);
  assert.match((await development.get("/__noderyx/errors/418")).body, /418[\s\S]*Bad request/);
  assert.match((await development.get("/nowhere")).body, /href="\/__noderyx\/errors\/404"/);
  t.mock.restoreAll();

  const production = await serve(t, root, undefined, { environment: "production" });
  const response = await production.get("/__noderyx/errors/500");
  assert.equal(response.status, 404);
  assert.doesNotMatch(response.body, /Something went wrong|untitled-live/);
});

test("make:error creates a page once and leaves an existing one alone", async (t) => {
  const root = await project(t);
  const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", stdio: "pipe" });
  assert.throws(() => cli("make:error"), /make:error 404/);
  assert.match(cli("make:error", "404"), /__noderyx\/errors\/404/);
  assert.throws(() => cli("make:error", "404"), /app\.errorPage\(404, /);
  assert.throws(() => cli("make:error", "default", "--layout"), /make:layout main/);
  cli("make:layout");
  cli("make:error", "default", "--layout");
  assert.match(await readFile(join(root, "resources/views/errors/default.noderframe"), "utf8"), /^layout "layouts\/main"/);

  const { get } = await serve(t, root);
  assert.match((await get("/nowhere")).body, /<title>404 \| Shop<\/title>[\s\S]*<main class="cool-container">\s*<section class="cool-hero">[\s\S]*Page not found/);
  assert.match((await get("/crash")).body, /<title>Something went wrong \| Shop<\/title>[\s\S]*<header[\s\S]*<footer/);
});

test("QA checks the view named in errorPage", async (t) => {
  const root = await project(t, { home: `p "x"`, "pages/oops": `p "x"` });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "x", type: "module" }));
  await writeFile(join(root, "server.js"), `app.errorPage(404, "pages/lost");\napp.errorPage({ "4xx": "pages/oops", default: "pages/none" });\n`);
  const { issues } = await inspectProject({}, { root, target: "web", syntax: false });
  assert.deepEqual(issues.filter((issue) => issue.code === "missing-view").map(({ line, message }) => [line, message.match(/"([^"]+)"/)[1]]),
    [[1, "pages/lost"], [2, "pages/none"]]);
});
