import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect, defineMatrix, loadMatrix, noderyx, parseMatrix } from "../framework/index.js";
import { evaluate, parseExpression } from "../framework/matrix/expression.js";
import { matrixTemplate, describeMatrix } from "../framework/matrix.js";
import { tableName } from "../framework/matrix/parser.js";

// SQLite runs in memory. To check another database, pass connect() options:
//   MATRIX_TEST_DB='{"type":"mysql","host":"127.0.0.1","user":"root","database":"test"}'
// Every table the tests use there is dropped first.
const TARGET = process.env.MATRIX_TEST_DB ? JSON.parse(process.env.MATRIX_TEST_DB) : { type: "sqlite", file: ":memory:" };

const admin = { id: 1, role: "admin" };
const staff = { id: 2, role: "staff" };
const ada = { id: 10, role: "customer" };
const bob = { id: 11, role: "customer" };

async function start(t, source) {
  const db = await connect(TARGET);
  t.after(() => db.close());
  const system = defineMatrix(source, db);
  const q = (name) => (db.kind === "mysql" ? `\`${name}\`` : `"${name}"`);
  for (const entity of system.model.entities.values()) await db.query(`DROP TABLE IF EXISTS ${q(entity.table)}`);
  await system.sync();
  return system;
}

async function shop(t) {
  const system = await start(t, matrixTemplate("Shop"));
  const { data: product } = await system.as(admin, "Product").create({ name: "Tea", price: 2.5, stock: 10 });
  return { system, product };
}

const status = (code, pattern = /./) => (error) => {
  assert.equal(error.status, code, error.stack);
  assert.match(error.message, pattern);
  return true;
};

const LEDGER = `
matrix Bank
roles teller
entity Account
  name text required unique
  balance money default:0 min:0
  access read create update delete
    teller all yes all all
entity Transfer
  source -> Account required
  target -> Account required
  amount money required min:0.01
  rule source != target "Choose two different accounts"
  flow
    post: draft -> posted by teller when amount <= source.balance "Insufficient funds"
      source.balance -= amount
      target.balance += amount
    locked: posted
  access read create update delete
    teller all yes all all
`;

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------

const calc = (source, values = {}) => evaluate(parseExpression(source).tree, ([name]) => values[name]);

test("expressions follow normal precedence and treat empty values predictably", () => {
  assert.equal(calc("1 + 2 * 3"), 7);
  assert.equal(calc("(1 + 2) * 3"), 9);
  assert.equal(calc("10 - 3 - 2"), 5);
  assert.equal(calc("-2 + 5"), 3);
  assert.equal(calc("2 * -3"), -6);
  assert.equal(calc("not 1 == 2 and true"), true);
  assert.equal(calc('"a" + "b" == "ab"'), true);
  assert.equal(calc("round(1.005, 2)"), 1.01);
  assert.equal(calc("round(0.0000001, 2)"), 0);
  assert.equal(calc("a * 2", { a: null }), null);
  assert.equal(calc("a <= 5", { a: null }), false);
  assert.equal(calc("a == null", {}), true);
  assert.equal(calc("1 / 0"), null);
  assert.equal(calc("coalesce(a, 4)", {}), 4);
});

test("expressions cannot reach JavaScript", () => {
  assert.throws(() => parseExpression("process.exit(1)"), /unknown function/);
  assert.throws(() => parseExpression("constructor(1)"), /unknown function/);
  assert.throws(() => parseExpression("a = 1"), /could not read/);
  assert.throws(() => parseExpression("a; b"), /could not read/);
  assert.throws(() => parseExpression("(".repeat(5000)), /too deeply|too early/);
  assert.throws(() => parseExpression("1 +"), /too early/);
  assert.throws(() => parseExpression("1 2"), /unexpected/);
});

test("a rule keeps its comparison string separate from its message", () => {
  const rule = parseExpression('kind == "a" "Pick a"', { message: true });
  assert.equal(rule.message, "Pick a");
  assert.equal(parseExpression('kind == "a"', { message: true }).message, null);
});

