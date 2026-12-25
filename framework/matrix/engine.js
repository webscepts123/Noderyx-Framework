import { HttpError } from "../errors.js";
import { evaluate } from "./expression.js";
import { ACTIONS } from "./parser.js";
import { fromStorage, readValue, TYPES } from "./values.js";
import {
  applySync, countRows, deleteRow, duplicateColumn, insertRow, planSync, selectRows, supported, transaction, updateRow
} from "./store.js";

/** An expected refusal. `errors` maps field names to what is wrong with them. */
export class MatrixError extends HttpError {
  constructor(status, message, errors) {
    super(status, message);
    this.name = "MatrixError";
    if (errors) this.errors = errors;
  }
}

const SERVER = Object.freeze({ id: null, roles: [], server: true });
const RETRYABLE = new Set(["ER_LOCK_DEADLOCK", "40P01", "40001"]);
const FILTERS = ["eq", "ne", "gt", "gte", "lt", "lte"];
const SYSTEM_TYPES = { id: "integer", created_at: "datetime", updated_at: "datetime" };
const MAX_LIMIT = 100;

const invalid = (errors) => new MatrixError(422, Object.values(errors)[0], errors);
const intersects = (left, right) => [...left].some((value) => right.has(value));

/** Set a value the caller supplied, collecting the message when it is wrong. */
function read(field, value, errors, label = field.name) {
  try {
    const result = readValue(field, value);
    if (result === null && field.required) errors[label] = `${label} is required`;
    return result;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    errors[label] = `${label} ${error.message}`;
    return null;
  }
}

/**
 * One transaction. Each row is loaded and locked once and then shared, so two
 * references to the same record always see each other's changes.
 */
class Unit {
  constructor(system, connection, user) {
    Object.assign(this, { system, connection, user, entries: new Map() });
  }

  async load(entity, id) {
    const key = `${entity.name}:${id}`;
    if (!this.entries.has(key)) {
      const [row] = await selectRows(this.connection, entity.table, [{ column: "id", value: id }], { lock: true });
      this.entries.set(key, row ? { entity, row: hydrate(entity, row), changed: new Set() } : null);
    }
    return this.entries.get(key);
  }

  target(entry, name) {
    const id = entry.row[name];
    return id == null ? null : this.entries.get(`${entry.entity.fields.get(name).target}:${id}`) ?? null;
  }

  /** Load references in a fixed order, so two requests cannot deadlock. */
  async loadReferences(entry, names) {
    const wanted = [...names]
      .filter((name) => entry.row[name] != null)
      .map((name) => ({ entity: this.system.model.entities.get(entry.entity.fields.get(name).target), id: entry.row[name] }))
      .sort((left, right) => (left.entity.name < right.entity.name ? -1 : left.entity.name > right.entity.name ? 1 : left.id - right.id));
    for (const { entity, id } of wanted) await this.load(entity, id);
  }

  evaluate(entry, tree) {
    return evaluate(tree, ([first, second]) => {
      if (first === "user") return second === "role" ? this.user.roles[0] : this.user.id;
      return second === undefined ? entry.row[first] : this.target(entry, first)?.row[second];
    });
  }

  /**
   * Bring calculated fields up to date and check rules. On an existing record
   * only what depends on a changed field runs: an order keeps the price it was
   * placed at when the product becomes more expensive.
   */
  async settle(entry, changed, { creating = false, label = "" } = {}) {
    const { entity, row } = entry;
    const affected = new Set(changed);
    const calculations = [];
    for (const field of entity.fields.values()) {
      if (!field.compute || !(creating || intersects(field.own, affected))) continue;
      calculations.push(field);
      affected.add(field.name);
    }
    const rules = entity.rules.filter((rule) => creating || intersects(rule.own, affected));
    await this.loadReferences(entry, new Set([...calculations, ...rules].flatMap((item) => [...item.references])));

    const errors = {};
    for (const field of calculations) {
      const value = read(field, this.evaluate(entry, field.compute), errors, `${label}${field.name}`);
      if (value !== row[field.name]) entry.changed.add(field.name);
      row[field.name] = value;
    }
    if (Object.keys(errors).length) throw invalid(errors);
    for (const rule of rules) {
      if (!this.evaluate(entry, rule.tree)) throw new MatrixError(422, rule.message);
    }
  }
}

function hydrate(entity, row) {
  const record = { id: Number(row.id) };
  for (const field of entity.fields.values()) record[field.name] = fromStorage(field, row[field.name]);
  record.owner_id = row.owner_id ?? null;
  record.created_at = row.created_at ?? null;
  record.updated_at = row.updated_at ?? null;
  return record;
}

