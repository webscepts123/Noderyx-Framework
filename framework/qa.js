import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTemplate, pagesOnly } from "./layouts.js";
import { mobileAppConfig, mobileApps } from "./mobile.js";
import { display, filesBelow, pathLookup } from "./qa/files.js";
import { QA_KNOWLEDGE } from "./qa/knowledge.js";
import { inspectLive } from "./qa/live.js";
import { inspectPlatforms } from "./qa/platforms.js";
import { analyse, inspectCode, readManifest, readSources } from "./qa/project.js";
import { qaDirectory, runtimeIssues } from "./qa/runtime.js";
import { runProject } from "./qa/run.js";
import { inspectTemplate, webPolicy } from "./qa/templates.js";

const VIEW_EXTENSIONS = new Set([".noderframe", ".untitled"]);
export const QA_TARGETS = ["web", "mobile", "native", "desktop"];
const SEVERITIES = ["error", "warning", "info"];
const HISTORY_LIMIT = 30;

function routeFor(file, root) {
  const path = display(root, file);
  const route = path.slice(0, -extname(path).length);
  return route === "home" || route === "index" ? "" : route;
}

function requestedTargets(target = "auto") {
  const names = String(target).split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (names.includes("auto")) return { requested: new Set(), only: null };
  if (names.includes("all")) return { requested: new Set(QA_TARGETS), only: null };
  const unknown = names.find((name) => !QA_TARGETS.includes(name));
  if (unknown || !names.length) throw new Error(`Unknown QA target: ${unknown ?? target}. Choose: ${QA_TARGETS.join(", ")}, or all`);
  return { requested: new Set(names), only: new Set(names) };
}

/** Folders of views, and which renderers each one has to satisfy. */
function viewGroups(config, root, requested) {
  const web = resolve(root, config.views ?? "resources/views");
  const native = resolve(root, config.native?.views ?? "resources/mobile");
  const groups = [{ kind: "web", directory: web, mode: "web", required: true }];
  const apps = mobileApps(config).flatMap((name) => {
    try { return [resolve(root, mobileAppConfig(config, name).mobile.views)]; } catch { return []; }
  });
  for (const directory of [...new Set([...apps, native])]) {
    if (directory === web) {
      // One folder for both: hold it to native rules once a native app exists.
      if (requested.has("native") || existsSync(resolve(root, config.native?.out ?? "native"))) groups[0].mode = "both";
    } else groups.push({ kind: "native", directory, mode: "native", required: apps.length === 0 });
  }
  return groups;
}

function ignoreRules(config) {
  const rules = (config.qa?.ignore ?? []).map(String);
  return (issue) => rules.some((rule) => {
    const split = rule.indexOf(":");
    if (split === -1) return rule === issue.code;
    return rule.slice(0, split) === issue.code && issue.file.startsWith(rule.slice(split + 1));
  });
}

/**
 * Inspect a project without running it.
 *
 *   root     project folder (default: the current one)
 *   target   "auto", "all", or a list of web, mobile, native, desktop
 *   syntax   ask Node.js to parse every script (default true)
 *   url      also visit the running app at this address
 *   run      start the app, build its mobile and desktop versions, run its tests
 *   tests    false leaves npm test out of `run`
 */