test("table names are plural snake case", () => {
  assert.equal(tableName("OrderItem"), "order_items");
  assert.equal(tableName("Category"), "categories");
  assert.equal(tableName("Day"), "days");
  assert.equal(tableName("Box"), "boxes");
});

test("mistakes are reported with their line", () => {
  const entity = (body) => `matrix T\nroles staff\nentity Thing\n  name text\n  other -> Thing\n${body}`;
  for (const [body, pattern] of [
    ["  size txt", /unknown type "txt"/],
    ["  size integer requierd", /unknown option "requierd"/],
    ["  id integer", /reserved/],
    ["  Name text", /defined twice/],
    ["  next -> Missing", /unknown entity/],
    ["  total money = price * 2", /no field "price"/],
    ["  total money = other.other.name", /too deep/],
    ["  size integer default:big", /default for size must be a number/],
    ["  secret text hidden search", /hidden field cannot be searched/],
    ["  rule nme != null", /no field "nme"/],
    ["  access read\n    boss all", /unknown role "boss"/],
    ["  access read update\n    staff all", /1 values for 2 columns/],
    ["  access read\n    guest own", /cannot own records/],
    ["  flow\n    go: a -> b by boss", /unknown role "boss"/],
    ["  flow\n    delete: a -> b", /cannot be used as a step name/],
    ["  flow\n    go: a -> b\n      other.id = 4", /cannot be changed/],
    ["  flow\n    go: a -> b\n      status = \"b\"", /only its own steps/],
    ["  flow\n    go: a -> b\n    locked: c", /unknown state "c"/],
    ["   size integer", /two spaces/]
  ]) {
    assert.throws(() => parseMatrix(entity(body)), (error) => {
      assert.match(error.message, pattern);
      assert.match(error.message, /^Line \d+: /);
      return true;
    }, body);
  }
  assert.throws(() => parseMatrix(entity("  a money = b + 1\n  b money = 1 + 1"), { file: "x.matrix" }), /^MatrixSyntaxError: x\.matrix:6 .*calculated later/);
});

test("comments and web addresses can share a line", () => {
  const model = parseMatrix("matrix T // name\nentity A\n  site url default:https://example.com // home");
  assert.equal(model.entities.get("A").fields.get("site").default, "https://example.com");
  assert.match(model.warnings[0].message, /only server code/);
});

test("the generated template is valid", () => {
  const { warnings, endpoints } = describeMatrix(parseMatrix(matrixTemplate("Shop")));
  assert.deepEqual(warnings, []);
  assert.equal(endpoints, 13);
});

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

test("creating a record validates, applies defaults, and calculates", async (t) => {
  const { system, product } = await shop(t);
  const orders = system.as(ada, "Order");
  const { data } = await orders.create({ product: String(product.id), quantity: "3" });
  assert.equal(data.total, 7.5);
  assert.equal(data.status, "pending");
  assert.equal(data.note, null);

  await assert.rejects(orders.create({ product: product.id }), status(422, /quantity is required/));
  await assert.rejects(orders.create({ product: product.id, quantity: 0 }), status(422, /at least 1/));
  await assert.rejects(orders.create({ product: product.id, quantity: 1.5 }), status(422, /whole number/));
  await assert.rejects(orders.create({ product: 999, quantity: 1 }), status(422, /product was not found/));
  await assert.rejects(orders.create({ product: product.id, quantity: 11 }), status(422, /not enough stock/));
  for (const extra of [{ total: 1 }, { status: "paid" }, { owner_id: 1 }, { id: 9 }, { nonsense: 1 }]) {
    await assert.rejects(orders.create({ product: product.id, quantity: 1, ...extra }), status(422));
  }
  assert.equal((await orders.list()).total, 1);
});

