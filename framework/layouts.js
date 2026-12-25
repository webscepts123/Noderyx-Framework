import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import { parse } from "./compiler.js";

/**
 * Layouts are optional. A view that starts with `layout "layouts/main"` holds
 * only its own content; the layout file holds the document around it and pulls
 * in shared pieces such as the header and footer with `include`.
 *
 * Everything is joined here, before rendering, into one ordinary tree. That is
 * why layouts work the same on the server and in static, mobile, and native
 * builds. A view that uses none of this is returned exactly as parsed.
 */

const EXTENSIONS = [".noderframe", ".untitled"];
const NAME = /^\w[\w-]*(?:\/[\w-]+)*$/;
const DOCUMENT_TAGS = new Set(["html", "head", "body"]);
const JOINING = new Set(["layout", "include", "fill"]);

function usesLayouts(nodes) {
  return nodes.some((node) => JOINING.has(node.type)
    || usesLayouts(node.children ?? [])
    || (node.alternate && usesLayouts([node.alternate])));
}

function shiftLines(nodes, offset) {
  for (const node of nodes) {
    node.line += offset;
    shiftLines(node.children ?? [], offset);
    if (node.alternate) shiftLines([node.alternate], offset);
  }
}

const fail = (line, message) => { throw new SyntaxError(`Line ${line}: ${message}`); };

/** The files that make up one view, numbered as if they were one long file. */
class Sources {
  constructor(root) {
    this.root = root;
    this.documents = new Map();
    this.lines = [];
    this.references = [];
  }

  label(file) {
    return relative(this.root, file).replaceAll("\\", "/");
  }

  async open(file) {
    const known = this.documents.get(file);
    if (known) return known;

    // Read the time first: an edit in between is then noticed, not missed.
    const { mtimeMs } = await stat(file);
    const source = await readFile(file, "utf8");
    const document = { file, label: this.label(file), offset: this.lines.length, mtimeMs, nodes: [] };
    this.documents.set(file, document);
    this.lines.push(...source.replaceAll("\t", "  ").split(/\r?\n/));
    try {
      document.nodes = parse(source);
    } catch (error) {
      error.message = error.message.replace(/^Line (\d+)/, (_, line) => `Line ${Number(line) + document.offset}`);
      throw error;
    }
    if (document.offset) shiftLines(document.nodes, document.offset);
    return document;
  }

  async find(node) {
    const name = node.name.replace(/\.(?:noderframe|untitled)$/, "");
    if (!NAME.test(name)) {
      fail(node.line, `${node.type} takes the name of a file in the views folder, such as "${node.type === "layout" ? "layouts/main" : "partials/header"}", found: ${node.name}`);
    }
    this.references.push({ name, line: node.line });
    for (const extension of EXTENSIONS) {
      const file = join(this.root, `${name}${extension}`);
      if ((await stat(file).catch(() => null))?.isFile()) return this.open(file);
    }
    const error = new SyntaxError(`Line ${node.line}: ${node.type} not found: ${name}.noderframe`);
    error.code = "missing-layout";
    throw error;
  }

  locate(line) {
    const all = [...this.documents.values()];
    const document = all.findLast((item) => line > item.offset) ?? all[0];
    return { file: document.file, label: document.label, line: line - document.offset, page: document === all[0] };
  }

  /** Turn numbers from the joined tree back into the line of the right file. */
  explain(text) {
    if (this.documents.size < 2) return text;
    return text.replace(/\b(line) (\d+)\b/gi, (_, word, number) => {
      const place = this.locate(Number(number));
      return place.page ? `${word} ${place.line}` : `${word} ${place.line} of ${place.label}`;
    });
  }

  explainError(error) {
    const line = Number(error.message?.match(/^Line (\d+)/)?.[1]);
    if (line && !error.view) {
      const place = this.locate(line);
      error.view = place.label;
      error.line = place.line;
      error.message = this.explain(error.message);
    }
    return error;
  }
}

class Composer {
  constructor(sources) {
    this.sources = sources;
    this.owners = new Map();
    this.scopes = 0;
  }

  async part(node, trail) {
    const document = await this.sources.find(node);
    if (trail.includes(document)) {
      fail(node.line, `${node.type} goes in a circle: ${[...trail, document].map((item) => item.label).join(" > ")}`);
    }
    return document;
  }

