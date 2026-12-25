/**
 * A small JavaScript reader for QA. It never runs application code: it finds
 * routes, controllers, rendered views, and imports by their text alone. When
 * something is computed at runtime it says "unknown" instead of guessing.
 */

const REGEX_BEFORE = /(?:^|[(,=:[!&|?{};+\-*%~^<>\n]|\b(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield))\s*$/;

/**
 * Return two copies of the source with identical offsets: `code` has comments
 * blanked, and `masked` also has the contents of strings, templates, and
 * regular expressions blanked. Searching `masked` cannot match example code
 * inside a string; the real text is then read from `code`.
 */
export function scan(source) {
  const code = source.split("");
  const masked = source.split("");
  const blank = (list, from, to) => {
    for (let index = from; index < to; index += 1) if (list[index] !== "\n") list[index] = " ";
  };
  const braces = [];
  let index = 0;

  const template = () => {
    // Called just after a backtick or the } that closes an interpolation.
    const start = index;
    while (index < source.length) {
      if (source[index] === "\\") { index += 2; continue; }
      if (source[index] === "`") { blank(masked, start, index); index += 1; return; }
      if (source[index] === "$" && source[index + 1] === "{") {
        blank(masked, start, index);
        braces.push("template");
        index += 2;
        return;
      }
      index += 1;
    }
    blank(masked, start, source.length);
  };

  while (index < source.length) {
    const character = source[index];
    const next = source[index + 1];
    if ((character === "/" && next === "/") || (index === 0 && character === "#" && next === "!")) {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? source.length : end;
      blank(code, index, stop);
      blank(masked, index, stop);
      index = stop;
    } else if (character === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(code, index, stop);
      blank(masked, index, stop);
      index = stop;
    } else if (character === '"' || character === "'") {
      const start = index + 1;
      index = start;
      while (index < source.length && source[index] !== character && source[index] !== "\n") index += source[index] === "\\" ? 2 : 1;
      blank(masked, start, Math.min(index, source.length));
      index += 1;
    } else if (character === "`") {
      index += 1;
      template();
    } else if (character === "{") {
      braces.push("block");
      index += 1;
    } else if (character === "}") {
      index += 1;
      if (braces.pop() === "template") template();
    } else if (character === "/" && REGEX_BEFORE.test(masked.slice(Math.max(0, index - 40), index).join(""))) {
      const start = index + 1;
      let inClass = false;
      let end = start;
      while (end < source.length && source[end] !== "\n" && (inClass || source[end] !== "/")) {
        if (source[end] === "\\") end += 1;
        else if (source[end] === "[") inClass = true;
        else if (source[end] === "]") inClass = false;
        end += 1;
      }
      if (source[end] === "/") {
        blank(masked, start, end);
        index = end + 1;
      } else index += 1;
    } else index += 1;
  }
  return { code: code.join(""), masked: masked.join("") };
}

/** Offsets of each comma-separated part inside the bracket opening at `open`. */
export function parts(masked, open) {
  const found = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < masked.length; index += 1) {
    const character = masked[index];
    if ("([{".includes(character)) depth += 1;
    else if (")]}".includes(character)) {
      depth -= 1;
      if (depth === 0) {
        if (masked.slice(start, index).trim()) found.push([start, index]);
        return { found, end: index };
      }
    } else if (character === "," && depth === 1) {
      found.push([start, index]);
      start = index + 1;
    }
  }
  return { found, end: masked.length };
}

/** Marks a piece of a string that is only known while the app runs. */
export const UNKNOWN = "\u0001";

/** The value of a string expression, or null when it is not a plain string. */
export function stringValue(expression, constants = new Map(), depth = 0) {
  const text = expression.trim();
  const plain = text.match(/^(["'])((?:\\.|(?!\1).)*)\1$/s);
  if (plain) return plain[2].replace(/\\(.)/g, "$1");
  if (/^`[^`]*`$/s.test(text)) {
    return text.slice(1, -1).replace(/\$\{([^}]*)\}/g, (_, inner) =>
      (depth < 5 ? stringValue(inner, constants, depth + 1) : null) ?? UNKNOWN);
  }
  if (/^[A-Za-z_$][\w$]*$/.test(text)) return constants.get(text) ?? null;
  return null;
}

/** String constants by name. A name with two different values is unknown. */
export function collectConstants(files) {
  const raw = new Map();
  for (const { code, masked } of files) {
    for (const match of masked.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?=["'`])/g)) {
      const from = match.index + match[0].length;
      const end = masked.indexOf(masked[from], from + 1);
      const expression = code.slice(from, end + 1);
      raw.set(match[1], raw.has(match[1]) && raw.get(match[1]) !== expression ? null : expression);
    }
  }
  const constants = new Map();
  // Constants may build on each other, so settle them in a few passes.
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [name, expression] of raw) {
      const value = expression === null ? null : stringValue(expression, constants);
      if (value !== null) constants.set(name, value);
    }
  }
  return constants;
}

