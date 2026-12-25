import { parseExpression, pathsIn } from "./expression.js";
import { readValue, TYPES } from "./values.js";

/**
 * Turns `.matrix` source into a checked model. Everything that can be known
 * before a request arrives is checked here, with a line number, so a mistake
 * stops the app from starting instead of failing for a user.
 */

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const SYSTEM_FIELDS = new Set(["id", "owner_id", "created_at", "updated_at"]);
const RESERVED = new Set([
  ...SYSTEM_FIELDS, "owner", "user", "rule", "access", "flow", "locked", "and", "or", "not", "true", "false", "null",
  "constructor", "prototype", "toString", "valueOf", "hasOwnProperty",
  // Used by the list endpoint's query string.
  "page", "limit", "sort", "search", "include", "raw", "_csrf"
]);
export const ACTIONS = ["read", "create", "update", "delete"];
const FLAGS = new Set(["required", "unique", "hidden", "readonly", "search"]);
const SCOPES = new Map([["all", "all"], ["yes", "all"], ["own", "own"], ["-", "none"], ["no", "none"], ["none", "none"]]);

export class MatrixSyntaxError extends SyntaxError {
  constructor(message, line, file) {
    super(`${file ? `${file}:` : "Line "}${line}${file ? " " : ": "}${message}`);
    this.name = "MatrixSyntaxError";
    this.line = line;
  }
}

export function tableName(name) {
  const snake = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  if (/[^aeiou]y$/.test(snake)) return `${snake.slice(0, -1)}ies`;
  return /(s|x|z|ch|sh)$/.test(snake) ? `${snake}es` : `${snake}s`;
}

