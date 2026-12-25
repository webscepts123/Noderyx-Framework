# Noderyx Matrix

Matrix is a second way to write a Noderyx backend. Instead of writing a
migration, a model, a controller, validation, and permission checks for each
feature, you describe the system once in a `.matrix` file. Noderyx runs it:

- database tables, on MySQL, PostgreSQL, or SQLite
- a JSON API with validation, filters, search, sorting, and paging
- access control, by role and by who owns the record
- calculated fields and business rules
- workflows whose steps are all-or-nothing transactions
- an optional back office with lists, forms, and buttons

Nothing is generated into your project. The file is the source, and ordinary
routes, controllers, and models keep working next to it.

## Quick start

```bash
npx noderyx-framework@latest new shop --database=sqlite
cd shop
npx noderyx make:matrix Shop      # writes resources/matrix/shop.matrix
npx noderyx matrix:sync           # creates its tables
```

Then in `server.js`, after `const app = noderyx(...)`:

```js
import { connect, loadMatrix } from "noderyx-framework";

const db = await connect(config.database);
const shop = await loadMatrix(app, "resources/matrix/shop.matrix", { db, console: "/console" });
```

`npm run dev` now serves `/api/products`, `/api/orders`, and `/console`.
Visitors can read products. Everything else needs a [signed-in user](#who-is-asking).

## A complete example

```text
matrix Shop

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
```

Indent with two spaces. `//` starts a comment. Mistakes stop the app from
starting and name the file and line; `noderyx matrix:check` finds them without
starting it.

## Fields

`name type options`. The table is the plural of the entity (`OrderItem` →
`order_items`); choose another with `entity Person as people`.

| Type | Holds |
| --- | --- |
| `text` | up to 255 characters, or `max:` up to 2000 |
| `longtext` | up to 16,383 characters |
| `integer`, `number` | whole and decimal numbers |
| `money` | two decimals, rounded half up |
| `boolean` | true or false |
| `date`, `datetime` | `2026-01-31`, `2026-01-31T09:30:00Z` (stored in UTC) |
| `email`, `url` | checked addresses; `url` allows only http and https |
| `choice:low,medium,high` | one of the listed values |
| `-> Product` | a reference to another record |

| Option | Meaning |
| --- | --- |
| `required` | cannot be empty |
| `unique` | no two records share a value |
| `min:` `max:` | limits a number's value or a text's length |
| `default:` | used when nothing is given; quote text with spaces |
| `search` | included in `?search=` |
| `readonly` | the API cannot set it; flows and server code can |
| `hidden` | the API can set it but never returns it |

Every record also has `id`, `created_at`, `updated_at`, and `owner_id` (the user
who created it).

### Calculated fields

```text
total money = quantity * product.price
```

A calculated field is stored, and recalculated when a field **of its own record**
changes. A price change therefore does not rewrite existing orders. Choosing
another product or quantity does recalculate the total.

## Rules

```text
rule quantity <= product.stock "There is not enough stock"
```

A rule must hold when a record is created, and again when a field it uses
changes. Expressions have `+ - * / %`, `== != < <= > >=`, `and or not`,
parentheses, and `round floor ceil abs min max len lower upper coalesce today
now`. They can read the record's fields and one step into a reference
(`product.price`).

Arithmetic with an empty value gives an empty value, and comparing sizes with one
is false, so a rule on an optional field needs to allow for it:
`rule discount == null or discount < total`.

## Flows

```text
flow status
  pay: pending -> paid by staff when total > 0 "Nothing to pay"
    product.stock -= quantity
```

A flow adds a field (`status` here) that only its steps can change. New records
start in the first state listed. Each step names:

- the states it starts from (`pending, review -> paid` for several) and ends in
- `by`: roles, or `owner` for whoever created the record. Without `by`, anyone
  who may update the record
- `when`: an optional condition, which may also use `user.id` and `user.role`
- indented effects: `=`, `+=`, or `-=` on the record or on one it refers to

A step is one transaction with the records locked. If stock would drop below its
`min:0`, nothing changes and the caller gets an error, even when many requests
arrive at once. Effects apply whatever the user's own access to the other record:
staff who cannot edit products can still take a payment that lowers stock.

`locked:` lists states in which a record can no longer be edited or deleted.

## Access

The access table is a grid of roles and actions. **Anything not granted is
refused**, and an entity without a table is only reachable from server code.

- `all` or `yes`: every record
- `own`: records the user created
- `-`: none

`guest` is anyone who is not signed in. Signed-in users can always do what a
guest can. A record outside someone's reach answers 404, the same as one that
does not exist.

### Who is asking

Matrix does not sign users in. By default it reads the session your login route
sets:

```js
session.userId = user.id;
session.role = user.role; // must be one of the file's roles
```

Or decide it yourself:

```js
await loadMatrix(app, file, { db, user: (context) => ({ id: "42", role: "staff" }) });
```

Never take the role from the request body or a header the client controls.

## API

| Request | Does |
| --- | --- |
| `GET /api/orders` | list |
| `POST /api/orders` | create |
| `GET /api/orders/5` | read one, with the `actions` this user can take |
| `PATCH /api/orders/5` | change some fields |
| `DELETE /api/orders/5` | delete, unless other records refer to it |
| `POST /api/orders/5/pay` | take a step |

Lists accept `?page=2&limit=50` (at most 100), `?sort=-total,id`, `?search=tea`,
and filters: `?status=paid`, `?total.gte=10` (`eq ne gt gte lt lte`). An empty
value (`?note=`) finds empty fields. Unknown filters are an error rather than
ignored. `?include=product` adds the referenced records under `included`.

Problems come back as `{ "error": "...", "errors": { "quantity": "..." } }`:
401 not signed in, 403 not allowed, 404 not found, 409 wrong state or still in
use, 422 invalid.

Writes are covered by the framework's CSRF protection. Browser code sends the
token as `x-csrf-token`; see [security](SECURITY.md).

## Server code

```js
const orders = shop.as({ id: 7, role: "staff" }, "Order"); // access rules apply
await orders.list({ status: "pending" });
await orders.run(5, "pay");

const products = shop.server("Product"); // no access rules; data rules still apply
await products.create({ name: "Tea", price: 2.5, stock: 10 });
```

Both have `list`, `find`, `create`, `update`, `delete`, and `run`. Never build
`shop.server()` calls from an unchecked request.

For what the language cannot express, add a hook:

```js
// Inside the transaction. reject() cancels everything.
shop.before("order.pay", async ({ record, user, reject }) => {
  if (!(await gateway.charge(record.total))) reject("The card was declined");
});

// After it is saved. An error here is logged and changes nothing.
shop.on("order.pay", async ({ record }) => sendReceipt(record));
```

Events are `entity.create`, `entity.update`, `entity.delete`, and
`entity.<step>`; `"*"` hears them all. A `before` hook must do its own SQL with
the `query` it is given, in the driver's own placeholder style, not with `db`.
It holds locks and may run again after a database deadlock, so keep it quick and
give outside calls such as payments an idempotency key.

## Changing a system

Edit the file and run `noderyx matrix:sync` (`--dry-run` prints the SQL). It adds
tables, columns, and indexes, and fills new columns with their default. It
**never** drops, renames, or converts anything; use a
[migration](BACKEND.md) for that. `loadMatrix(..., { sync: true })` does the same
at startup, which suits development.

## Options

| `loadMatrix` option | Default | |
| --- | --- | --- |
| `db` | required | from `connect()` |
| `prefix` | `"/api"` | where the API lives; `false` for none |
| `console` | off | path for the back office, such as `"/console"` |
| `sync` | `false` | create missing tables and columns at startup |
| `user` | the session | `(context) => ({ id, role })` or `{ id, roles }` |

## Limits

- MongoDB is not supported; steps depend on SQL transactions.
- Expressions follow one reference, and there are no totals over many records
  (such as the sum of an order's lines). Use a hook or a normal route.
- SQLite allows one writer at a time. It suits development and small sites.
