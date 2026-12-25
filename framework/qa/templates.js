import { componentsOf } from "../components.js";
import { HTML_TAGS, VOID_TAGS } from "../renderers/html.js";
import { renderNative } from "../renderers/native.js";
import { HEADER_DEFAULTS } from "../security.js";
import { routeMatches } from "./routes.js";

const BOOLEAN_ATTRIBUTES = new Set([
  "async", "autofocus", "autoplay", "checked", "controls", "defer", "disabled", "hidden",
  "loop", "multiple", "muted", "novalidate", "open", "readonly", "required", "reversed", "selected"
]);
const TAKES_BOOLEANS = new Set([
  "script", "input", "button", "select", "option", "textarea", "fieldset", "form",
  "video", "audio", "details", "dialog", "ol"
]);
const UNLABELLED_INPUTS = new Set(["hidden", "submit", "button", "reset", "image"]);
const NATIVE_ONLY_TEXT_INPUTS = new Set(["checkbox", "radio", "file", "date", "time", "datetime-local", "color", "range", "submit", "button", "reset", "image"]);
const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}/g;

/**
 * Visit every node, including both sides of each condition. `branches` records
 * which side of which `if` a node is on, so exclusive nodes can be told apart.
 */
function walk(nodes, visit, ancestors = [], branches = []) {
  for (const node of nodes) {
    if (node.type === "if") {
      let side = 0;
      for (let branch = node; branch; branch = branch.alternate) {
        visit(branch, ancestors, branches);
        walk(branch.children, visit, [...ancestors, branch], [...branches, [node, side]]);
        side += 1;
      }
      continue;
    }
    visit(node, ancestors, branches);
    if (node.children?.length) walk(node.children, visit, [...ancestors, node], branches);
  }
}

function canCoexist(left, right) {
  return !left.some(([chain, side]) => right.some(([other, otherSide]) => chain === other && side !== otherSide));
}

function hasName(node) {
  if (node.type === "use") return true;
  if (node.type === "element") {
    const { attributes } = node;
    if (node.text.trim() || attributes["aria-label"] || attributes["aria-labelledby"] || attributes.title || attributes.alt) return true;
  }
  return (node.children ?? []).some(hasName) || Boolean(node.alternate && hasName(node.alternate));
}

/** Whether a Content-Security-Policy source list lets a URL load. */
export function cspAllows(url, sources = []) {
  let target;
  try { target = new URL(url.startsWith("//") ? `https:${url}` : url); } catch { return true; }
  return sources.some((source) => {
    if (source === "*" || source === target.protocol) return true;
    const match = source.match(/^(?:([a-z]+:)\/\/)?(\*\.)?([^/:*]+)/i);
    if (!match || source.startsWith("'")) return false;
    if (match[1] && match[1] !== target.protocol) return false;
    return match[2] ? target.hostname.endsWith(`.${match[3]}`) : target.hostname === match[3];
  });
}

function placeholders(node) {
  const values = [node.text ?? "", ...Object.values(node.attributes ?? node.props ?? {})];
  return values.flatMap((value) => [...String(value).matchAll(PLACEHOLDER)].map((match) => match[1].split(".")[0]));
}