  /** Replace every `include` with the content of its file. */
  async expand(nodes, trail, place) {
    const result = [];
    for (const node of nodes) {
      if (node.type === "layout") fail(node.line, "layout must be the first line of a view");
      if (node.type === "fill") fail(node.line, "fill belongs at the left edge of a view that starts with a layout");
      if (node.type === "slot" && place !== "view") {
        fail(node.line, `slot belongs in a layout file, not in ${place === "component" ? "a component" : "an included file"}`);
      }

      if (node.type === "include") {
        const document = await this.part(node, trail);
        if (document.nodes[0]?.type === "layout") fail(node.line, `${document.label} has its own layout, so it is a page and cannot be included`);
        const children = await this.expand(document.nodes, [...trail, document], "included");
        if (Object.keys(node.props).length) result.push({ type: "with", props: node.props, children, line: node.line });
        else result.push(...children);
        continue;
      }

      if (node.type === "component") {
        const label = trail.at(-1).label;
        const owner = this.owners.get(node.name) ?? label;
        if (owner !== label) fail(node.line, `component ${node.name} is already defined in ${owner}; use a different name`);
        this.owners.set(node.name, label);
      }

      const copy = { ...node };
      if (node.children) copy.children = await this.expand(node.children, trail, node.type === "component" ? "component" : place);
      if (node.alternate) [copy.alternate] = await this.expand([node.alternate], trail, place);
      result.push(copy);
    }
    return result;
  }

  /** A view or a layout, wrapped in the layout it names, if it names one. */
  async view(document, trail) {
    const [layout, ...rest] = document.nodes;
    if (layout?.type !== "layout") return this.expand(document.nodes, trail, "view");

    const fills = new Map();
    const content = [];
    const components = [];
    for (const node of rest) {
      if (node.type === "fill") {
        if (fills.has(node.name)) fail(node.line, `fill ${node.name} is used twice`);
        fills.set(node.name, { line: node.line, children: await this.expand(node.children, trail, "view") });
      } else if (node.type === "element" && DOCUMENT_TAGS.has(node.tag)) {
        fail(node.line, `${node.tag} comes from the layout; keep only this page's own content here`);
      } else if (node.type === "component") components.push(node);
      else content.push(node);
    }
    if (content.length) fills.set(null, { line: content[0].line, children: await this.expand(content, trail, "view") });
    const definitions = await this.expand(components, trail, "view");

    const parent = await this.part(layout, trail);
    const surroundings = await this.view(parent, [...trail, parent]);
    // The page's own content must see the page's variables, whatever the
    // layout around it calls its own.
    const scope = `$page${this.scopes}`;
    this.scopes += 1;
    const slots = new Set();
    const children = this.fillSlots(surroundings, fills, scope, slots);
    for (const [name, { line }] of fills) {
      if (slots.has(name)) continue;
      if (name === null) fail(line, `${parent.label} has no slot, so this content has nowhere to go; add a line that says slot`);
      const named = [...slots].filter(Boolean);
      fail(line, `${parent.label} has no slot named ${name}${named.length ? `; it has: ${named.join(", ")}` : ""}`);
    }
    return [...definitions, { type: "with", props: layout.props, save: scope, children, line: layout.line }];
  }

  fillSlots(nodes, fills, scope, slots) {
    return nodes.flatMap((node) => {
      if (node.type === "slot") {
        slots.add(node.name);
        const fill = fills.get(node.name);
        return fill
          ? [{ type: "with", props: {}, restore: scope, children: fill.children, line: fill.line }]
          : this.fillSlots(node.children, fills, scope, slots);
      }
      const copy = { ...node };
      if (node.children) copy.children = this.fillSlots(node.children, fills, scope, slots);
      if (node.alternate) [copy.alternate] = this.fillSlots([node.alternate], fills, scope, slots);
      return [copy];
    });
  }
}

/**
 * Read a view together with its layout and included files.
 *
 *   root   the views folder that layout and include names start from
 *
 * `tree` is ready for any renderer. `files` lists everything it was made from.
 * Line numbers in the tree are positions in `lines`; `explain` and `locate`
 * turn them back into a file and line.
 */
export async function loadTemplate(file, { root = dirname(file) } = {}) {
  const sources = new Sources(root);
  let tree;
  try {
    const page = await sources.open(file);
    tree = usesLayouts(page.nodes) ? await new Composer(sources).view(page, [page]) : page.nodes;
  } catch (error) {
    throw sources.explainError(error);
  }
  return {
    tree,
    files: [...sources.documents.values()].map(({ file: path, mtimeMs }) => ({ file: path, mtimeMs })),
    lines: sources.lines,
    references: sources.references,
    locate: (line) => sources.locate(line),
    explain: (text) => sources.explain(text),
    explainError: (error) => sources.explainError(error)
  };
}

/**
 * Leave out layouts and included files, which are parts of pages and not pages
 * themselves. A file is a part when another view names it or it has a slot.
 */
export async function pagesOnly(files, root) {
  const parts = new Set();
  const nameOf = (file) => relative(root, file).replaceAll("\\", "/").slice(0, -extname(file).length);
  for (const file of files) {
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
      const [, word, name] = line.match(/^\s*(layout|include|slot)(?:\s+"?([^"\s]+)"?.*|\s*)$/) ?? [];
      if (word === "slot") parts.add(nameOf(file));
      else if (name) parts.add(name.replace(/\.(?:noderframe|untitled)$/, ""));
    }
  }
  return files.filter((file) => !parts.has(nameOf(file)));
}