/** What one user may do with one entity. */
class Records {
  constructor(system, entity, user) {
    Object.assign(this, { system, entity, user });
  }

  /** "all", "own", or "none". */
  scope(action) {
    if (this.user.server) return "all";
    let best = "none";
    // Everyone may do what a visitor may, so signing in never removes access.
    for (const role of ["guest", ...this.user.roles]) {
      const scope = this.entity.access.get(role)?.[action] ?? "none";
      if (scope === "all") return "all";
      if (scope === "own" && this.user.id !== null) best = "own";
    }
    return best;
  }

  can(action, row) {
    const scope = this.scope(action);
    return scope === "all" || (scope === "own" && (row === undefined || row.owner_id === this.user.id));
  }

  /** The steps this user could take on a record now, before any `when`. */
  actions(row) {
    const { flow } = this.entity;
    if (!flow) return [];
    return [...flow.transitions.values()]
      .filter((step) => step.from.includes(row[flow.field]) && this.canRun(step, row))
      .map((step) => step.name);
  }

  canRun(step, row) {
    if (this.user.server) return true;
    if (!step.by) return this.can("update", row);
    return step.by.some((role) => role === "guest" || this.user.roles.includes(role)
      || (role === "owner" && this.user.id !== null && row.owner_id === this.user.id));
  }

  isLocked(row) {
    const { flow } = this.entity;
    return Boolean(flow?.locked.has(row[flow.field]));
  }

  /** Who created a record is only shown to users who manage every record. */
  get seesOwner() {
    return this.scope("update") === "all" && (this.user.server || this.user.id !== null);
  }

  view(row) {
    if (this.user.server) return { ...row };
    const record = {};
    for (const [name, value] of Object.entries(row)) {
      if (this.entity.fields.get(name)?.hidden || (name === "owner_id" && !this.seesOwner)) continue;
      record[name] = value;
    }
    return record;
  }

  refuse(message) {
    return this.user.id === null
      ? new MatrixError(401, "You need to sign in to continue.")
      : new MatrixError(403, message);
  }

  missing() {
    return new MatrixError(404, `${this.entity.name} not found`);
  }

  id(value) {
    if (!/^[1-9]\d{0,14}$/.test(String(value))) throw this.missing();
    return Number(value);
  }

  // Reading ------------------------------------------------------------------

  filterField(name) {
    const field = this.entity.fields.get(name);
    if (field) return field.hidden && !this.user.server ? null : field;
    if (name === "owner_id") return this.seesOwner ? { name, type: "text" } : null;
    return Object.hasOwn(SYSTEM_TYPES, name) ? { name, type: SYSTEM_TYPES[name] } : null;
  }

  conditions(query) {
    const conditions = [];
    if (this.scope("read") === "own") conditions.push({ column: "owner_id", value: this.user.id });
    for (const [key, raw] of Object.entries(query)) {
      if (["page", "limit", "sort", "include", "raw"].includes(key)) continue;
      if (key === "search") {
        const any = [...this.entity.fields.values()].filter((field) => field.search).map((field) => field.name);
        if (!any.length) throw new MatrixError(400, `${this.entity.name} has no searchable fields`);
        if (String(raw).trim()) conditions.push({ operator: "search", any, value: String(raw).trim() });
        continue;
      }
      const [name, operator = "eq", ...rest] = key.split(".");
      const field = this.filterField(name);
      // Ignoring a misspelt filter would quietly return every record.
      if (!field || rest.length || !FILTERS.includes(operator)) throw new MatrixError(400, `Unknown filter: ${key}`);
      let value = null;
      try {
        if (raw !== "" && raw !== null) value = TYPES.get(field.type).parse(raw);
      } catch (error) {
        throw new MatrixError(400, `${name} ${error.message}`);
      }
      if (value === null && !["eq", "ne"].includes(operator)) throw new MatrixError(400, `${key} needs a value`);
      conditions.push({ column: name, operator, value });
    }
    return conditions;
  }

