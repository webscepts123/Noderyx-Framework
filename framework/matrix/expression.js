import { roundTo } from "./values.js";

/**
 * The small expression language used by calculated fields, rules, and flows:
 *
 *   quantity * product.price
 *   status == "open" and total > 0
 *
 * Expressions are parsed into a tree and walked. Nothing is ever passed to
 * eval() or new Function(), so a .matrix file cannot run arbitrary code.
 *
 * Empty values behave predictably: arithmetic with an empty value is empty,
 * and ordering against an empty value is false, so a rule fails closed.
 */

const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|"([^"]*)"|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)|(==|!=|<=|>=|[-+*/%()<>,]))/y;

const PRECEDENCE = {
  or: 1, and: 2,
  "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4,
  "+": 5, "-": 5, "*": 6, "/": 6, "%": 6
};
const UNARY = 7;
const MAX_DEPTH = 100;

const numeric = (work) => (...values) => (values.some((value) => value == null) ? null : work(...values.map(Number)));

/** name → [implementation, fewest arguments, most arguments] */
const FUNCTIONS = new Map(Object.entries({
  round: [numeric((value, places = 0) => roundTo(value, places)), 1, 2],
  floor: [numeric(Math.floor), 1, 1],
  ceil: [numeric(Math.ceil), 1, 1],
  abs: [numeric(Math.abs), 1, 1],
  min: [numeric(Math.min), 2, 20],
  max: [numeric(Math.max), 2, 20],
  len: [(value) => String(value ?? "").length, 1, 1],
  lower: [(value) => (value == null ? null : String(value).toLowerCase()), 1, 1],
  upper: [(value) => (value == null ? null : String(value).toUpperCase()), 1, 1],
  coalesce: [(...values) => values.find((value) => value != null) ?? null, 2, 20],
  today: [() => new Date().toISOString().slice(0, 10), 0, 0],
  now: [() => new Date().toISOString(), 0, 0]
}));

function tokenize(source) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.trimEnd().length) {
    const start = TOKEN.lastIndex;
    const match = TOKEN.exec(source);
    if (!match) throw new SyntaxError(`could not read "${source.slice(start).trim()}"`);
    const [, number, string, word, symbol] = match;
    if (number !== undefined) tokens.push({ kind: "number", value: Number(number) });
    else if (string !== undefined) tokens.push({ kind: "string", value: string });
    else if (word !== undefined) tokens.push({ kind: Object.hasOwn(PRECEDENCE, word) || word === "not" ? "operator" : "word", value: word });
    else tokens.push({ kind: "operator", value: symbol });
  }
  return tokens;
}

/**
 * Parse an expression. With `message: true` one quoted string may follow it,
 * which is how rules carry the text shown when they fail.
 */
export function parseExpression(source, { message = false } = {}) {
  const tokens = tokenize(source);
  let position = 0;
  const peek = () => tokens[position];
  const isOperator = (value) => peek()?.kind === "operator" && peek().value === value;
  const expect = (value) => {
    if (!isOperator(value)) throw new SyntaxError(`expected "${value}" in "${source.trim()}"`);
    position += 1;
  };

  function primary(depth) {
    const token = tokens[position];
    if (!token) throw new SyntaxError(`"${source.trim()}" ends too early`);
    position += 1;
    if (token.kind === "number" || token.kind === "string") return { type: "literal", value: token.value };
    if (token.kind === "word") {
      if (isOperator("(")) return call(token.value, depth);
      if (token.value === "true" || token.value === "false") return { type: "literal", value: token.value === "true" };
      if (token.value === "null") return { type: "literal", value: null };
      return { type: "path", path: token.value.split(".") };
    }
    if (token.value === "(") {
      const inner = binary(0, depth + 1);
      expect(")");
      return inner;
    }
    // `not` binds looser than comparison, so `not a == b` negates the result.
    if (token.value === "not") return { type: "not", value: binary(PRECEDENCE["=="], depth + 1) };
    if (token.value === "-") return { type: "negate", value: binary(UNARY, depth + 1) };
    throw new SyntaxError(`unexpected "${token.value}" in "${source.trim()}"`);
  }

  function call(name, depth) {
    const definition = FUNCTIONS.get(name);
    if (!definition) throw new SyntaxError(`unknown function ${name}(). Available: ${[...FUNCTIONS.keys()].join(", ")}`);
    expect("(");
    const values = [];
    while (!isOperator(")")) {
      if (values.length) expect(",");
      values.push(binary(0, depth + 1));
    }
    expect(")");
    const [, fewest, most] = definition;
    if (values.length < fewest || values.length > most) {
      throw new SyntaxError(`${name}() takes ${fewest === most ? fewest : `${fewest} to ${most}`} value${most === 1 ? "" : "s"}`);
    }
    return { type: "call", name, values };
  }

  function binary(minimum, depth) {
    if (depth > MAX_DEPTH) throw new SyntaxError("expression is nested too deeply");
    let left = primary(depth);
    while (peek()?.kind === "operator" && PRECEDENCE[peek().value] >= Math.max(minimum, 1)) {
      const operator = tokens[position].value;
      position += 1;
      left = { type: "binary", operator, left, right: binary(PRECEDENCE[operator] + 1, depth + 1) };
    }
    return left;
  }

  const tree = binary(0, 0);
  const text = message && peek()?.kind === "string" ? tokens[position++].value : null;
  if (peek()) throw new SyntaxError(`unexpected "${peek().value}" in "${source.trim()}"`);
  return { tree, message: text };
}

/** Every path an expression reads, each as an array of segments. */
export function pathsIn(node, found = []) {
  if (node.type === "path") found.push(node.path);
  for (const child of [node.left, node.right, node.type === "literal" ? null : node.value, ...(node.values ?? [])]) {
    if (child && typeof child === "object") pathsIn(child, found);
  }
  return found;
}

function compare(operator, left, right) {
  if (operator === "==") return (left ?? null) === (right ?? null);
  if (operator === "!=") return (left ?? null) !== (right ?? null);
  if (left == null || right == null) return false;
  if (operator === "<") return left < right;
  if (operator === "<=") return left <= right;
  if (operator === ">") return left > right;
  return left >= right;
}

function calculate(operator, left, right) {
  if (left == null || right == null) return null;
  if (operator === "+") {
    return typeof left === "string" || typeof right === "string" ? `${left}${right}` : left + right;
  }
  if (operator === "-") return left - right;
  if (operator === "*") return left * right;
  if (Number(right) === 0) return null; // dividing by zero has no answer
  return operator === "/" ? left / right : left % right;
}

/** Evaluate a parsed tree. `lookup(path)` supplies the values. */
export function evaluate(node, lookup) {
  switch (node.type) {
    case "literal": return node.value;
    case "path": return lookup(node.path) ?? null;
    case "not": return !evaluate(node.value, lookup);
    case "negate": {
      const value = evaluate(node.value, lookup);
      return value == null ? null : -value;
    }
    case "call": return FUNCTIONS.get(node.name)[0](...node.values.map((value) => evaluate(value, lookup)));
    default: {
      const left = evaluate(node.left, lookup);
      if (node.operator === "and") return Boolean(left) && Boolean(evaluate(node.right, lookup));
      if (node.operator === "or") return Boolean(left) || Boolean(evaluate(node.right, lookup));
      const right = evaluate(node.right, lookup);
      return PRECEDENCE[node.operator] >= PRECEDENCE["+"]
        ? calculate(node.operator, left, right)
        : compare(node.operator, left, right);
    }
  }
}
