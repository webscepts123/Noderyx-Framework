import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const SKIPPED_FOLDERS = new Set(["node_modules", ".git", ".noderyx"]);

/** Every file below a directory, sorted, without dependencies or tool state. */
export async function filesBelow(directory, accept = () => true) {
  if (!existsSync(directory)) return [];
  const found = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const target = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_FOLDERS.has(entry.name)) found.push(...await filesBelow(target, accept));
    } else if (entry.isFile() && accept(target)) found.push(target);
  }
  return found;
}

export function display(root, file) {
  return relative(root, file).replaceAll("\\", "/");
}

export function lineOf(source, offset) {
  let line = 1;
  for (let index = source.indexOf("\n"); index !== -1 && index < offset; index = source.indexOf("\n", index + 1)) line += 1;
  return line;
}

/**
 * Look a path up in a list of real file names. Windows and macOS accept the
 * wrong letter case and Linux servers do not, so "case" is its own answer.
 */
export function pathLookup(paths) {
  const exact = new Set(paths);
  const folded = new Map(paths.map((path) => [path.toLowerCase(), path]));
  return (path) => {
    if (exact.has(path)) return { status: "found", actual: path };
    const actual = folded.get(path.toLowerCase());
    return actual ? { status: "case", actual } : { status: "missing", actual: null };
  };
}