function inspectWebNode({ node, ancestors, add, context }) {
  const { attributes, line } = node;
  const policy = context.headers;

  if (attributes.style !== undefined && policy && !policy.styleSrc.includes("'unsafe-inline'")) {
    add("warning", "csp-inline-style", line, `The style attribute on <${node.tag}> is blocked by the Content-Security-Policy, so it has no effect on the web.`, "Move the style to a class in a stylesheet under /public, or set the value from a script file.");
  }
  if (node.tag === "script" && node.text && attributes.src === undefined && !attributes.nonce
      && !/json|template/.test(attributes.type ?? "") && policy && !policy.scriptSrc.includes("'unsafe-inline'")) {
    add("warning", "csp-inline-script", line, "This inline script is blocked by the Content-Security-Policy.", "Move the code to a file under /public and load it with script src=\"/public/...\".");
  }
  for (const name of Object.keys(attributes)) {
    if (/^on[a-z]+$/.test(name) && policy) {
      add("warning", "inline-handler", line, `${name}="..." is blocked by the Content-Security-Policy, so nothing happens in the browser.`, "Attach the event in a script under /public with addEventListener.");
    }
  }

  const external = node.tag === "script" ? [attributes.src, "scriptSrc"]
    : node.tag === "img" ? [attributes.src, "imgSrc"]
      : node.tag === "link" && /stylesheet/.test(attributes.rel ?? "") ? [attributes.href, "styleSrc"] : [];
  if (/^(?:https?:)?\/\//.test(external[0] ?? "") && !external[0].includes("{{")) {
    if (external[0].startsWith("http:")) {
      add("warning", "insecure-asset", line, `<${node.tag}> loads over plain http:// and is blocked on an https:// site.`, "Use the https:// address or host the file under /public.");
    }
    if (policy && !cspAllows(external[0], policy[external[1]])) {
      add("warning", "csp-external", line, `<${node.tag}> loads from ${new URL(external[0], "https://localhost").host}, which the Content-Security-Policy blocks.`, `Add the origin to security.headers.${external[1]} in noderyx.config.js, or host the file under /public.`);
    }
  }

  if (node.tag === "form") {
    const method = (attributes.method ?? "get").toLowerCase();
    let password = false;
    let formaction = false;
    let token = false;
    walk(node.children, (child) => {
      if (child.type !== "element") return;
      if (child.attributes.type === "password") password = true;
      if (child.attributes.formaction !== undefined) formaction = true;
      if (child.attributes.name === "_csrf") token = true;
    });
    if (method === "get" && password && (attributes.method || attributes.action)) {
      add("error", "password-in-url", line, "This form sends a password with GET, so it ends up in the address bar, history, and server logs.", "Add method=\"post\" to the form.");
    }
    if (method === "post" && formaction && !token) {
      add("warning", "form-csrf", line, "A button overrides the form action, so Noderyx does not add the CSRF token and the submit fails with 419.", "Add input type=\"hidden\" name=\"_csrf\" value=\"{{csrfToken}}\" inside the form.");
    }
    const action = attributes.action ?? "";
    if (/^(?:https?:)?\/\//.test(action) && policy) {
      add("warning", "csp-external", line, "This form submits to another site, which the Content-Security-Policy blocks (form-action 'self').", "Submit to a route in this application and call the other site from the server.");
    }
    const path = action.split(/[?#]/)[0];
    if (path.startsWith("/") && !path.startsWith("//") && context.serverRoutes.length) {
      const matching = context.serverRoutes.filter((route) => routeMatches(route.path, path));
      // Without a method the form is usually submitted by a script.
      const handled = attributes.method ? matching.some((route) => route.method === method.toUpperCase()) : matching.length;
      if (!handled) {
        const other = [...new Set(matching.map((route) => route.method))].join(", ");
        add(context.routesComplete ? "warning" : "info", "form-route", line,
          other ? `${path} accepts ${other}, but this form sends ${method.toUpperCase()}.` : `No ${method.toUpperCase()} route handles this form: ${path}.`,
          `Register app.${method}("${path.replace(/\{\{[^}]*\}\}/g, ":id")}", ...) or correct the form action.`);
      }
    }
  }
  if (node.tag === "meta" && attributes.name === "viewport" && /user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\.0)?(?:\D|$)/.test(attributes.content ?? "")) {
    add("warning", "viewport-zoom", line, "The viewport stops people from zooming in to read.", "Remove user-scalable and maximum-scale from the viewport.");
  }
  if (node.tag === "input" || node.tag === "select" || node.tag === "textarea") {
    const labelled = attributes.hidden !== undefined || attributes["aria-label"] || attributes["aria-labelledby"] || attributes.title
      || ancestors.some((item) => item.tag === "label") || context.labelFor.has(node.id ?? attributes.id);
    if (!labelled && !UNLABELLED_INPUTS.has(attributes.type)) {
      add("warning", "input-label", line, `<${node.tag}${attributes.name ? ` name="${attributes.name}"` : ""}> has no label for screen readers.`, "Put it inside a label, connect one with label for=\"...\", or add aria-label.");
    }
  }
}

function inspectPage({ elements, tree, add, file }) {
  const all = (tag) => elements.filter(({ node }) => node.tag === tag);
  const metas = all("meta").map(({ node }) => node.attributes);
  const html = all("html")[0]?.node;
  const top = html?.line ?? 1; // in a layout, when the page has one
  if (!metas.some((meta) => meta.name === "viewport")) {
    add("warning", "viewport", top, "Page has no responsive viewport metadata.", "Add meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" inside head.");
  }
  if (!all("title").length) add("warning", "page-title", top, "Page has no title.", "Add a meaningful title inside head.");

  if (html && !html.attributes.lang) add("info", "html-lang", html.line, "The page does not declare its language.", "Use html lang=\"en\" (or the language of the page).");
  const hidden = metas.some((meta) => meta.name === "robots" && /noindex/.test(meta.content ?? ""));
  if (!hidden && !/(^|\/)errors\//.test(file) && !metas.some((meta) => meta.name === "description")) {
    add("info", "meta-description", 1, "Page has no description for search results and shared links.", "Add meta name=\"description\" content=\"...\" inside head.");
  }
  let usesComponent = false;
  walk(tree, (node) => { if (node.type === "use") usesComponent = true; });
  if (!all("h1").length && !usesComponent) add("info", "page-heading", 1, "Page has no h1 heading.", "Give the page one h1 that says what it is.");
}

function inspectNative(tree, elements, add, separate) {
  const rendered = renderNative(tree, { route: "qa", scroll: true });
  for (const note of rendered.notes) {
    const [, line, message] = note.match(/^Line (\d+): (.*)$/s) ?? [null, 1, note];
    const skipped = /was skipped/.test(message);
    add(skipped && separate ? "error" : "warning", "native-unsupported", Number(line), message, "Use an element supported by the native renderer.");
  }
  for (const { node } of elements) {
    const { attributes, line } = node;
    if (node.tag === "img" && /^\//.test(attributes.src ?? "")) {
      add("warning", "native-image-url", line, `${attributes.src} has no server to load from in a native app, so the image is blank.`, "Use an absolute https:// image address, or pass one from your API as {{imageUrl}}.");
    }
    if (node.tag === "input" && NATIVE_ONLY_TEXT_INPUTS.has(attributes.type)) {
      add("warning", "native-input-type", line, `input type="${attributes.type}" is drawn as a plain text box in a native app.`, "Use a button with an action, or ask for text in a format you validate.");
    }
    if ((node.tag === "input" || node.tag === "textarea") && !attributes.name && attributes.type !== "hidden") {
      add("warning", "native-input-name", line, "This input has no name, so the native app never receives what is typed.", "Add name=\"...\".");
    }
  }
}

/**
 * Inspect one page, together with its layout and included files. Findings name
 * the file they are in, which may be a layout shared with other pages.
 *
 *   template from loadTemplate, or { error } when it could not be read
 *   mode     "web", "native", or "both" when one folder serves both
 *   context  routes, public files, and policy shared by the whole project
 */
export function inspectTemplate(template, file, mode, context) {
  const issues = [];
  const links = [];
  const web = mode !== "native";
  const add = (severity, code, line, message, fix, target = web ? "web" : "native", edit = undefined) => {
    const place = template.locate(line);
    issues.push({
      severity, code, target, file: place.page ? file : context.viewFile(place.label), line: place.line,
      message: template.explain(message), fix, ...(edit ? { edit } : {})
    });
  };
  const unreadable = (error) => {
    const problem = error.code === "missing-layout"
      ? { code: "missing-layout", fix: "Create the file in the views folder or correct the name." }
      : { code: "template-syntax", fix: "Correct the template syntax or indentation." };
    issues.push({
      severity: "error", ...problem, target: web ? "web" : "native",
      file: error.view ? context.viewFile(error.view) : file,
      line: error.line ?? Number(error.message.match(/Line (\d+)/)?.[1] ?? 1),
      message: error.message
    });
    return { issues, links };
  };
  if (template.error) return unreadable(template.error);

  const { tree, lines } = template;
  try {
    for (const { name, line } of template.references) {
      const found = context.viewName(name);
      if (found.status === "case") add("error", "filename-case", line, `"${name}" is saved as ${found.actual}. It works on Windows and macOS and fails on a Linux server.`, `Use the exact name: ${found.actual}`, undefined, { from: name, to: found.actual });
    }
    const nodes = [];
    walk(tree, (node, ancestors, branches) => nodes.push({ node, ancestors, branches }));
    const elements = nodes.filter(({ node }) => node.type === "element");
    const { registry } = componentsOf(tree);

    for (const { node, ancestors } of nodes) {
      if (node.type !== "use") continue;
      if (!registry.has(node.name)) {
        add("error", "unknown-component", node.line, `Component ${node.name} is not defined in this view, so the page fails to render.`, `Define it in this file with: component ${node.name}(...)`);
      } else if (ancestors.some((item) => item.type === "component" && item.name === node.name)) {
        add("error", "component-recursion", node.line, `Component ${node.name} renders itself.`, "Remove the self-reference, or use a for loop.");
      }
    }
    if (issues.length) return { issues, links };

    if (web) {
      for (const { node } of elements) {
        if (!HTML_TAGS.has(node.tag)) add("error", "html-unsupported", node.line, `<${node.tag}> is not a supported HTML element, so this view fails when that part renders.`, "Use a supported element, such as div or span.");
        else if (VOID_TAGS.has(node.tag) && node.children.length) add("error", "void-children", node.line, `<${node.tag}> cannot contain other elements, so this view fails to render.`, `Move the indented lines out from under ${node.tag}.`);
      }
      inspectPage({ elements, tree, add, file });
      const labelFor = new Set(elements.filter(({ node }) => node.tag === "label").map(({ node }) => node.attributes.for).filter(Boolean));
      for (const { node, ancestors } of elements) inspectWebNode({ node, ancestors, add, context: { ...context, labelFor } });
    }
    if (mode !== "web") inspectNative(tree, elements, (severity, code, line, message, fix) => add(severity, code, line, message, fix, "native"), mode === "native");

    // Checks that mean the same thing on every platform.
    const ids = [];
    for (const { node, ancestors, branches } of elements) {
      const { attributes, line } = node;
      if (node.tag === "img" && attributes.alt === undefined) add("warning", "image-alt", line, "Image has no alt text.", "Add alt=\"...\"; use alt=\"\" for decorative images.");
      if ((node.tag === "a" || node.tag === "button") && !hasName(node)) add("warning", "control-name", line, `<${node.tag}> has no accessible name.`, "Add visible text or aria-label.");

      if (TAKES_BOOLEANS.has(node.tag)) {
        const loose = lines[line - 1].trim().replace(/"[^"]*"/g, "\"\"").split(/\s+/).slice(1);
        for (const word of loose.filter((item) => BOOLEAN_ATTRIBUTES.has(item))) {
          add("warning", "boolean-attribute", line, `"${word}" on <${node.tag}> is read as text here, so the attribute has no effect.`, `Write ${word}="".`, undefined, { from: word, to: `${word}=""`, bare: true });
        }
      }

      const id = node.id ?? attributes.id;
      if (id && !id.includes("{{") && !ancestors.some((item) => item.type === "component")) {
        const loop = ancestors.findLastIndex((item) => item.type === "each" || item.type === "list");
        // Behind a condition the element may well appear for one item only.
        const repeated = loop !== -1 && !ancestors.slice(loop).some((item) => item.test);
        const earlier = ids.find((item) => item.id === id && canCoexist(item.branches, branches));
        if (repeated) add("warning", "duplicate-id", line, `id="${id}" repeats for every item in the loop.`, `Make it unique, for example id="${id}-{{item.id}}", or use a class.`);
        else if (earlier) add("warning", "duplicate-id", line, `id="${id}" is already used on line ${earlier.line}.`, "Give each element its own id.");
        ids.push({ id, line, branches });
      }

      for (const [name, value] of Object.entries(attributes)) {
        if (!(web ? ["href", "src", "poster"] : ["href"]).includes(name)) continue;
        const [path] = value.split(/[?#]/);
        if (!path.startsWith("/") || path.startsWith("//")) continue;
        if (path.startsWith("/public/")) {
          if (path.includes("{{") || !web) continue;
          const asset = context.asset(path.slice(8));
          if (asset.status === "missing" && !path.startsWith("/public/icons/")) add("warning", "missing-asset", line, `${path} does not exist, so the browser gets a 404.`, "Add the file under public/ or correct the path.");
          if (asset.status === "case") add("error", "filename-case", line, `${path} is saved as /public/${asset.actual}. It works on Windows and macOS and fails on a Linux server.`, `Use the exact name: /public/${asset.actual}`, undefined, { from: path, to: `/public/${asset.actual}` });
          continue;
        }
        const target = path.replace(/^\/|\/$/g, "");
        const place = template.locate(line);
        links.push({ file: place.page ? file : context.viewFile(place.label), line: place.line, path, tag: node.tag });
        const known = (web && context.serverRoutes.some((route) => route.method === "GET" && routeMatches(route.path, path)))
          || context.views.has(target) || (web && context.frameworkPaths.has(path));
        if (!known) {
          add(!web || context.routesComplete ? "warning" : "info", "view-link", line,
            web ? `Internal link ${path} has no matching route or view.` : `Internal link ${path} has no matching screen.`,
            web ? `Register app.get("${path.replace(/\{\{[^}]*\}\}/g, ":slug")}", ...) or correct the link.` : "Create the screen or correct the link.");
        }
      }
    }

    // Placeholders whose value no render call supplies.
    const known = new Set(["csrfToken", "children", "logo", "siteName", ...context.shared]);
    for (const { node } of nodes) {
      if (node.type === "each" || node.type === "list") known.add(node.item).add(node.index);
      if (node.type === "component") node.params.forEach((name) => known.add(name));
      if (node.type === "use" || node.type === "with") Object.keys(node.props).forEach((name) => known.add(name));
      if (node.test) known.add(node.test.path.split(".")[0]); // guarded on purpose
    }
    const supplied = web && !context.shared.includes(null) ? context.renderKeys?.(file) : null;
    const layoutLine = nodes.find(({ node }) => node.type === "with" && node.save)?.node.line ?? 1;
    if (supplied) {
      const reported = new Set();
      for (const { node } of nodes) {
        const used = placeholders(node);
        if (node.type === "each" || node.type === "list") used.push(node.source.split(".")[0]);
        for (const name of used) {
          if (known.has(name) || supplied.has(name) || reported.has(name)) continue;
          reported.add(name);
          const place = template.locate(node.line);
          if (!place.page) {
            add("warning", "undefined-data", layoutLine, `${place.label} uses {{${name}}}, but this page never gives it a value, so it shows nothing.`, `Add ${name}="..." to the layout or include line, pass it to render(), or give it to every page with app.share("${name}", ...).`);
            continue;
          }
          add("warning", "undefined-data", node.line, `{{${name}}} is never passed to this view, so it shows nothing.`, `Pass ${name} in the data given to render(), or remove it from the view.`);
        }
      }
    }
  } catch (error) {
    return unreadable(template.explainError(error));
  }

  lines.forEach((text, index) => {
    if (text.trimStart().startsWith("//")) return;
    if (/\{\{(?!\s*[\w.]+\s*\}\})/.test(text)) {
      add("warning", "placeholder-syntax", index + 1, "A {{placeholder}} here is not a plain name, so it is printed as written.", "Placeholders only take a dotted name such as {{user.name}}. Compute the value in the controller.");
    }
  });
  return { issues, links };
}

/** The policy the server will send, or null when it is switched off. */
export function webPolicy(config = {}) {
  if (config.security?.headers === false) return null;
  const headers = { ...HEADER_DEFAULTS, ...(config.security?.headers ?? {}) };
  return headers.contentSecurityPolicy ? headers : null;
}
