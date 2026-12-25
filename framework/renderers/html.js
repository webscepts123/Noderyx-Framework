import { interpolate, resolvePath } from "../interpolate.js";
import { componentsOf, conditionHolds } from "../components.js";

// Left out on purpose: elements that embed other documents or change how the
// page resolves URLs (iframe, object, embed, base), and style and svg, whose
// contents do not follow HTML escaping rules.
const TAGS = new Set([
  // Document
  "html", "head", "body", "title", "meta", "link", "script", "noscript",
  // Sections
  "main", "section", "article", "aside", "header", "footer", "nav", "search",
  "address", "hgroup", "div", "h1", "h2", "h3", "h4", "h5", "h6",
  // Text blocks and lists
  "p", "blockquote", "pre", "hr", "figure", "figcaption",
  "ul", "ol", "li", "menu", "dl", "dt", "dd",
  // Inline text
  "a", "span", "strong", "b", "em", "i", "u", "s", "small", "mark", "del",
  "ins", "sub", "sup", "code", "kbd", "samp", "var", "abbr", "cite", "q",
  "dfn", "time", "data", "bdi", "bdo", "ruby", "rt", "rp", "br", "wbr",
  // Tables
  "table", "caption", "colgroup", "col", "thead", "tbody", "tfoot", "tr", "th", "td",
  // Forms
  "form", "fieldset", "legend", "label", "input", "textarea", "select",
  "optgroup", "option", "datalist", "button", "output", "progress", "meter",
  // Interactive
  "details", "summary", "dialog",
  // Media
  "img", "picture", "source", "video", "audio", "track", "canvas", "map", "area"
]);

const VOID_TAGS = new Set([
  "meta", "link", "input", "img", "br", "hr", "wbr", "col", "source", "track", "area"
]);

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function renderElement(node, context, data, depth, output) {
  if (!TAGS.has(node.tag)) {
    throw new SyntaxError(`Line ${node.line}: Unsupported HTML tag: ${node.tag}`);
  }

  const attributes = {};
  for (const [name, value] of Object.entries(node.attributes)) {
    // Kept raw here and escaped once, when the attribute is written below.
    attributes[name] = interpolate(value, data);
  }
  if (node.id) attributes.id = node.id;
  if (node.classes.length) attributes.class = node.classes.join(" ");

  const rendered = Object.entries(attributes)
    .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`)
    .join("");

  const indent = "  ".repeat(depth);
  const open = `<${node.tag}${rendered}>`;
  let content = interpolate(node.text, data, escapeHtml);
  // Only local POST forms receive the session token. External actions must
  // never receive credentials, including submit-button action overrides.
  const action = String(attributes.action ?? "").replace(/[\u0000-\u0020]/g, "");
  const localAction = !/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(action) && !action.includes("\\");
  const hasOverride = (nodes) => nodes.some((child) =>
    child.attributes?.formaction !== undefined || hasOverride(child.children ?? []));
  const hasToken = (nodes) => nodes.some((child) =>
    child.attributes?.name === "_csrf" || hasToken(child.children ?? []));
  if (node.tag === "form" && String(attributes.method).toLowerCase() === "post"
      && localAction && data.csrfToken && !hasOverride(node.children) && !hasToken(node.children)) {
    content += '<input type="hidden" name="_csrf" value="' + escapeHtml(data.csrfToken) + '">';
  }
  const close = VOID_TAGS.has(node.tag) ? "" : `</${node.tag}>`;

  if (!node.children.length) {
    output.push(`${indent}${open}${content}${close}`);
    return;
  }
  if (!close) {
    throw new SyntaxError(`Line ${node.line}: <${node.tag}> cannot contain child elements`);
  }

  // Whitespace is visible inside <pre>, so its contents get no added layout.
  if (node.tag === "pre" || context.preformatted) {
    const inner = [];
    renderAll(node.children, { ...context, preformatted: true }, data, 0, inner);
    output.push(`${indent}${open}${content}${inner.join("")}${close}`);
    return;
  }

  output.push(`${indent}${open}${content}`);
  renderAll(node.children, context, data, depth + 1, output);
  output.push(`${indent}${close}`);
}

function renderBranch(node, context, data, depth, output) {
  if (node.type === "else" || conditionHolds(node.test, resolvePath(data, node.test.path))) {
    renderAll(node.children, context, data, depth, output);
    return;
  }
  if (node.alternate) renderBranch(node.alternate, context, data, depth, output);
}

function renderLoop(node, context, data, depth, output) {
  const items = resolvePath(data, node.source);
  if (!Array.isArray(items)) return;

  for (const [position, item] of items.entries()) {
    const scope = { ...data, [node.item]: item };
    if (node.index) scope[node.index] = position;
    renderAll(node.children, context, scope, depth, output);
  }
}

/** A prop that is exactly one placeholder passes the value itself, so objects and arrays survive. */
function resolveProps(props, data) {
  return Object.fromEntries(Object.entries(props).map(([name, value]) => {
    const whole = value.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
    return [name, whole ? resolvePath(data, whole[1]) : interpolate(value, data)];
  }));
}

/**
 * Content with variables of its own, from a `layout` or `include` line. A
 * layout saves the page's scope so the page's content can go back to it.
 */
function renderWith(node, context, data, depth, output) {
  const scope = node.restore ? data[node.restore] : { ...data, ...resolveProps(node.props, data) };
  if (node.save) scope[node.save] = scope;
  renderAll(node.children, context, scope, depth, output);
}

function renderUse(node, context, data, depth, output) {
  const definition = context.components.get(node.name);
  if (!definition) {
    throw new SyntaxError(`Line ${node.line}: unknown component: ${node.name}`);
  }
  if (context.stack.includes(node.name)) {
    throw new SyntaxError(`Line ${node.line}: component ${node.name} renders itself`);
  }

  // Props are resolved in the caller's scope.
  const scope = {};
  for (const parameter of definition.params) scope[parameter] = undefined;
  Object.assign(scope, resolveProps(node.props, data));
  if (node.text) scope.children = interpolate(node.text, data);

  const nested = { ...context, stack: [...context.stack, node.name] };
  renderAll(definition.children, nested, { ...data, ...scope }, depth, output);
}

function renderAll(nodes, context, data, depth, output) {
  for (const node of nodes) {
    if (node.type === "if") renderBranch(node, context, data, depth, output);
    else if (node.type === "each" || node.type === "list") renderLoop(node, context, data, depth, output);
    else if (node.type === "use") renderUse(node, context, data, depth, output);
    else if (node.type === "with") renderWith(node, context, data, depth, output);
    else if (node.type === "slot") renderAll(node.children, context, data, depth, output);
    else if (node.type === "component") continue;
    else if (node.type !== "element") throw new SyntaxError(`Line ${node.line}: ${node.type} needs the other view files; render this view by name or with compileFile`);
    else renderElement(node, context, data, depth, output);
  }
}

/**
 * Render a parsed Noderyx tree as HTML.
 */
export function renderHtml(nodes, data = {}, { doctype = true } = {}) {
  const { roots, registry } = componentsOf(nodes);
  const output = doctype ? ["<!doctype html>"] : [];
  renderAll(roots, { components: registry, stack: [] }, data, 0, output);
  return output.join("\n");
}

export { TAGS as HTML_TAGS, VOID_TAGS };