export async function inspectProject(config = {}, options = {}) {
  const root = resolve(options.root ?? process.cwd());
  const { requested, only } = requestedTargets(options.target);
  const found = [];
  const add = (issue) => found.push(issue);
  const manifest = await readManifest(join(root, "package.json"));

  for (const required of ["package.json", "noderyx.config.js", "public/cool.css"]) {
    if (!existsSync(join(root, required))) add({ severity: "error", code: "missing-file", target: "web", file: required, line: 1, message: `Required file is missing: ${required}`, fix: `Restore or create ${required}.` });
  }

  const sources = await readSources(root);
  const analysis = analyse(sources);
  const publicDirectory = join(root, "public");
  const publicFiles = await filesBelow(publicDirectory);
  const packages = config.packages ?? [];
  const context = {
    serverRoutes: analysis.routes,
    // Routes added by computed paths or installed packages cannot be read here.
    routesComplete: analysis.unresolved === 0 && packages.length === 0,
    asset: pathLookup(publicFiles.map((file) => display(publicDirectory, file))),
    headers: webPolicy(config),
    frameworkPaths: new Set([
      "/manifest.webmanifest", "/sw.js",
      ...(sources.some(({ masked }) => /\bregisterMobileUi\s*\(/.test(masked)) ? ["/mobile-studio"] : [])
    ])
  };

  const links = [];
  let checkedFiles = 0;
  const claimed = new Set();
  let webViews = [];
  for (const group of viewGroups(config, root, requested)) {
    const folder = display(root, group.directory);
    const files = (await filesBelow(group.directory, (file) => VIEW_EXTENSIONS.has(extname(file)))).filter((file) => !claimed.has(file));
    files.forEach((file) => claimed.add(file));
    if (!files.length) {
      if (group.required) add({ severity: group.kind === "native" ? "warning" : "error", code: "missing-views", target: group.kind, file: folder, line: 1, message: `No ${group.kind} views were found.`, fix: `Add a .noderframe file under ${folder}.` });
      continue;
    }
    // Layouts and included files are judged as part of the pages that use them.
    const pages = new Set(await pagesOnly(files, group.directory));
    const views = new Set([...pages].map((file) => routeFor(file, group.directory)));
    views.add("");
    if (group.kind === "web") {
      webViews = files.map((file) => display(group.directory, file).replace(/\.\w+$/, ""));
      const supplied = new Map();
      for (const { view, keys } of analysis.renders) {
        const known = supplied.get(view);
        if (keys === null || known === null) supplied.set(view, null);
        else supplied.set(view, new Set([...(known ?? []), ...keys]));
      }
      context.renderKeys = (file) => supplied.get(display(group.directory, join(root, file)).replace(/\.\w+$/, "")) ?? null;
    }
    const groupContext = {
      ...context, views,
      shared: analysis.shared,
      viewFile: (label) => display(root, join(group.directory, label)),
      viewName: pathLookup(files.map((file) => display(group.directory, file).replace(/\.\w+$/, "")))
    };
    // A shared file has the same findings on every page, so report them once.
    const seen = new Set();
    const unseen = (items) => {
      const fresh = items.filter((item) => !seen.has(JSON.stringify(item)));
      fresh.forEach((item) => seen.add(JSON.stringify(item)));
      return fresh;
    };
    for (const path of files) {
      const file = display(root, path);
      const template = await loadTemplate(path, { root: group.directory }).catch((error) => ({ error }));
      checkedFiles += 1;
      if (!pages.has(path) && !template.error) continue;
      const result = inspectTemplate(template, file, group.mode, groupContext);
      unseen(result.issues).forEach(add);
      if (group.kind === "web") links.push(...unseen(result.links));
    }
  }

  await inspectCode({
    root, config, sources, analysis, publicFiles, add,
    viewLookup: pathLookup(webViews),
    viewsDirectory: config.views ?? "resources/views",
    framework: await import("./index.js"),
    syntax: options.syntax !== false
  });
  const platforms = await inspectPlatforms({ config, root, requested, links, manifest, add });

  const runtime = runtimeIssues(root);
  runtime.issues.forEach(add);
  const run = options.run
    ? await runProject({ root, config, routes: analysis.routes, manifest, requested, tests: options.tests, entry: options.entry, startTimeout: options.startTimeout, add })
    : null;
  let live = null;
  if (options.url) {
    const { issues, ...summary } = await inspectLive(options.url, { routes: analysis.routes });
    issues.forEach(add);
    live = summary;
  }

  const ignored = ignoreRules(config);
  const relevant = found.filter((issue) => !only || only.has(issue.target));
  const issues = relevant.filter((issue) => !ignored(issue))
    .map((issue) => ({ ...issue, category: QA_KNOWLEDGE[issue.code]?.category ?? "Other" }))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const count = (severity) => issues.filter((issue) => issue.severity === severity).length;
  const counts = { errors: count("error"), warnings: count("warning"), info: count("info") };

  const installed = await readManifest(join(root, "node_modules/noderyx-framework/package.json"))
    ?? await readManifest(fileURLToPath(new URL("../package.json", import.meta.url)));
  return {
    ok: counts.errors === 0,
    root,
    project: { name: manifest?.name ?? null, version: manifest?.version ?? null, framework: installed?.version ?? null, node: process.version },
    checkedFiles,
    checked: {
      views: checkedFiles, scripts: sources.length, routes: analysis.routes.length, publicFiles: publicFiles.length,
      runtimeEvents: runtime.events, platforms: only ? [...only] : ["web", ...platforms.checked],
      notSetUp: only ? [] : platforms.skipped, live, run
    },
    counts,
    ignored: relevant.length - issues.length,
    issues
  };
}

const fingerprint = (issue) => [issue.code, issue.file, issue.message.replace(/\d+/g, "#")].join("|");

/**
 * Compare with the previous run and save this one in .noderyx/qa, so the next
 * report can say what is new and what was fixed.
 */
export async function saveQaRun(report, target = "auto") {
  const file = join(qaDirectory(report.root), "history.json");
  let saved = {};
  try { saved = JSON.parse(await readFile(file, "utf8")) ?? {}; } catch {}
  // A run for one platform sees fewer issues, so only compare like with like.
  const previous = saved.last?.[target];
  const current = [...new Set(report.issues.map(fingerprint))];
  const changes = Array.isArray(previous)
    ? { added: current.filter((item) => !previous.includes(item)).length, fixed: previous.filter((item) => !current.includes(item)).length }
    : null;
  const runs = [...(Array.isArray(saved.runs) ? saved.runs : []), { at: new Date().toISOString(), target, ...report.counts }].slice(-HISTORY_LIMIT);
  await writeFile(file, `${JSON.stringify({ last: { ...saved.last, [target]: current }, runs }, null, 2)}\n`);
  return changes;
}

function grouped(issues) {
  const groups = Map.groupBy(issues, (issue) => [issue.severity, issue.code, issue.message, issue.fix].join("|"));
  return [...groups.values()];
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function resultLine({ counts }) {
  return `Result: ${counts.errors} error(s), ${counts.warnings} warning(s)${counts.info ? `, ${counts.info} suggestion(s)` : ""}`;
}

function coverage(checked) {
  return [
    plural(checked.views, "view"), plural(checked.scripts, "script"), plural(checked.routes, "route"),
    plural(checked.publicFiles, "public file"),
    ...(checked.runtimeEvents ? [plural(checked.runtimeEvents, "recorded event")] : []),
    ...(checked.live ? [`${plural(checked.live.visited, "live page")} on ${checked.live.origin}`] : [])
  ].join(", ");
}

function runLines({ app, builds, tests }) {
  const lines = [];
  const opened = app ?? null;
  if (opened) {
    lines.push(`Started the app and opened ${plural(opened.visited, "page")}`);
    if (opened.untested.length) lines.push(`Not opened, because they need a real value or a sign-in: ${opened.untested.slice(0, 5).join(", ")}${opened.untested.length > 5 ? ` (+${opened.untested.length - 5} more)` : ""}`);
  }
  const built = builds.filter((item) => item.ok);
  if (built.length) lines.push(`Built ${built.map((item) => `${item.app ? `${item.app} ` : ""}${item.target} (${plural(item.pages, item.target === "native" ? "screen" : "page")})`).join(", ")}`);
  if (tests) lines.push(`npm test ${tests}`);
  return lines;
}

export function formatQaReport(report, { all = false } = {}) {
  const { checked } = report;
  const lines = [`Noderyx QA — ${report.project?.name ?? report.root}`, `Checked ${coverage(checked)} for ${checked.platforms.join(", ")}`];
  if (checked.notSetUp.length) lines.push(`Not set up yet: ${checked.notSetUp.join(", ")}. Check them anyway with --target=all`);
  if (checked.run) lines.push(...runLines(checked.run));
  if (!report.issues.length) lines.push("✓ No issues found.");

  const labels = { error: ["✗", "ERRORS — fix these first"], warning: ["!", "WARNINGS"], info: ["·", "SUGGESTIONS"] };
  for (const severity of SEVERITIES) {
    const issues = report.issues.filter((issue) => issue.severity === severity);
    if (!issues.length) continue;
    const [mark, heading] = labels[severity];
    lines.push("", heading);
    // The same problem in many places is one thing to fix, so say it once.
    for (const group of grouped(issues)) {
      const [first] = group;
      const shown = all ? group : group.slice(0, 3);
      lines.push(`${mark} ${first.code}  ${shown.map((issue) => `${issue.file}:${issue.line}`).join(", ")}${group.length > shown.length ? ` (+${group.length - shown.length} more)` : ""}`);
      lines.push(`  ${first.message}`);
      if (first.fix) lines.push(`  Fix: ${first.fix}`);
    }
  }
  lines.push("", resultLine(report));
  if (report.changes) lines.push(`Since the last run: ${report.changes.added} new, ${report.changes.fixed} fixed`);
  const repairs = report.issues.filter((issue) => issue.edit).length;
  if (repairs) lines.push(`${repairs} can be repaired for you: noderyx qa --fix`);
  if (report.ignored) lines.push(`${report.ignored} hidden by qa.ignore in noderyx.config.js`);
  if (report.issues.length) lines.push(`Learn more: noderyx qa --explain=${report.issues[0].code}`);
  return lines.join("\n");
}

const cell = (value) => String(value).replaceAll("|", "\\|").replaceAll("<", "&lt;").replace(/\s+/g, " ");

export function qaMarkdown(report) {
  const { project, checked } = report;
  const lines = [
    `# QA report: ${project.name ?? "project"}`, "",
    `${resultLine(report)}. Checked ${coverage(checked)} for ${checked.platforms.join(", ")}.`, "",
    `Framework ${project.framework ?? "unknown"}, Node.js ${project.node}.`
  ];
  for (const [category, issues] of Map.groupBy(report.issues, (issue) => issue.category)) {
    lines.push("", `## ${category}`, "", "| Severity | Where | Problem | Fix |", "| --- | --- | --- | --- |");
    for (const group of grouped(issues)) {
      const [first] = group;
      lines.push(`| ${first.severity} | ${cell(`${first.file}:${first.line}`)}${group.length > 1 ? ` (+${group.length - 1} more)` : ""} | ${cell(first.message)} | ${cell(first.fix ?? "")} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Write a report as JSON, or as Markdown when the name ends in .md. */
export async function writeQaReport(report, file, markdown = qaMarkdown) {
  const target = resolve(file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, extname(target).toLowerCase() === ".md" ? markdown(report) : `${JSON.stringify(report, null, 2)}\n`);
  return target;
}