test("every type survives a round trip through the database", async (t) => {
  const system = await start(t, `matrix Types
entity Sample
  a text
  b longtext
  c integer
  d number
  e money
  f boolean
  g date
  h datetime
  i email
  j url
  k choice:low,high
  order integer
`);
  const values = {
    a: "O'Brien \"x\" ? $1 ünï 🎉", b: "long\ntext", c: -5, d: 0.1, e: 1234567.89, f: false, g: "2026-02-28",
    h: "2026-01-31T09:30:00.000Z", i: "a@example.com", j: "https://example.com/?a=1", k: "high", order: 1
  };
  const samples = system.server("Sample");
  const { data: { id } } = await samples.create(values);
  const { data } = await samples.find(id);
  for (const [name, value] of Object.entries(values)) assert.strictEqual(data[name], value, name);
  assert.equal((await samples.list({ f: "false", "order.gte": "1", sort: "order" })).total, 1);
  assert.equal((await samples.list({ e: "1234567.89" })).total, 1);

  for (const wrong of [{ g: "2026-02-31" }, { c: "12abc" }, { c: [] }, { a: {} }, { j: "javascript:alert(1)" }, { k: "mid" }, { f: "maybe" }, { e: 1e13 }, { c: 2 ** 60 }]) {
    await assert.rejects(samples.create(wrong), status(422), JSON.stringify(wrong));
  }
});

test("an order keeps its price when the product changes, until it is edited", async (t) => {
  const { system, product } = await shop(t);
  const orders = system.as(ada, "Order");
  const { data } = await orders.create({ product: product.id, quantity: 2 });
  await system.as(admin, "Product").update(product.id, { price: 100 });
  assert.equal((await orders.update(data.id, { note: "ring the bell" })).data.total, 5);
  assert.equal((await orders.update(data.id, { quantity: 3 })).data.total, 300);
});

test("lists filter, search, sort, and page", async (t) => {
  const { system } = await shop(t);
  const products = system.as(admin, "Product");
  for (const [name, price] of [["Coffee", 5], ["100% juice", 5], ["Green tea", 3]]) await products.create({ name, price });
  const names = async (query) => (await system.as(null, "Product").list(query)).data.map((item) => item.name);
  assert.deepEqual(await names({ search: "TEA", sort: "price" }), ["Tea", "Green tea"]);
  assert.deepEqual(await names({ search: "0%" }), ["100% juice"]);
  assert.deepEqual(await names({ "price.gte": "3", sort: "-price,name" }), ["100% juice", "Coffee", "Green tea"]);
  assert.deepEqual(await names({ sort: "id", limit: "2", page: "2" }), ["100% juice", "Green tea"]);
  for (const query of [{ pric: 1 }, { "price.like": 1 }, { limit: 1000 }, { page: "x" }, { sort: "nope" }, { price: "abc" }, { "price.gt": "" }, { owner_id: 1 }]) {
    await assert.rejects(names(query), status(400), JSON.stringify(query));
  }
});

test("unique fields and records in use are protected", async (t) => {
  const system = await start(t, LEDGER);
  const accounts = system.as({ id: 1, role: "teller" }, "Account");
  const { data: first } = await accounts.create({ name: "Rent" });
  const { data: second } = await accounts.create({ name: "Food" });
  await assert.rejects(accounts.create({ name: "Rent" }), (error) => status(422)(error) && error.errors.name === "name is already taken");
  await assert.rejects(accounts.update(second.id, { name: "Rent" }), status(422, /already taken/));
  await system.server("Transfer").create({ source: first.id, target: second.id, amount: 1 });
  await assert.rejects(accounts.delete(first.id), status(409, /still used by transfers/));
});

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

test("the access table decides who sees and changes what", async (t) => {
  const { system, product } = await shop(t);
  const { data: order } = await system.as(ada, "Order").create({ product: product.id, quantity: 1 });

  await assert.rejects(system.as(null, "Order").list(), status(401));
  await assert.rejects(system.as(ada, "Product").create({ name: "x", price: 1 }), status(403));
  await assert.rejects(system.as(staff, "Order").delete(order.id), status(403));
  await assert.rejects(system.as({ id: 5, role: "wizard" }, "Order").list(), status(403));

  // Someone else's order looks exactly like one that does not exist.
  const other = system.as(bob, "Order");
  assert.equal((await other.list()).total, 0);
  for (const [method, ...values] of [["find", order.id], ["update", order.id, { note: "x" }], ["run", order.id, "cancel"], ["find", 987654], ["find", "1 OR 1=1"]]) {
    await assert.rejects(other[method](...values), status(404));
  }
  // A role claimed by the caller's own object cannot switch checks off.
  await assert.rejects(system.as({ id: 5, server: true }, "Order").list(), status(403));

  // Ownership is shown to those who manage every record, and nobody else.
  assert.equal((await system.as(staff, "Order").find(order.id)).data.owner_id, "10");
  assert.equal("owner_id" in (await system.as(ada, "Order").find(order.id)).data, false);
  // Guests can read products, so signed-in customers can too.
  assert.equal((await system.as(ada, "Product").list()).total, 1);
});