  async list(query = {}) {
    if (this.scope("read") === "none") throw this.refuse(`You cannot view ${this.entity.table}.`);
    const whole = (name, fallback, most) => {
      const value = Number(query[name] ?? fallback);
      if (!Number.isInteger(value) || value < 1 || value > most) throw new MatrixError(400, `${name} must be a whole number from 1 to ${most}`);
      return value;
    };
    const page = whole("page", 1, 1_000_000);
    const limit = whole("limit", 25, MAX_LIMIT);
    const sort = String(query.sort ?? "-id").split(",").filter(Boolean).map((item) => {
      const name = item.replace(/^-/, "");
      if (!this.filterField(name)) throw new MatrixError(400, `Cannot sort by ${name}`);
      return [name, item.startsWith("-")];
    });
    // Without a unique last key, equal values may repeat or vanish between pages.
    if (!sort.some(([name]) => name === "id")) sort.push(["id", true]);

    const conditions = this.conditions(query);
    const { db } = this.system;
    const total = await countRows(db, this.entity.table, conditions);
    const rows = (await selectRows(db, this.entity.table, conditions, { sort, limit, offset: (page - 1) * limit }))
      .map((row) => hydrate(this.entity, row));
    return { data: rows.map((row) => this.view(row)), page, limit, total, ...await this.included(rows, query.include) };
  }

  async find(id, query = {}) {
    if (this.scope("read") === "none") throw this.refuse(`You cannot view ${this.entity.table}.`);
    const [found] = await selectRows(this.system.db, this.entity.table, [{ column: "id", value: this.id(id) }]);
    const row = found ? hydrate(this.entity, found) : null;
    // The same answer as a record that does not exist, so ids cannot be probed.
    if (!row || !this.can("read", row)) throw this.missing();
    return { ...this.reply(row), ...await this.included([row], query.include) };
  }

  reply(row) {
    return { data: this.view(row), actions: this.actions(row) };
  }

  /** `include=product,customer` adds the records referred to, by id. */
  async included(rows, names) {
    if (!names) return {};
    const included = {};
    for (const name of new Set(String(names).split(",").filter(Boolean))) {
      const field = this.entity.fields.get(name);
      if (field?.type !== "reference" || (field.hidden && !this.user.server)) throw new MatrixError(400, `Cannot include ${name}`);
      const records = this.system.records(field.target, this.user);
      const ids = [...new Set(rows.map((row) => row[name]).filter((id) => id != null))];
      const found = ids.length && records.scope("read") !== "none"
        ? await selectRows(this.system.db, records.entity.table, [{ column: "id", operator: "in", value: ids }])
        : [];
      included[name] = Object.fromEntries(found
        .map((row) => hydrate(records.entity, row))
        .filter((row) => records.can("read", row))
        .map((row) => [row.id, records.view(row)]));
    }
    return { included };
  }

  // Writing ------------------------------------------------------------------

  /** Validate supplied fields. Anything not writable is an error, not ignored. */
  input(values) {
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new MatrixError(400, "Expected an object of field values");
    const errors = {};
    const accepted = {};
    for (const [name, value] of Object.entries(values)) {
      if (name === "_csrf") continue;
      const field = this.entity.fields.get(name);
      if (name === "owner_id" && this.user.server) accepted.owner_id = value == null ? null : String(value);
      else if (!field) errors[name] = `${name} is not a field of ${this.entity.name}`;
      else if (field.state) errors[name] = `${name} changes through its steps: ${[...this.entity.flow.transitions.keys()].join(", ")}`;
      else if (field.compute) errors[name] = `${name} is calculated`;
      else if (field.readonly && !this.user.server) errors[name] = `${name} cannot be changed`;
      else accepted[name] = read(field, value, errors);
    }
    return { accepted, errors };
  }

  /** A record may only point at records its author can see. */
  async checkReferences(unit, entry, names) {
    const references = names.filter((name) => this.entity.fields.get(name)?.type === "reference");
    await unit.loadReferences(entry, references);
    const errors = {};
    for (const name of references) {
      if (entry.row[name] == null) continue;
      const target = unit.target(entry, name);
      const records = this.system.records(this.entity.fields.get(name).target, this.user);
      if (!target || !records.can("read", target.row)) errors[name] = `${name} was not found`;
    }
    if (Object.keys(errors).length) throw invalid(errors);
  }

  async create(values = {}) {
    if (this.scope("create") === "none") throw this.refuse(`You cannot create ${this.entity.table}.`);
    const { accepted, errors } = this.input(values);
    const now = new Date().toISOString();
    const row = { id: null };
    for (const field of this.entity.fields.values()) {
      row[field.name] = field.state ? this.entity.flow.initial : accepted[field.name] ?? field.default ?? null;
      if (field.required && !field.compute && row[field.name] === null) errors[field.name] ??= `${field.name} is required`;
    }
    if (Object.keys(errors).length) throw invalid(errors);
    Object.assign(row, { owner_id: accepted.owner_id ?? this.user.id, created_at: now, updated_at: now });

    return this.system.write(this, "create", async (unit) => {
      const entry = { entity: this.entity, row: { ...row }, changed: new Set() };
      await this.checkReferences(unit, entry, [...this.entity.fields.keys()]);
      await unit.settle(entry, [], { creating: true });
      await this.system.runBefore("create", unit, { entry, previous: null });
      const { id, ...stored } = entry.row;
      entry.row.id = await insertRow(unit.connection, this.entity.table, stored);
      return { entry, previous: null };
    });
  }