/** Offset of the innermost block around a position, or -1 at the top level. */
function blockAt(masked, offset) {
  let depth = 0;
  for (let index = offset - 1; index >= 0; index -= 1) {
    if (masked[index] === "}") depth += 1;
    else if (masked[index] === "{" && (depth -= 1) < 0) return index;
  }
  return -1;
}

export function findRoutes({ code, masked }, constants) {
  const routes = [];
  let unresolved = 0;
  for (const match of masked.matchAll(/([\w$]+)?(\)?)\s*\.(get|post|put|patch|delete)\s*\(/g)) {
    const { found } = parts(masked, match.index + match[0].length - 1);
    if (found.length < 2) continue;
    const onApp = /^(?:\w*app|\w*router)$/i.test(match[1] ?? "");
    const path = stringValue(code.slice(...found[0]), constants);
    if (path === null) {
      if (onApp) unresolved += 1;
      continue;
    }
    if (!path.startsWith("/") && !(onApp && path.startsWith(UNKNOWN))) continue;
    routes.push({ method: match[3].toUpperCase(), path, onApp, block: blockAt(masked, match.index), offset: match.index + match[0].search(/\S/) });
  }
  return { routes, unresolved };
}

/** Blank everything nested deeper than the class body itself. */
function surface(masked, from, to) {
  let depth = 0;
  let text = "";
  for (let index = from; index < to; index += 1) {
    const character = masked[index];
    if ("}])".includes(character)) depth -= 1;
    text += depth === 0 || character === "\n" ? character : " ";
    if ("{[(".includes(character)) depth += 1;
  }
  return text;
}