test("hidden fields never leave the server and references respect access", async (t) => {
  const system = await start(t, `matrix Clinic
roles nurse, patient
entity Person
  name text required
  code text hidden
  access read create update delete
    nurse all yes all -
    patient own yes own -
entity Visit
  person -> Person required
  access read create update delete
    nurse all yes all -
    patient all yes - -
`);
  const patient = { id: 7, role: "patient" };
  const { data: person } = await system.as({ id: 1, role: "nurse" }, "Person").create({ name: "Kim", code: "s3cret" });
  assert.equal("code" in person, false);
  await assert.rejects(system.as({ id: 1, role: "nurse" }, "Person").list({ code: "s3cret" }), status(400));
  assert.equal((await system.server("Person").find(person.id)).data.code, "s3cret");
  await assert.rejects(system.as(patient, "Visit").create({ person: person.id }), status(422, /not found/));
  await system.server("Visit").create({ person: person.id });
  assert.deepEqual((await system.as(patient, "Visit").list({ include: "person" })).included, { person: {} });
  assert.equal((await system.as({ id: 1, role: "nurse" }, "Visit").list({ include: "person" })).included.person[person.id].name, "Kim");
});

// ---------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------

test("a step runs its effects, and only from the right state and role", async (t) => {
  const { system, product } = await shop(t);
  const mine = system.as(ada, "Order");
  const { data: order, actions } = await mine.create({ product: product.id, quantity: 4 });
  assert.deepEqual(actions, ["cancel"]);
  await assert.rejects(mine.run(order.id, "pay"), status(403));
  await assert.rejects(system.as(staff, "Order").run(order.id, "ship"), status(409, /is pending/));
  await assert.rejects(system.as(staff, "Order").run(order.id, "fly"), status(404));

  const paid = await system.as(staff, "Order").run(order.id, "pay");
  assert.equal(paid.data.status, "paid");
  assert.deepEqual(paid.actions, ["ship"]);
  assert.equal((await system.server("Product").find(product.id)).data.stock, 6);

  await assert.rejects(mine.update(order.id, { quantity: 1 }), status(409, /no longer be changed/));
  await assert.rejects(system.as(admin, "Order").delete(order.id), status(409));
  await assert.rejects(system.as(staff, "Order").run(order.id, "pay"), status(409));
});

test("a failed effect undoes the whole step", async (t) => {
  const { system, product } = await shop(t);
  const { data: order } = await system.as(ada, "Order").create({ product: product.id, quantity: 8 });
  await system.as(admin, "Product").update(product.id, { stock: 3 });
  await assert.rejects(system.as(staff, "Order").run(order.id, "pay"), status(422, /product\.stock must be at least 0/));
  assert.equal((await system.as(ada, "Order").find(order.id)).data.status, "pending");
  assert.equal((await system.server("Product").find(product.id)).data.stock, 3);
});

test("simultaneous steps never oversell or lose an update", async (t) => {
  const { system, product } = await shop(t); // 10 in stock
  const orders = await Promise.all(Array.from({ length: 5 }, () => system.as(ada, "Order").create({ product: product.id, quantity: 3 })));
  const attempts = orders.flatMap(({ data }) => [1, 2].map(() => system.as(staff, "Order").run(data.id, "pay")));
  const results = await Promise.allSettled(attempts);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 3);
  for (const result of results) if (result.status === "rejected") assert.ok([409, 422].includes(result.reason.status), result.reason.stack);
  assert.equal((await system.server("Product").find(product.id)).data.stock, 1);
});