  /** Load a record for writing, or refuse. */
  async forWriting(unit, id) {
    if (this.scope("read") === "none") throw this.refuse(`You cannot view ${this.entity.table}.`);
    const entry = await unit.load(this.entity, this.id(id));
    if (!entry || !this.can("read", entry.row)) throw this.missing();
    return entry;
  }

  async update(id, values = {}) {
    const { accepted, errors } = this.input(values);
    return this.system.write(this, "update", async (unit) => {
      const entry = await this.forWriting(unit, id);
      if (!this.can("update", entry.row)) throw this.refuse(`You cannot change this ${this.entity.name}.`);
      if (this.isLocked(entry.row)) throw new MatrixError(409, `This ${this.entity.name} is ${entry.row[this.entity.flow.field]} and can no longer be changed.`);
      if (Object.keys(errors).length) throw invalid(errors);
      const previous = { ...entry.row };
      const changed = Object.keys(accepted).filter((name) => accepted[name] !== entry.row[name]);
      for (const name of changed) {
        entry.row[name] = accepted[name];
        entry.changed.add(name);
      }
      if (changed.length) {
        await this.checkReferences(unit, entry, changed);
        await unit.settle(entry, changed);
      }
      await this.system.runBefore("update", unit, { entry, previous });
      await this.system.save(unit);
      return { entry, previous };
    });
  }

  async delete(id) {
    return this.system.write(this, "delete", async (unit) => {
      const entry = await this.forWriting(unit, id);
      if (!this.can("delete", entry.row)) throw this.refuse(`You cannot delete this ${this.entity.name}.`);
      if (this.isLocked(entry.row)) throw new MatrixError(409, `This ${this.entity.name} is ${entry.row[this.entity.flow.field]} and can no longer be deleted.`);
      for (const other of this.system.model.entities.values()) {
        for (const field of other.fields.values()) {
          if (field.type !== "reference" || field.target !== this.entity.name) continue;
          const conditions = [{ column: field.name, value: entry.row.id }];
          // A record that only refers to itself may still be deleted.
          if (other === this.entity) conditions.push({ column: "id", operator: "ne", value: entry.row.id });
          if (await countRows(unit.connection, other.table, conditions)) {
            throw new MatrixError(409, `This ${this.entity.name} is still used by ${other.table}.`);
          }
        }
      }
      await this.system.runBefore("delete", unit, { entry, previous: { ...entry.row } });
      await deleteRow(unit.connection, this.entity.table, entry.row.id);
      return { entry, previous: { ...entry.row } };
    });
  }

  /** Take a step of the entity's flow, with its effects, or change nothing. */
  async run(id, action) {
    const { flow } = this.entity;
    const step = flow?.transitions.get(action);
    if (!step) throw new MatrixError(404, `${this.entity.name} has no step called ${action}`);
    return this.system.write(this, action, async (unit) => {
      const entry = await this.forWriting(unit, id);
      const { row } = entry;
      if (!this.canRun(step, row)) throw this.refuse(`You cannot ${action} this ${this.entity.name}.`);
      if (!step.from.includes(row[flow.field])) throw new MatrixError(409, `Cannot ${action}: this ${this.entity.name} is ${row[flow.field]}.`);
      const previous = { ...row };
      await unit.loadReferences(entry, new Set([...(step.when?.references ?? []), ...step.effects.flatMap((effect) => [...effect.references])]));
      if (step.when && !unit.evaluate(entry, step.when.tree)) throw new MatrixError(422, step.when.message);

      const touched = new Map([[entry, ""]]);
      const direct = new Map([[entry, new Set([flow.field])]]);
      const errors = {};
      for (const effect of step.effects) {
        const [first, second] = effect.path;
        const target = second === undefined ? entry : unit.target(entry, first);
        const label = effect.path.join(".");
        if (!target) throw invalid({ [first]: `${first} is empty, so ${label} cannot be changed` });
        const value = read(target.entity.fields.get(effect.field), unit.evaluate(entry, effect.tree), errors, label);
        if (value !== target.row[effect.field]) {
          target.row[effect.field] = value;
          target.changed.add(effect.field);
          if (!direct.has(target)) direct.set(target, new Set());
          direct.get(target).add(effect.field);
        }
        if (!touched.has(target)) touched.set(target, `${first}.`);
      }
      if (Object.keys(errors).length) throw invalid(errors);
      row[flow.field] = step.to;
      entry.changed.add(flow.field);
      for (const [target, label] of touched) {
        if (direct.has(target)) await unit.settle(target, direct.get(target), { label });
      }
      await this.system.runBefore(action, unit, { entry, previous });
      await this.system.save(unit);
      return { entry, previous, others: [...touched.keys()].filter((target) => target !== entry && target.changed.size) };
    });
  }
}

