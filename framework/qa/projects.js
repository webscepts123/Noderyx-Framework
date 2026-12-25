import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QA_KNOWLEDGE } from "./knowledge.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
const SKIPPED = new Set(["node_modules", "platforms", "dist", "build"]);

/** Noderyx projects in a folder, up to three levels down. */
export async function findProjects(folder, depth = 3) {
  const directory = resolve(folder);
  if (existsSync(join(directory, "noderyx.config.js")) || existsSync(join(directory, "untitled.config.js"))) return [directory];
  if (depth === 0) return [];
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED.has(entry.name)) found.push(...await findProjects(join(directory, entry.name), depth - 1));
  }
  return found;
}

/**
 * Each project gets its own process, because loading a config reads that
 * project's .env. Nothing is written into the projects.
 */
export async function inspectOne(root, target, scratch, index) {
  const out = join(scratch, `${index}.json`);
  const output = await new Promise((done) => {
    execFile(process.execPath, [CLI, "qa", "--no-save", `--target=${target}`, `--out=${out}`], { cwd: root, timeout: 300_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (_error, _stdout, stderr) => done(stderr));
  });
  if (!existsSync(out)) return { root, failed: output.trim().split("\n").at(-1) || "QA did not finish" };
  return JSON.parse(await readFile(out, "utf8"));
}

/** Run QA over several projects and collect what they have in common. */
export async function inspectProjects(folders, { target = "auto" } = {}) {
  const roots = [...new Set((await Promise.all(folders.map((folder) => findProjects(folder)))).flat())];
  if (!roots.length) throw new Error(`No Noderyx projects found in: ${folders.join(", ")}`);
  const scratch = await mkdtemp(join(tmpdir(), "noderyx-qa-"));
  const projects = [];
  try {
    for (const [index, root] of roots.entries()) projects.push(await inspectOne(root, target, scratch, index));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  const common = new Map();
  for (const report of projects) {
    for (const issue of report.issues ?? []) {
      const item = common.get(issue.code) ?? { code: issue.code, title: QA_KNOWLEDGE[issue.code]?.title ?? issue.code, severity: issue.severity, count: 0, projects: new Set() };
      if (issue.severity === "error" || (issue.severity === "warning" && item.severity === "info")) item.severity = issue.severity;
      item.count += 1;
      item.projects.add(report.root);
      common.set(issue.code, item);
    }
  }
  const total = (name) => projects.reduce((sum, report) => sum + (report.counts?.[name] ?? 0), 0);
  return {
    ok: projects.every((report) => report.ok === true),
    counts: { projects: projects.length, errors: total("errors"), warnings: total("warnings"), info: total("info") },
    common: [...common.values()].map((item) => ({ ...item, projects: item.projects.size })).sort((a, b) => b.projects - a.projects || b.count - a.count),
    projects
  };
}

const nameOf = (report) => report.project?.name ?? report.root;

export function formatProjectsReport(summary) {
  const lines = [`Noderyx QA — ${summary.counts.projects} project${summary.counts.projects === 1 ? "" : "s"}`, ""];
  for (const report of summary.projects) {
    if (report.failed) lines.push(`✗ ${report.root}`, `  Could not be checked: ${report.failed}`);
    else {
      lines.push(`${report.ok ? "✓" : "✗"} ${nameOf(report)}  (framework ${report.project.framework ?? "unknown"})`,
        `  ${report.root}`, `  ${report.counts.errors} error(s), ${report.counts.warnings} warning(s), ${report.counts.info} suggestion(s)`);
      for (const issue of report.issues.filter((item) => item.severity === "error").slice(0, 5)) lines.push(`  ✗ ${issue.file}:${issue.line}  ${issue.message}`);
    }
  }
  if (summary.common.length) {
    lines.push("", "Most common issues");
    for (const item of summary.common.slice(0, 15)) lines.push(`  ${String(item.count).padStart(4)}  ${item.code.padEnd(22)} ${item.title} (${item.projects} project${item.projects === 1 ? "" : "s"})`);
  }
  lines.push("", `Result: ${summary.counts.errors} error(s), ${summary.counts.warnings} warning(s), ${summary.counts.info} suggestion(s)`, "Full details: run noderyx qa in a project, or add --out=report.json");
  return lines.join("\n");
}

export function projectsMarkdown(summary) {
  const lines = ["# QA report: all projects", "", "| Project | Framework | Errors | Warnings | Suggestions |", "| --- | --- | --- | --- | --- |"];
  for (const report of summary.projects) {
    lines.push(report.failed ? `| ${report.root} | could not be checked | | | |`
      : `| ${nameOf(report)} | ${report.project.framework ?? "unknown"} | ${report.counts.errors} | ${report.counts.warnings} | ${report.counts.info} |`);
  }
  lines.push("", "## Most common issues", "", "| Code | Problem | Times | Projects |", "| --- | --- | --- | --- |");
  for (const item of summary.common) lines.push(`| ${item.code} | ${item.title} | ${item.count} | ${item.projects} |`);
  return `${lines.join("\n")}\n`;
}
