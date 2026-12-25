import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectOne } from "./projects.js";

/**
 * Checks the project in the background while the development server runs, and
 * prints errors as they appear and when they are gone. Warnings stay in
 * `noderyx qa`, so the terminal is quiet unless something is broken.
 */
export function createDevQa(root, { log = console.log, inspect = inspectOne } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "noderyx-qa-dev-"));
  let running = false;
  let again = false;
  let previous = "";
  let closed = false;

  async function check() {
    if (closed) return;
    if (running) { again = true; return; }
    running = true;
    try {
      const report = await inspect(root, "auto", scratch, "dev");
      if (closed) return;
      const errors = report.failed
        ? [`✗ ${report.failed}`]
        : report.issues.filter((issue) => issue.severity === "error").map((issue) => `✗ ${issue.file}:${issue.line}  ${issue.message}${issue.fix ? `\n  Fix: ${issue.fix}` : ""}`);
      const text = errors.join("\n");
      if (text && text !== previous) log(`\nQA found ${errors.length} error${errors.length === 1 ? "" : "s"}:\n${text}\n`);
      else if (!text && previous) log("\n✓ QA: the errors are fixed.\n");
      previous = text;
    } catch (error) {
      if (!closed) log(`QA could not check the project: ${error.message}`);
    } finally {
      running = false;
      if (again) { again = false; await check(); }
    }
  }

  return {
    check,
    close() {
      closed = true;
      try { rmSync(scratch, { recursive: true, force: true }); } catch {}
    }
  };
}