test("transfers in both directions keep the total balance", async (t) => {
  const system = await start(t, LEDGER);
  const accounts = system.server("Account");
  const transfers = system.server("Transfer");
  const [a, b] = [(await accounts.create({ name: "A", balance: 100 })).data.id, (await accounts.create({ name: "B", balance: 100 })).data.id];
  await assert.rejects(transfers.create({ source: a, target: a, amount: 5 }), status(422, /two different/));
  const drafts = await Promise.all(Array.from({ length: 12 }, (_, index) => transfers.create(index % 2 ? { source: a, target: b, amount: 0.1 } : { source: b, target: a, amount: 0.2 })));
  await Promise.all(drafts.map(({ data }) => transfers.run(data.id, "post")));
  const { data: large } = await transfers.create({ source: a, target: b, amount: 500 });
  await assert.rejects(transfers.run(large.id, "post"), status(422, /Insufficient funds/));
  const balances = (await accounts.list({ sort: "id" })).data.map((account) => account.balance);
  assert.deepEqual(balances, [100.6, 99.4]);
});

test("before hooks can refuse, listeners cannot break a saved change", async (t) => {
  const { system, product } = await shop(t);
  const seen = [];
  system.before("order.create", ({ record, reject }) => { if (record.note === "spam") reject("No spam"); });
  system.on("*", ({ event }) => { seen.push(event); });
  system.on("order.pay", () => { throw new Error("mail server is down"); });
  const orders = system.server("Order");
  await assert.rejects(orders.create({ product: product.id, quantity: 1, note: "spam" }), status(422, /No spam/));
  const { data } = await orders.create({ product: product.id, quantity: 1 });
  t.mock.method(console, "error", () => {});
  assert.equal((await orders.run(data.id, "pay")).data.status, "paid");
  assert.deepEqual(seen, ["order.create", "order.pay", "product.update"]);
  assert.throws(() => system.on("order.payed", () => {}), /Unknown event/);
});

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

test("sync adds what is new, fills it, and never drops", async (t) => {
  const first = await start(t, "matrix V\nentity Note\n  title text required\n  old text\n");
  await first.server("Note").create({ title: "one", old: "keep" });
  assert.deepEqual((await first.plan()).steps, []);

  const next = defineMatrix("matrix V\nentity Note\n  title text required unique\n  stars integer default:3\n  flow\n    publish: draft -> live\n", first.db);
  const plan = await next.sync();
  assert.ok(plan.notes.some((note) => note.includes("notes.old")));
  const { data } = await next.server("Note").find(1);
  assert.equal(data.stars, 3);
  assert.equal(data.status, "draft");
  assert.deepEqual((await next.plan()).steps, []);
  assert.equal((await first.server("Note").find(1)).data.old, "keep");
});

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function serve(t) {
  const directory = await mkdtemp(join(tmpdir(), "matrix-"));
  const file = join(directory, "shop.matrix");
  await writeFile(file, matrixTemplate("Shop"));
  const db = await connect({ type: "sqlite", file: ":memory:" });
  const app = noderyx({ security: { appKey: "matrix-test-key-that-is-long-enough", rateLimit: false }, environment: "test", debug: false });
  app.get("/login/:id/:role", ({ session, params, text }) => { Object.assign(session, { userId: params.id, role: params.role }); return text("ok"); });
  const system = await loadMatrix(app, file, { db, sync: true, console: "/console" });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.mock.method(console, "error", () => {});
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  const client = () => {
    const jar = new Map();
    return async (method, path, body, { form = false, token = true } = {}) => {
      const csrf = jar.get([...jar.keys()].find((name) => name.includes("csrf")));
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method, redirect: "manual",
        headers: {
          accept: form || path.startsWith("/console") ? "text/html" : "application/json",
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          ...(token && csrf ? { "x-csrf-token": decodeURIComponent(csrf) } : {}),
          ...(body ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" } : {})
        },
        body: body ? (form ? new URLSearchParams(body).toString() : JSON.stringify(body)) : undefined
      });
      for (const cookie of response.headers.getSetCookie()) {
        const [, name, value] = cookie.match(/^([^=]+)=([^;]*)/);
        jar.set(name, value);
      }
      const text = await response.text();
      return { status: response.status, location: response.headers.get("location"), text, json: text.startsWith("{") ? JSON.parse(text) : null };
    };
  };
  return { system, client };
}