export class MatrixSystem {
  constructor(model, db) {
    this.model = model;
    this.db = supported(db);
    this.name = model.name;
    this.hooks = { before: new Map(), after: new Map() };
    this.events = new Set(["*"]);
    for (const entity of model.entities.values()) {
      for (const action of [...ACTIONS.slice(1), ...(entity.flow?.transitions.keys() ?? [])]) this.events.add(`${entity.key}.${action}`);
    }
  }

  /** Create missing tables and columns. Never drops or rewrites data. */
  sync() { return applySync(this.db, this.model); }
  plan() { return planSync(this.db, this.model); }

  /** Work as a user: `{ id, role }` or `{ id, roles }`. Access rules apply. */
  as(user, entity) {
    return this.records(entity, this.identify(user));
  }

  /** Work as the server itself. Access rules do not apply; data rules do. */
  server(entity) {
    return this.records(entity, SERVER);
  }

  identify(user) {
    if (!user) return { id: null, roles: [] };
    const roles = [user.roles ?? user.role ?? []].flat().filter((role) => this.model.roles.includes(role));
    return { id: user.id == null ? null : String(user.id), roles };
  }

  records(name, user) {
    const entity = this.model.entities.get(name);
    if (!entity) throw new Error(`${this.name} has no entity called ${name}`);
    return new Records(this, entity, user);
  }

  /** Run inside the transaction, before saving. Throw to refuse the change. */
  before(event, handler) { return this.hook("before", event, handler); }
  /** Run after the change is committed: send mail, call another service. */
  on(event, handler) { return this.hook("after", event, handler); }

  hook(kind, event, handler) {
    if (!this.events.has(event)) throw new Error(`Unknown event "${event}". Available: ${[...this.events].join(", ")}`);
    if (typeof handler !== "function") throw new TypeError("An event handler must be a function");
    const hooks = this.hooks[kind];
    hooks.set(event, [...(hooks.get(event) ?? []), handler]);
    return this;
  }

  handlers(kind, event) {
    return [...(this.hooks[kind].get(event) ?? []), ...(this.hooks[kind].get("*") ?? [])];
  }

  async runBefore(action, unit, { entry, previous }) {
    const event = `${entry.entity.key}.${action}`;
    for (const handler of this.handlers("before", event)) {
      await handler({ event, record: { ...entry.row }, previous, user: unit.user, query: unit.connection.query, reject });
    }
  }

  async save(unit) {
    const now = new Date().toISOString();
    for (const entry of unit.entries.values()) {
      if (!entry?.changed.size) continue;
      entry.row.updated_at = now;
      const values = Object.fromEntries([...entry.changed, "updated_at"].map((name) => [name, entry.row[name]]));
      try {
        await updateRow(unit.connection, entry.entity.table, entry.row.id, values);
      } catch (error) {
        throw this.explain(error, entry.entity);
      }
    }
  }

  explain(error, entity) {
    const column = duplicateColumn(error, entity);
    return column ? invalid({ [column]: `${column} is already taken` }) : error;
  }

  async write(records, action, work) {
    let result;
    for (let attempt = 1; ; attempt += 1) {
      try {
        result = await transaction(this.db, (connection) => work(new Unit(this, connection, records.user)));
        break;
      } catch (error) {
        // The database undid everything, so trying again is safe.
        if (RETRYABLE.has(error?.code) && attempt < 3) continue;
        throw this.explain(error, records.entity);
      }
    }
    await this.emit(records.entity, action, result.entry.row, result.previous, records.user);
    for (const other of result.others ?? []) await this.emit(other.entity, "update", other.row, null, records.user);
    return action === "delete" ? { data: records.view(result.entry.row), actions: [] } : records.reply(result.entry.row);
  }

  async emit(entity, action, record, previous, user) {
    const event = `${entity.key}.${action}`;
    for (const handler of this.handlers("after", event)) {
      // The change is already saved, so a failing listener must not make it
      // look as if it was not.
      try {
        await handler({ event, record: { ...record }, previous, user });
      } catch (error) {
        console.error(`[Noderyx Matrix] ${event} listener failed`, error);
      }
    }
  }
}

function reject(message, status = 422) {
  throw new MatrixError(status, message);
}
