import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { builtinModules } from "node:module";
import { availableParallelism } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { display, filesBelow, lineOf, pathLookup } from "./files.js";
import { collectConstants, findActions, findClasses, findErrorPages, findExports, findImports, findRenders, findRoutes, findShares, scan } from "./javascript.js";
import { routeMatches, shadows } from "./routes.js";

const CODE_FOLDERS = ["app", "routes", "src", "lib", "config", "database", "packages"];
const SCRIPT = new Set([".js", ".mjs", ".cjs"]);
const MAX_SOURCE = 1024 * 1024;
const LARGE_ASSET = 1024 * 1024;
const BUILTINS = new Set(builtinModules);

// Formats specific enough that a match is a credential, not a coincidence.
const CREDENTIALS = [
  ["an Anthropic API key", /\bsk-ant-[\w-]{20,}/],
  ["an OpenAI API key", /\bsk-(?!ant-)(?=[\w-]*\d)(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ["a live Stripe key", /\b[rs]k_live_[A-Za-z0-9]{20,}/],
  ["a private key", /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s*[A-Za-z0-9+/=\\]/]
];

/** Read the application's own JavaScript. Nothing here is executed. */
export async function readSources(root) {
  const topLevel = (await filesBelowShallow(root)).filter((file) => SCRIPT.has(extname(file)));
  const nested = [];
  for (const folder of CODE_FOLDERS) nested.push(...await filesBelow(join(root, folder), (file) => SCRIPT.has(extname(file))));
  const sources = [];
  for (const path of [...topLevel, ...nested]) {
    if ((await stat(path)).size > MAX_SOURCE) continue;
    const source = await readFile(path, "utf8");
    sources.push({ path, file: display(root, path), source, ...scan(source) });
  }
  return sources;
}

async function filesBelowShallow(root) {
  return (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(root, entry.name));
}

/** What the source says about routes, controllers, and rendered views. */
export function analyse(sources) {
  const constants = collectConstants(sources);
  const routes = [];
  const renders = [];
  const actions = [];
  const shared = [];
  const classes = new Map();
  let unresolved = 0;

  for (const source of sources) {
    const at = (item) => ({ ...item, file: source.file, line: lineOf(source.source, item.offset) });
    const found = findRoutes(source, constants);
    unresolved += found.unresolved;
    routes.push(...found.routes.map(at));
    source.classes = findClasses(source);
    for (const item of source.classes) classes.set(item.name, item);
    renders.push(...findRenders(source, constants, source.classes).map(at));
    actions.push(...findActions(source).map(at));
    renders.push(...findErrorPages(source, constants).map(at));
    shared.push(...findShares(source));
  }
  return { constants, routes, renders, actions, shared, classes, unresolved };
}

function checkRoutes({ routes }, add) {
  const own = routes.filter((route) => route.onApp);
  own.forEach((route, index) => {
    // Order between functions depends on the caller, so compare within one.
    const earlier = own.slice(0, index).find((item) => item.file === route.file && item.block === route.block && item.method === route.method && shadows(item.path, route.path));
    if (!earlier) return;
    if (earlier.path === route.path) add("warning", "duplicate-route", route.file, route.line, `${route.method} ${route.path} is already registered on line ${earlier.line}, so this handler never runs.`, "Remove one of the two routes.");
    else add("warning", "shadowed-route", route.file, route.line, `${route.method} ${route.path} is never reached: ${earlier.path} on line ${earlier.line} answers first.`, `Move ${route.path} above ${earlier.path}.`);
  });
}

function checkControllers({ actions, classes }, add) {
  for (const { controller, action, file, line } of actions) {
    const members = [];
    let current = classes.get(controller);
    while (current) {
      members.push(...current.members);
      if (current.parent === "Controller" || current.parent === null) break;
      current = classes.get(current.parent);
    }
    // An unknown class or parent may define the action elsewhere.
    if (current && !members.includes(action)) add("error", "controller-action", file, line, `${controller} has no ${action}() action, so this route fails with a 500.`, `Add async ${action}() to ${controller} or correct the name.`);
  }
}

function checkViews({ renders }, lookup, viewsDirectory, add) {
  for (const { view, file, line, call = "render" } of renders) {
    const result = lookup(view);
    const used = call === "render" ? `render("${view}")` : `The errorPage view "${view}"`;
    if (result.status === "missing") add("error", "missing-view", file, line, `${used} has no matching file in ${viewsDirectory}.`, `Create ${viewsDirectory}/${view}.noderframe or correct the name.`);
    if (result.status === "case") add("error", "filename-case", file, line, `${used} does not match the file name ${result.actual}. It works on Windows and macOS and fails on a Linux server.`, `Use the exact name: ${result.actual}`, { from: view, to: result.actual });
  }
}

async function readManifest(file) {
  try { return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")); } catch { return null; }
}

async function checkImports(root, sources, framework, add) {
  const local = new Map(sources.map((source) => [source.path, source]));
  const files = await filesBelow(root, (file) => !/[\\/](?:platforms|dist|coverage)[\\/]/.test(file));
  const lookup = pathLookup(files.map((file) => display(root, file)));
  const manifests = new Map();

  const declared = async (path) => {
    const names = new Set();
    for (let folder = dirname(path); ; folder = dirname(folder)) {
      if (!manifests.has(folder)) manifests.set(folder, await readManifest(join(folder, "package.json")));
      const manifest = manifests.get(folder);
      if (manifest) {
        if (manifest.name) names.add(manifest.name);
        for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
          Object.keys(manifest[section] ?? {}).forEach((name) => names.add(name));
        }
      }
      if (folder === root || dirname(folder) === folder) return names;
    }
  };

  for (const source of sources) {
    for (const { specifier, names, offset } of findImports(source)) {
      const line = lineOf(source.source, offset);
      if (specifier.startsWith(".")) {
        const path = resolve(dirname(source.path), specifier.split("?")[0]);
        const wanted = display(root, path);
        if (wanted.startsWith("..") || !extname(wanted)) continue;
        const result = lookup(wanted);
        if (result.status === "missing" && !existsSync(path)) add("error", "missing-import", source.file, line, `Imported file does not exist: ${specifier}`, `Create ${wanted} or correct the path.`);
        if (result.status === "case") add("error", "filename-case", source.file, line, `${specifier} is saved as ${result.actual}. It works on Windows and macOS and fails on a Linux server.`, "Match the exact letter case of the file name.", { from: specifier, to: specifier.slice(0, -result.actual.length) + result.actual.slice(-specifier.length) });
        const exported = names.length && local.has(path) ? findExports(local.get(path)) : null;
        for (const name of exported ? names : []) {
          if (!exported.has(name)) add("error", "missing-export", source.file, line, `${specifier} does not export ${name}, so the app stops when it starts.`, `Export ${name} from ${wanted} or correct the import.`);
        }
        continue;
      }
      if (/^(?:node:|file:|data:|https?:|#|\/)/.test(specifier) || !specifier) continue;
      const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
      if (BUILTINS.has(name)) continue;
      if (name === "noderyx-framework" && specifier === name && framework) {
        for (const item of names) if (!(item in framework)) add("error", "missing-export", source.file, line, `This framework version has no export named ${item}.`, "Check docs/UPGRADING.md for its new name, or correct the spelling.");
      }
      if (!(await declared(source.path)).has(name)) add("warning", "missing-dependency", source.file, line, `${name} is used but not listed in package.json, so a clean install does not include it.`, `Run: npm install ${name}`);
    }
  }
}

function checkCode(sources, config, routes, add) {
  for (const { file, source, code, masked } of sources) {
    const report = (severity, issueCode, offset, message, fix) => add(severity, issueCode, file, lineOf(source, offset), message, fix);
    for (const match of masked.matchAll(/\.(?:query|execute)\s*\(\s*(`)/g)) {
      const start = match.index + match[0].length;
      const end = masked.indexOf("`", start);
      if (!/^database\//.test(file) && masked.slice(start, end).includes("${")) report("warning", "sql-interpolation", match.index, "A value is placed directly in an SQL string, which can let a visitor change the query.", "Use placeholders and pass values separately: db.query(\"... WHERE id = ?\", [id]).");
    }
    for (const match of masked.matchAll(/(?:^|[^.\w$])(?:eval\s*\(|new\s+Function\s*\()/g)) report("warning", "unsafe-eval", match.index, "Code is built from text while the app runs.", "Replace it with a function or a lookup table.");
    for (const match of masked.matchAll(/\bcsrf\s*:\s*false\b/g)) {
      // Without sessions there is no signed-in user for CSRF to protect.
      if (!/\bsession\s*:\s*false\b/.test(masked)) report("warning", "csrf-disabled", match.index, "CSRF protection is off for the whole application.", "Remove csrf: false, and exempt only token-authenticated API paths: csrf: { exempt: [\"/api\"] }.");
    }
  }

  const exempt = typeof config.security?.csrf === "object" ? config.security.csrf?.exempt ?? [] : [];
  for (const pattern of exempt) {
    if (typeof pattern !== "string" || /^\/(?:api|webhooks?)(?:\/|$)/.test(pattern)) continue;
    const exposed = routes.filter((route) => route.method !== "GET" && (routeMatches(route.path, pattern) || route.path.startsWith(`${pattern}/`)));
    if (exposed.length) add("warning", "csrf-exempt", "noderyx.config.js", 1, `${pattern} accepts changes without a CSRF check, so another site can submit it for a signed-in user.`, "Remove it from security.csrf.exempt. If two local projects share cookies, give each its own SESSION_COOKIE and host name instead.");
  }
}

/** Ask Node.js itself to parse each file. --check never runs the code. */
async function checkSyntax(sources, add) {
  const queue = [...sources];
  const worker = async () => {
    for (let source = queue.shift(); source; source = queue.shift()) {
      const stderr = await new Promise((done) => {
        execFile(process.execPath, ["--check", source.path], { timeout: 20_000, windowsHide: true }, (error, _stdout, output) => done(error ? output : null));
      });
      if (!stderr || !/SyntaxError/.test(stderr)) continue;
      const line = Number(stderr.match(/:(\d+)\r?\n/)?.[1] ?? 1);
      add("error", "javascript-syntax", source.file, line, stderr.match(/SyntaxError: (.*)/)?.[1]?.trim() ?? "Invalid JavaScript.", "Correct the syntax; the app cannot start while this file is broken.");
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, worker));
}

async function checkEnvironment(root, sources, add) {
  const read = async (name) => {
    try { return parseEnv(await readFile(join(root, name), "utf8")); } catch { return null; }
  };
  const env = await read(".env");
  const example = await read(".env.example");
  if (!env) add("warning", "environment", ".env", 1, "No local .env file was found.", "Copy .env.example to .env and generate APP_KEY.");
  else {
    const production = env.NODE_ENV === "production";
    if (!env.APP_KEY) add("warning", "app-key", ".env", 1, "APP_KEY is empty, so sessions and forms cannot be signed.", "Run: npx noderyx spark:key");
    else if (env.APP_KEY.length < 32) add("error", "app-key", ".env", 1, "APP_KEY is shorter than 32 characters, so the app refuses to start.", "Run: npx noderyx spark:key --force");
    if (production && /^(?:1|true|yes|on)$/i.test(env.APP_DEBUG ?? "")) add("error", "production-debug", ".env", 1, "Production runs with APP_DEBUG on, which shows source code and stack traces to visitors.", "Set APP_DEBUG=false.");
    if (production && /^(?:0|false|no|off)$/i.test(env.SESSION_SECURE ?? "")) add("warning", "insecure-session", ".env", 1, "Production session cookies can travel over plain http://.", "Set SESSION_SECURE=true and serve the site over https://.");
    if ((env.CORS_ORIGINS ?? "").split(",").some((origin) => origin.trim() === "*")) add("warning", "cors-any", ".env", 1, "CORS_ORIGINS allows every website.", "List only the addresses that need the API.");
  }

  if (existsSync(join(root, ".gitignore"))) {
    const rules = (await readFile(join(root, ".gitignore"), "utf8")).split(/\r?\n/).map((line) => line.trim());
    if (!rules.some((rule) => /^\/?(?:\*?\.env|\.env\*|\*\*\/\.env)$/.test(rule))) add("warning", "env-not-ignored", ".gitignore", 1, ".env is not ignored by git, so passwords and keys can be committed.", "Add a line with .env to .gitignore.", { append: ".env" });
  }

  if (example) {
    const used = new Set();
    for (const { masked } of sources) for (const match of masked.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]*)/g)) used.add(match[1]);
    const documented = await readFile(join(root, ".env.example"), "utf8");
    const missing = [...used].filter((name) => !(name in example) && !new RegExp(`\\b${name}\\b`).test(documented)).sort();
    if (missing.length) add("info", "env-undocumented", ".env.example", 1, `The code reads settings that .env.example does not mention: ${missing.join(", ")}.`, "Add them to .env.example with a safe example value.");
  }
}

async function checkMigrations(root, sources, directory, add) {
  const folder = display(root, resolve(root, directory));
  for (const source of sources) {
    if (dirname(source.file) !== folder) continue;
    const exported = findExports(source);
    const missing = ["up", "down"].filter((name) => exported && !exported.has(name));
    if (missing.length) add("error", "migration-exports", source.file, 1, `${basename(source.file)} does not export ${missing.join(" and ")}, so npm run migrate stops here.`, "Export async function up(db) and async function down(db).");
  }
}

async function checkPublic(root, files, sources, add) {
  for (const file of files) {
    const name = display(root, file);
    const { size } = await stat(file);
    if (/(?:^|\/)\.env(?:\.|$)|\.(?:sql|pem|key|p12|pfx|bak|sqlite3?|db)$/i.test(name)) add("error", "exposed-file", name, 1, "This file is under public/, so anyone can download it.", "Move it out of public/, and replace any password or key it contains.");
    if (size > LARGE_ASSET && /\.(?:png|jpe?g|gif|webp|avif|svg|css|js)$/i.test(name)) add("info", "large-asset", name, 1, `This file is ${(size / 1024 / 1024).toFixed(1)} MB, which is slow on phones.`, "Resize or compress it; use WebP or AVIF for photos.");
    if ([".js", ".json", ".html"].includes(extname(file)) && size <= MAX_SOURCE) reportCredentials(name, await readFile(file, "utf8"), add);
  }
  for (const source of sources) reportCredentials(source.file, source.source, add);
}

function reportCredentials(file, text, add) {
  for (const [label, pattern] of CREDENTIALS) {
    const match = text.match(pattern);
    // The value itself is never repeated in a report.
    if (match) add("error", "hardcoded-secret", file, lineOf(text, match.index), `This file contains ${label}.`, "Move it to .env, and revoke the old one: it stays in git history.");
  }
}

/** Every check that reads the project's own code and settings. */
export async function inspectCode({ root, config, sources, analysis, viewLookup, viewsDirectory, publicFiles, framework, syntax, add }) {
  const web = (severity, code, file, line, message, fix, edit) => add({ severity, code, target: "web", file, line, message, fix, ...(edit ? { edit } : {}) });
  checkRoutes(analysis, web);
  checkControllers(analysis, web);
  checkViews(analysis, viewLookup, viewsDirectory, web);
  checkCode(sources, config, analysis.routes, web);
  await checkImports(root, sources, framework, web);
  await checkEnvironment(root, sources, web);
  await checkMigrations(root, sources, config.migrations ?? "database/migrations", web);
  await checkPublic(root, publicFiles, sources, web);
  if (syntax) await checkSyntax(sources, web);
}

export { readManifest };