/** Remove a `// comment`, leaving quoted text and https:// alone. */
function withoutComment(line) {
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === '"') quoted = !quoted;
    else if (!quoted && line.startsWith("//", index) && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

/** Indentation → tree of { text, line, children }. */
function outline(source, fail) {
  const root = { children: [] };
  const open = [root];
  for (const [index, raw] of source.replace(/^\uFEFF/, "").replaceAll("\t", "  ").split(/\r?\n/).entries()) {
    const text = withoutComment(raw).trimEnd();
    if (!text.trim()) continue;
    const spaces = text.length - text.trimStart().length;
    if (spaces % 2) fail("indentation must use two spaces", index + 1);
    const depth = spaces / 2;
    if (depth >= open.length) fail("indentation jumped more than one level", index + 1);
    open.length = depth + 1;
    const node = { text: text.trim(), line: index + 1, children: [] };
    open[depth].children.push(node);
    open.push(node);
  }
  return root.children;
}

const list = (text) => text.split(/[\s,|]+/).filter(Boolean);

export function parseMatrix(source, { file } = {}) {
  const fail = (message, line) => { throw new MatrixSyntaxError(message, line, file); };
  const leaf = (node) => { if (node.children.length) fail(`"${node.text}" cannot contain indented lines`, node.children[0].line); };
  const expression = (text, line, options) => {
    try { return parseExpression(text, options); } catch (error) { return fail(error.message, line); }
  };

  const model = { name: null, roles: [], entities: new Map(), warnings: [] };
  const pending = [];

  for (const node of outline(source, fail)) {
    const [, keyword, rest] = node.text.match(/^(\S+)\s*(.*)$/);
    if (keyword === "matrix") {
      leaf(node);
      if (model.name) fail("only one matrix name is allowed", node.line);
      if (!NAME.test(rest)) fail('expected a name, for example: matrix Shop', node.line);
      model.name = rest;
    } else if (keyword === "roles") {
      leaf(node);
      for (const role of list(rest)) {
        if (!NAME.test(role) || ["guest", "owner"].includes(role) || RESERVED.has(role)) fail(`"${role}" cannot be used as a role name`, node.line);
        if (model.roles.includes(role)) fail(`role ${role} is listed twice`, node.line);
        model.roles.push(role);
      }
    } else if (keyword === "entity") {
      const match = rest.match(/^([A-Z][A-Za-z0-9_]*)(?:\s+as\s+([a-z][a-z0-9_]*))?$/);
      if (!match || !NAME.test(match[1])) fail("expected a capitalised name, for example: entity Product", node.line);
      if (model.entities.has(match[1])) fail(`entity ${match[1]} is defined twice`, node.line);
      const entity = {
        name: match[1], key: match[1][0].toLowerCase() + match[1].slice(1), table: match[2] ?? tableName(match[1]),
        fields: new Map(), rules: [], access: new Map(), flow: null, line: node.line
      };
      if ([...model.entities.values()].some((other) => other.table === entity.table)) fail(`table ${entity.table} is already used; choose another with: entity ${entity.name} as other_name`, node.line);
      model.entities.set(entity.name, entity);
      pending.push([entity, node]);
    } else {
      fail(`expected matrix, roles, or entity, found "${keyword}"`, node.line);
    }
  }
  if (!model.name) fail('the file must start with a name, for example: matrix Shop', 1);
  if (!model.entities.size) fail("define at least one entity", 1);

  // Entities may refer to each other in any order, so fields come first.
  const later = [];
  for (const [entity, node] of pending) {
    for (const child of node.children) {
      const keyword = child.text.match(/^\S+/)[0];
      if (["rule", "access", "flow"].includes(keyword)) later.push([entity, child, keyword]);
      else parseField(entity, child);
    }
  }
  const order = { flow: 0, rule: 1, access: 2 };
  later.sort((left, right) => order[left[2]] - order[right[2]]);
  for (const [entity, node, keyword] of later) {
    if (keyword === "flow") parseFlow(entity, node);
    else if (keyword === "rule") parseRule(entity, node);
    else parseAccess(entity, node);
  }
  for (const entity of model.entities.values()) finish(entity);
  return model;

  function parseField(entity, node) {
    leaf(node);
    const calculated = node.text.match(/^([^="]*?)\s=\s+(.+)$/);
    const [name, ...tokens] = (calculated ? calculated[1] : node.text).match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
    if (!name || !NAME.test(name)) fail(`"${name ?? node.text}" is not a valid field name`, node.line);
    if (RESERVED.has(name)) fail(`"${name}" is reserved; choose another field name`, node.line);
    if ([...entity.fields.keys()].some((other) => other.toLowerCase() === name.toLowerCase())) fail(`field ${name} is defined twice`, node.line);

    const field = { name, type: null, line: node.line };
    const [first, second] = tokens;
    if (first === "->") {
      if (!model.entities.has(second)) fail(`${name} refers to an unknown entity: ${second ?? "(nothing)"}`, node.line);
      field.type = "reference";
      field.target = second;
      tokens.splice(0, 2);
    } else {
      const [type, choices] = (first ?? "").split(/:(.*)/s);
      if (!TYPES.has(type) || type === "reference") {
        fail(`unknown type "${first ?? ""}" for ${name}. Use ${[...TYPES.keys()].filter((key) => key !== "reference").join(", ")}, or -> Entity`, node.line);
      }
      field.type = type;
      if (type === "choice") {
        field.choices = (choices ?? "").split(",").filter(Boolean);
        if (!field.choices.length) fail(`list the choices without spaces, for example: ${name} choice:low,medium,high`, node.line);
        if (field.choices.some((choice) => choice.length > 64)) fail("a choice can be at most 64 characters", node.line);
      } else if (choices !== undefined) fail(`${type} takes no value`, node.line);
      tokens.shift();
    }

    let initial;
    for (const token of tokens) {
      const [, option, raw] = token.match(/^([a-z]+)(?::(.*))?$/s) ?? [];
      if (FLAGS.has(option) && raw === undefined) field[option] = true;
      else if (["min", "max"].includes(option) && raw !== undefined) {
        const bound = Number(raw);
        if (raw === "" || !Number.isFinite(bound)) fail(`${option} needs a number`, node.line);
        if (["boolean", "date", "datetime", "choice", "reference"].includes(field.type)) fail(`${option} does not apply to ${field.type}`, node.line);
        field[option] = bound;
      } else if (option === "default" && raw !== undefined) initial = raw.replace(/^"|"$/g, "");
      else fail(`unknown option "${token}". Use ${[...FLAGS].join(", ")}, min:, max:, or default:`, node.line);
    }
    const type = TYPES.get(field.type);
    if (type.size && field.max > (type.limit ?? type.max)) fail(`${field.type} holds at most ${type.limit ?? type.max} characters${field.type === "text" ? "; use longtext" : ""}`, node.line);
    if (field.min > field.max) fail("min is greater than max", node.line);
    if (field.search && type.column !== "text" && type.column !== "longtext") fail("search only applies to text", node.line);
    if (field.search && field.hidden) fail("a hidden field cannot be searched; results would reveal it", node.line);
    // MySQL cannot index more than 3072 bytes, which is 768 characters.
    if (field.unique && field.max > 700) fail("a unique field can be at most 700 characters", node.line);
    if (field.unique && type.column === "longtext") fail("longtext cannot be unique; use text", node.line);
    if (initial !== undefined) {
      if (calculated) fail("a calculated field cannot have a default", node.line);
      if (field.type === "reference") fail("a reference cannot have a default", node.line);
      try { field.default = readValue(field, initial); } catch (error) { fail(`the default for ${name} ${error.message}`, node.line); }
    }
    if (calculated) {
      if (field.type === "reference") fail("a reference cannot be calculated", node.line);
      field.compute = expression(calculated[2], node.line).tree;
      field.readonly = true;
    }
    entity.fields.set(name, field);
  }

  /** Check that every path resolves, and return which own fields are read. */
  function dependencies(entity, tree, line, { user = false } = {}) {
    const own = new Set();
    const references = new Set();
    for (const path of pathsIn(tree)) {
      const [first, second, ...extra] = path;
      if (user && first === "user" && ["id", "role"].includes(second) && !extra.length) continue;
      if (SYSTEM_FIELDS.has(first) && second === undefined) continue;
      const field = entity.fields.get(first);
      if (!field) fail(`${entity.name} has no field "${first}"`, line);
      own.add(first);
      if (second === undefined) continue;
      if (field.type !== "reference") fail(`${first} is not a reference, so ${path.join(".")} means nothing`, line);
      if (extra.length) fail(`${path.join(".")} is too deep; only one reference can be followed`, line);
      const target = model.entities.get(field.target);
      if (!target.fields.has(second) && !SYSTEM_FIELDS.has(second)) fail(`${target.name} has no field "${second}"`, line);
      references.add(first);
    }
    return { own, references };
  }

  function parseRule(entity, node) {
    leaf(node);
    const { tree, message } = expression(node.text.slice(4), node.line, { message: true });
    entity.rules.push({
      tree, line: node.line,
      message: message ?? `${node.text.slice(4).trim()} must hold`,
      ...dependencies(entity, tree, node.line)
    });
  }

  function parseFlow(entity, node) {
    if (entity.flow) fail(`${entity.name} already has a flow`, node.line);
    const name = node.text.slice(4).trim() || "status";
    if (!NAME.test(name) || RESERVED.has(name)) fail(`"${name}" cannot be used as a flow field`, node.line);
    if (entity.fields.has(name)) fail(`the flow creates the ${name} field itself; remove the other definition`, node.line);
    const flow = { field: name, states: [], initial: null, locked: new Set(), transitions: new Map() };
    const state = (value, line) => {
      if (!NAME.test(value)) fail(`"${value}" is not a valid state name`, line);
      if (!flow.states.includes(value)) flow.states.push(value);
      return value;
    };
    // The field exists before its steps are read, so they can mention it.
    entity.flow = flow;
    entity.fields.set(name, { name, type: "choice", choices: flow.states, readonly: true, state: true, line: node.line });

    let locked = null;
    for (const child of node.children) {
      const lock = child.text.match(/^locked\s*:\s*(.+)$/);
      if (lock) {
        leaf(child);
        locked = [list(lock[1]), child.line];
        continue;
      }
      const match = child.text.match(/^([A-Za-z]\w*)\s*:\s*([\w\s,|]+?)\s*->\s*(\w+)(?:\s+by\s+(.+?))?(?:\s+when\s+(.+))?$/);
      if (!match) fail("expected a step, for example: pay: pending -> paid by staff", child.line);
      const [, action, from, to, by, when] = match;
      if (!NAME.test(action) || ACTIONS.includes(action) || RESERVED.has(action)) fail(`"${action}" cannot be used as a step name`, child.line);
      if (flow.transitions.has(action)) fail(`step ${action} is defined twice`, child.line);
      const step = {
        name: action, line: child.line,
        from: list(from).map((value) => state(value, child.line)),
        to: state(to, child.line),
        by: by ? list(by) : null, when: null, effects: []
      };
      flow.initial ??= step.from[0];
      for (const role of step.by ?? []) knownRole(role, child.line, ["owner"]);
      if (when) {
        const { tree, message } = expression(when, child.line, { message: true });
        step.when = { tree, message: message ?? `${action} needs ${when.trim()}`, ...dependencies(entity, tree, child.line, { user: true }) };
      }
      for (const effect of child.children) step.effects.push(parseEffect(entity, effect));
      flow.transitions.set(action, step);
    }
    if (!flow.transitions.size) fail("a flow needs at least one step", node.line);
    for (const value of locked?.[0] ?? []) {
      if (!flow.states.includes(value)) fail(`unknown state "${value}"`, locked[1]);
      flow.locked.add(value);
    }
  }

  function parseEffect(entity, node) {
    leaf(node);
    const match = node.text.match(/^([\w.]+)\s*(\+=|-=|=)(?!=)\s*(.+)$/);
    if (!match) fail("expected an effect, for example: product.stock -= quantity", node.line);
    const [, target, operator, source] = match;
    const path = target.split(".");
    const written = { type: "path", path };
    const { references } = dependencies(entity, written, node.line);
    const owner = path.length === 2 ? model.entities.get(entity.fields.get(path[0]).target) : entity;
    const field = owner.fields.get(path.at(-1));
    if (!field) fail(`${target} cannot be changed`, node.line);
    if (field.state) fail(`${target} is a flow; only its own steps can change it`, node.line);
    if (field.compute) fail(`${target} is calculated, so it cannot be set`, node.line);
    if (field.type === "reference") fail(`${target} is a reference, so an effect cannot change it`, node.line);
    const { tree } = expression(source, node.line);
    const read = dependencies(entity, tree, node.line, { user: true });
    return {
      path, line: node.line, field: field.name,
      tree: operator === "=" ? tree : { type: "binary", operator: operator[0], left: written, right: tree },
      references: new Set([...references, ...read.references])
    };
  }

  function knownRole(role, line, extra = []) {
    if (role !== "guest" && !model.roles.includes(role) && !extra.includes(role)) {
      fail(`unknown role "${role}". Known roles: ${[...model.roles, "guest", ...extra].join(", ")}`, line);
    }
  }

  function parseAccess(entity, node) {
    if (entity.access.size) fail(`${entity.name} already has an access table`, node.line);
    // The column names may share the `access` line or sit on the next one.
    const inline = list(node.text.slice(6));
    const [header, ...rows] = inline.length ? [{ text: inline.join(" "), line: node.line, children: [] }, ...node.children] : node.children;
    if (!header) fail("an access table needs a header: read create update delete", node.line);
    leaf(header);
    const columns = list(header.text);
    for (const column of columns) if (!ACTIONS.includes(column)) fail(`unknown access column "${column}". Use ${ACTIONS.join(", ")}`, header.line);
    if (new Set(columns).size !== columns.length) fail("an access column is listed twice", header.line);
    for (const row of rows) {
      leaf(row);
      const [role, ...cells] = list(row.text);
      knownRole(role, row.line);
      if (entity.access.has(role)) fail(`${role} is listed twice`, row.line);
      if (cells.length !== columns.length) fail(`${role} has ${cells.length} values for ${columns.length} columns`, row.line);
      const grants = Object.fromEntries(ACTIONS.map((action) => [action, "none"]));
      for (const [index, cell] of cells.entries()) {
        if (!SCOPES.has(cell)) fail(`"${cell}" is not an access value. Use all, own, or -`, row.line);
        const scope = SCOPES.get(cell);
        if (scope === "own" && role === "guest") fail("guest is not signed in, so it cannot own records", row.line);
        // Whoever creates a record owns it, so "own" and "all" mean the same.
        grants[columns[index]] = scope === "own" && columns[index] === "create" ? "all" : scope;
      }
      entity.access.set(role, grants);
    }
  }

  /** Checks that need the whole entity: calculation order and useful warnings. */
  function finish(entity) {
    if (!entity.fields.size) fail(`${entity.name} has no fields`, entity.line);
    const ready = new Set([...entity.fields.values()].filter((field) => !field.compute).map((field) => field.name));
    for (const field of entity.fields.values()) {
      if (!field.compute) continue;
      Object.assign(field, dependencies(entity, field.compute, field.line));
      for (const name of field.own) {
        if (!ready.has(name)) fail(`${field.name} uses ${name}, which is calculated later; move ${name} above it`, field.line);
      }
      ready.add(field.name);
    }
    if (!entity.access.size) model.warnings.push({ line: entity.line, message: `${entity.name} has no access table, so only server code can use it` });
    for (const field of entity.fields.values()) {
      if (field.required && field.readonly && !field.compute && !field.state && field.default == null) {
        model.warnings.push({ line: field.line, message: `${entity.name}.${field.name} is required and readonly without a default, so the API cannot create a ${entity.name}` });
      }
    }
  }
}
