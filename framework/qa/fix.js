import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Replace text on a line, skipping anything inside quotes when asked. */
function editLine(line, { from, to, bare }) {
  if (!bare) return line.replace(from, () => to);
  let done = false;
  return line.split(/("[^"]*")/).map((part) => {
    if (done || part.startsWith('"')) return part;
    return part.replace(new RegExp(`(^|\\s)${from}(?=\\s|$)`), (_, space) => { done = true; return `${space}${to}`; });
  }).join("");
}

/**
 * Apply the repairs that have exactly one right answer. Each finding that can
 * be repaired carries its own `edit`; everything else is left to the developer.
 */
export async function applyFixes(report) {
  const byFile = Map.groupBy(report.issues.filter((issue) => issue.edit), (issue) => issue.file);
  const fixed = [];
  for (const [file, issues] of byFile) {
    const path = join(report.root, file);
    const source = await readFile(path, "utf8");
    const lines = source.split("\n");
    let appended = "";
    for (const issue of issues) {
      if (issue.edit.append) appended += `${issue.edit.append}\n`;
      else {
        const before = lines[issue.line - 1] ?? "";
        const after = editLine(before, issue.edit);
        if (after === before) continue;
        lines[issue.line - 1] = after;
      }
      fixed.push(issue);
    }
    let result = lines.join("\n");
    if (appended) result += `${result && !result.endsWith("\n") ? "\n" : ""}${appended}`;
    if (result !== source) await writeFile(path, result);
  }
  return fixed;
}
