import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { registerConsole } from "./matrix/console.js";
import { MatrixError, MatrixSystem } from "./matrix/engine.js";
import { parseMatrix } from "./matrix/parser.js";

export { MatrixError, MatrixSystem } from "./matrix/engine.js";
export { MatrixSyntaxError, parseMatrix } from "./matrix/parser.js";

/**
 * Noderyx Matrix: describe a system once, in a .matrix file, and get its
 * tables, validated API, access control, calculations, workflows, and back
 * office. See docs/MATRIX.md.
 */

/** Who is asking. Matches the session shown in the security guide. */
function sessionUser({ session, principal }) {
  if (principal?.role || principal?.roles) return principal;
  return session?.userId == null ? null : { id: session.userId, role: session.role, roles: session.roles };
}

function cleanPath(value, name) {
  const path = `/${String(value).replace(/^\/+|\/+$/g, "")}`;
  if (!/^(\/[A-Za-z0-9_-]+)+$/.test(path)) throw new Error(`${name} must be a path such as /api`);
  return path;
}

function registerApi(app, system, { prefix, identify }) {
  const respond = (work, status = 200) => async (context) => {
    try {
      return context.json(await work(context, system.identify(await identify(context))), status);
    } catch (error) {
      if (!(error instanceof MatrixError)) throw error;
      return context.json({ error: error.message, ...(error.errors ? { errors: error.errors } : {}), requestId: context.requestId }, error.status);
    }
  };

  for (const entity of system.model.entities.values()) {
    const path = `${prefix}/${entity.table}`;
    const route = (work, status) => respond((context, user) => work(system.records(entity.name, user), context), status);
    app.get(path, route((records, { query }) => records.list(query)));
    app.post(path, route((records, { body }) => records.create(body), 201));
    app.get(`${path}/:id`, route((records, { params, query }) => records.find(params.id, query)));
    app.patch(`${path}/:id`, route((records, { params, body }) => records.update(params.id, body)));
    app.delete(`${path}/:id`, route((records, { params }) => records.delete(params.id)));
    if (entity.flow) app.post(`${path}/:id/:action`, route((records, { params }) => records.run(params.id, params.action)));
  }
}

/**
 * Load a .matrix file into an application.
 *
 *   const shop = await loadMatrix(app, "resources/matrix/shop.matrix", { db });
 *
 * - `db`       from connect(); MySQL, PostgreSQL, or SQLite
 * - `prefix`   where the API lives, "/api" by default; false for no API
 * - `console`  a path such as "/console" to serve the back office; off by default
 * - `sync`     true to create missing tables and columns at startup
 * - `user`     (context) => ({ id, role }); reads the session by default
 */
export async function loadMatrix(app, file, options = {}) {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  const model = parseMatrix(await readFile(path, "utf8"), { file: String(path) });
  const system = new MatrixSystem(model, options.db);
  if (options.sync) await system.sync();
  const identify = options.user ?? sessionUser;
  if (options.prefix !== false) registerApi(app, system, { prefix: cleanPath(options.prefix ?? "/api", "prefix"), identify });
  if (options.console) registerConsole(app, system, { path: cleanPath(options.console === true ? "/console" : options.console, "console"), identify });
  for (const warning of model.warnings) console.warn(`[Noderyx Matrix] ${path}:${warning.line} ${warning.message}`);
  return system;
}

/** The same system without a file or routes: for scripts, jobs, and tests. */
export function defineMatrix(source, db) {
  return new MatrixSystem(parseMatrix(source), db);
}

/** Count what a model provides, for `noderyx matrix:check`. */
export function describeMatrix(model) {
  const entities = [...model.entities.values()];
  const sum = (count) => entities.reduce((total, entity) => total + count(entity), 0);
  return {
    name: model.name,
    entities: entities.length,
    fields: sum((entity) => entity.fields.size),
    calculated: sum((entity) => [...entity.fields.values()].filter((field) => field.compute).length),
    rules: sum((entity) => entity.rules.length),
    steps: sum((entity) => entity.flow?.transitions.size ?? 0),
    endpoints: sum((entity) => 5 + (entity.flow?.transitions.size ?? 0)),
    warnings: model.warnings
  };
}

/** The starting point written by `noderyx make:matrix`. */
export function matrixTemplate(name) {
  return `// Guide: https://github.com/webscepts123/Noderyx-Framework/blob/main/docs/MATRIX.md
// Check this file: noderyx matrix:check
matrix ${name}

roles admin, staff, customer

entity Product
  name text required max:120 search
  price money required min:0
  stock integer default:0 min:0

  access    read  create  update  delete
    admin   all   yes     all     all
    staff   all   yes     all     -
    guest   all   -       -       -

entity Order
  product -> Product required
  quantity integer required min:1
  total money = quantity * product.price
  note text max:500

  rule quantity <= product.stock "There is not enough stock"

  // Each step is one transaction: either all of it happens, or none.
  flow status
    pay: pending -> paid by staff, admin
      product.stock -= quantity
    ship: paid -> shipped by staff, admin
    cancel: pending -> cancelled by owner, admin
    locked: paid, shipped, cancelled

  access       read  create  update  delete
    admin      all   yes     all     all
    staff      all   yes     all     -
    customer   own   yes     own     -
`;
}