export function findClasses({ masked }) {
  const classes = [];
  for (const match of masked.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)(?:\s+extends\s+([^{]+?))?\s*\{/g)) {
    const open = match.index + match[0].length - 1;
    const { end } = parts(masked, open);
    const members = new Set([...surface(masked, open + 1, end).matchAll(/([A-Za-z_$][\w$]*)\s*[(=]/g)].map((item) => item[1]));
    classes.push({ name: match[1], parent: match[2]?.trim() ?? null, members, start: match.index, end });
  }
  return classes;
}

/** `HomeController.handle("index")` references. */
export function findActions({ code, masked }) {
  return [...masked.matchAll(/\b([A-Z][\w$]*)\.handle\s*\(/g)].flatMap((match) => {
    const { found } = parts(masked, match.index + match[0].length - 1);
    const action = found.length ? stringValue(code.slice(...found[0])) : null;
    return action ? [{ controller: match[1], action, offset: match.index }] : [];
  });
}

/** Top-level keys of an object literal, or null when it is spread or computed. */
function objectKeys(code, masked, from, to) {
  const open = from + masked.slice(from, to).search(/\S/);
  if (masked[open] !== "{") return null;
  const keys = [];
  for (const [start, end] of parts(masked, open).found) {
    const key = code.slice(start, end).trim().match(/^(?:async\s+)?(?:(["'])([^"']+)\1\s*:|([A-Za-z_$][\w$]*)\s*(?:[:(]|$))/);
    if (!key) return null;
    keys.push(key[2] ?? key[3]);
  }
  return keys;
}

/** `render("home", { ... })` calls whose view name is written out. */
export function findRenders({ code, masked }, constants, classes) {
  return [...masked.matchAll(/(\bsuper\s*\.\s*)?\brender\s*\(/g)].flatMap((match) => {
    const { found } = parts(masked, match.index + match[0].length - 1);
    const view = found.length ? stringValue(code.slice(...found[0]), constants) : null;
    if (!view || view.includes(UNKNOWN)) return [];
    // A controller with its own render() may add data on the way through.
    const owner = classes.find((item) => match.index > item.start && match.index < item.end);
    const wrapped = !match[1] && (owner?.members.has("render") || (owner?.parent && owner.parent !== "Controller"));
    const keys = wrapped ? null : found[1] ? objectKeys(code, masked, ...found[1]) : [];
    return [{ view, keys, offset: match.index }];
  });
}

/** Views chosen with `app.errorPage(404, "pages/not-found")`. */
export function findErrorPages({ code, masked }, constants) {
  return [...masked.matchAll(/\.\s*errorPage\s*\(/g)].flatMap((match) => {
    const { found } = parts(masked, match.index + match[0].length - 1);
    if (!found.length) return [];
    const open = found[0][0] + masked.slice(...found[0]).search(/\S/);
    const values = masked[open] === "{"
      ? parts(masked, open).found.map(([start, end]) => [start + masked.slice(start, end).indexOf(":") + 1, end])
      : found.slice(1, 2);
    return values.flatMap((range) => {
      const view = stringValue(code.slice(...range), constants);
      return view && !view.includes(UNKNOWN) ? [{ view, keys: null, call: "errorPage", offset: match.index }] : [];
    });
  });
}

/** Names given to every view with `app.share`; null stands for names QA cannot read. */
export function findShares({ code, masked }) {
  return [...masked.matchAll(/\.\s*share\s*\(/g)].flatMap((match) => {
    const { found } = parts(masked, match.index + match[0].length - 1);
    if (!found.length) return [];
    const name = stringValue(code.slice(...found[0]));
    return name ? [name] : objectKeys(code, masked, ...found[0]) ?? [null];
  });
}

export function findImports({ code, masked }) {
  const imports = [];
  for (const match of masked.matchAll(/\bfrom\s*(["'])|\bimport\s*\(?\s*(["'])/g)) {
    const quote = match[1] ?? match[2];
    const start = match.index + match[0].length;
    const specifier = code.slice(start, code.indexOf(quote, start));
    const statement = masked.slice(0, match.index).match(/\b(import|export)\s*(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*$/);
    const names = statement && match[1]
      ? statement[2].split(",").map((name) => name.trim().split(/\s+as\s+/)[0]).filter(Boolean)
      : [];
    imports.push({ specifier, names, offset: match.index });
  }
  return imports;
}

/** Names a module exports, or null when that cannot be read from its text. */
export function findExports({ masked }) {
  if (/\bexport\s*\*/.test(masked) || /\bexport\s+(?:const|let|var)\s*[{[]/.test(masked)) return null;
  const names = new Set();
  for (const match of masked.matchAll(/\bexport\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of masked.matchAll(/\bexport\s+(?:const|let|var)\b[^;]*/g)) {
    for (const extra of match[0].matchAll(/,\s*([A-Za-z_$][\w$]*)\s*=/g)) names.add(extra[1]);
  }
  for (const match of masked.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const item of match[1].split(",")) names.add(item.trim().split(/\s+as\s+/).at(-1));
  }
  if (/\bexport\s+default\b/.test(masked)) names.add("default");
  return names;
}