test("the API serves a whole order from product to payment", async (t) => {
  const { client } = await serve(t);
  const [boss, customer] = [client(), client()];
  await boss("GET", "/login/1/admin");
  await customer("GET", "/login/10/customer");

  const product = await boss("POST", "/api/products", { name: "Tea", price: 2, stock: 5 });
  assert.equal(product.status, 201);
  assert.equal((await client()("GET", "/api/products")).json.total, 1);

  const order = await customer("POST", "/api/orders", { product: product.json.data.id, quantity: 2 });
  assert.equal(order.json.data.total, 4);
  const path = `/api/orders/${order.json.data.id}`;
  assert.equal((await customer("PATCH", path, { quantity: 3 })).json.data.total, 6);
  assert.deepEqual((await customer("PATCH", path, { quantity: -1 })).json.errors, { quantity: "quantity must be at least 1" });
  assert.equal((await customer("POST", `${path}/pay`)).status, 403);
  assert.equal((await boss("POST", `${path}/pay`)).json.data.status, "paid");
  assert.equal((await client()("GET", path)).status, 401);
  assert.equal((await customer("POST", "/api/orders", { quantity: 1 }, { token: false })).status, 419);
  assert.equal((await boss("GET", "/api/orders?nope=1")).status, 400);
  assert.equal((await boss("DELETE", path)).status, 409);
});

test("the console works with plain forms and escapes what it shows", async (t) => {
  const { system, client } = await serve(t);
  const boss = client();
  assert.equal((await client()("GET", "/console/orders")).status, 401);
  await boss("GET", "/login/1/admin");
  assert.match((await boss("GET", "/console")).text, /Products/);

  const evil = `<script>alert("x")</script> & co`;
  const created = await boss("POST", "/console/products", { name: evil, price: "3", stock: "2" }, { form: true });
  assert.equal(created.status, 303);
  const shown = await boss("GET", created.location);
  assert.equal(shown.status, 200);
  assert.ok(!shown.text.includes("<script>alert"));
  assert.ok(shown.text.includes('value="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co"'));

  const again = await boss("POST", "/console/products", { name: "Typed", price: "-3" }, { form: true });
  assert.equal(again.status, 422);
  assert.match(again.text, /price must be at least 0/);
  assert.match(again.text, /value="Typed"/);

  const order = await boss("POST", "/console/orders", { product: "1", quantity: "1", note: "" }, { form: true });
  const paid = await boss("POST", `${order.location}/pay`, { x: "1" }, { form: true });
  assert.equal(paid.status, 303);
  const page = await boss("GET", order.location);
  assert.match(page.text, /Paid/);
  assert.ok(!page.text.includes("Save changes"), "a locked record offers no form");
  assert.match((await boss("GET", "/console/orders")).text, /Page 1 of 1/);
  assert.equal((await system.server("Product").find(1)).data.stock, 1);
  const unused = await boss("POST", "/console/products", { name: "Gone", price: "1" }, { form: true });
  assert.equal((await boss("POST", `${unused.location}/delete`, { x: "1" }, { form: true })).location, "/console/products");
});

test("SQLite keeps outside queries out of an open transaction", async (t) => {
  const db = await connect({ type: "sqlite", file: ":memory:" });
  t.after(() => db.close());
  await db.query("CREATE TABLE t (n INTEGER)");
  const failing = db.transaction(async (connection) => {
    await connection.query("INSERT INTO t VALUES (?)", [1]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new Error("undo");
  });
  const outside = db.query("INSERT INTO t VALUES (?)", [2]);
  await assert.rejects(failing, /undo/);
  await outside;
  assert.deepEqual((await db.query("SELECT n FROM t")).map((row) => row.n), [2]);
});
