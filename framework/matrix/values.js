/**
 * Field types: how each one reads input, and how it is stored. `parse` takes a
 * JSON or form value and returns the stored value, or throws a RangeError whose
 * message completes "<field> ...".
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MONEY_LIMIT = 1e12; // NUMERIC(14, 2)

function fail(message) {
  throw new RangeError(message);
}

function text(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return fail("must be text");
}

function number(value) {
  const parsed = typeof value === "number" ? value
    : typeof value === "string" && /^\s*-?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?\s*$/i.test(value) ? Number(value)
      : NaN;
  return Number.isFinite(parsed) ? parsed : fail("must be a number");
}

function integer(value) {
  const parsed = number(value);
  return Number.isSafeInteger(parsed) ? parsed : fail("must be a whole number");
}

/** Round half away from zero, without binary artefacts such as 1.005 → 1.00. */
export function roundTo(value, places) {
  const digits = Math.min(8, Math.max(0, Math.trunc(places)));
  const size = Math.abs(value);
  if (size >= 1e15) return value; // beyond this a double has no decimals left
  const rounded = Number(`${Math.round(Number(`${size.toFixed(10)}e${digits}`))}e-${digits}`);
  return value < 0 && rounded ? -rounded : rounded;
}

function money(value) {
  const parsed = number(value);
  if (Math.abs(parsed) >= MONEY_LIMIT) fail("is too large");
  return roundTo(parsed, 2);
}

function boolean(value) {
  if ([true, 1, "1", "true", "on", "yes"].includes(value)) return true;
  if ([false, 0, "0", "false", "off", "no"].includes(value)) return false;
  return fail("must be true or false");
}

function date(value) {
  const match = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = match ? new Date(`${value}T00:00:00Z`) : null;
  // The round trip rejects dates such as 2026-02-31, which Date rolls over.
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    fail("must be a date such as 2026-01-31");
  }
  return value;
}

function datetime(value) {
  const readable = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);
  if (!readable) fail("must be a date and time such as 2026-01-31T09:30:00Z");
  date(value.slice(0, 10));
  // Without a zone, JavaScript would use the server's; UTC keeps it stable.
  const parsed = new Date(/(Z|[-+]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`);
  return Number.isNaN(parsed.getTime()) ? fail("must be a valid date and time") : parsed.toISOString();
}

function email(value) {
  const address = text(value).trim();
  return EMAIL.test(address) ? address : fail("must be a valid email address");
}

function url(value) {
  let parsed;
  try { parsed = new URL(text(value)); } catch { fail("must be a valid URL"); }
  // javascript: and data: links are script injection when shown as a link.
  return ["http:", "https:"].includes(parsed.protocol) ? value : fail("must be an http or https address");
}

/**
 * `size` marks types whose min and max measure length instead of value. `max` is
 * the default length; `limit` is how far a file may raise it.
 */
export const TYPES = new Map(Object.entries({
  text: { parse: text, size: true, max: 255, limit: 2000, column: "text" },
  longtext: { parse: text, size: true, max: 65535 / 4 | 0, column: "longtext" },
  email: { parse: email, size: true, max: 255, column: "text" },
  url: { parse: url, size: true, max: 700, column: "text" },
  choice: { parse: text, size: true, max: 64, column: "text" },
  integer: { parse: integer, column: "integer" },
  number: { parse: number, column: "number" },
  money: { parse: money, column: "money" },
  boolean: { parse: boolean, column: "boolean" },
  date: { parse: date, size: true, max: 10, column: "text" },
  datetime: { parse: datetime, size: true, max: 32, column: "text" },
  reference: { parse: (value) => { const id = integer(value); return id > 0 ? id : fail("must be a record id"); }, column: "integer" }
}));

const isEmpty = (value) => value === undefined || value === null || value === "";

/** Read one input value for a field. Empty becomes null. */
export function readValue(field, input) {
  if (isEmpty(input)) return null;
  const type = TYPES.get(field.type);
  const value = type.parse(input);
  if (field.type === "choice" && !field.choices.includes(value)) fail(`must be one of: ${field.choices.join(", ")}`);

  const temporal = field.type === "date" || field.type === "datetime";
  const measure = type.size && !temporal ? value.length : value;
  const unit = type.size && !temporal ? " characters" : "";
  if (!temporal && field.min != null && measure < field.min) fail(`must be at least ${field.min}${unit}`);
  const max = field.max ?? (temporal ? null : type.max);
  if (max != null && measure > max) fail(`must be at most ${max}${unit}`);
  return value;
}

/** Turn a stored value back into its JavaScript type; drivers disagree. */
export function fromStorage(field, value) {
  if (value === null || value === undefined) return null;
  switch (TYPES.get(field.type).column) {
    case "integer": case "number": case "money": return Number(value);
    case "boolean": return value === true || Number(value) === 1;
    default: return String(value);
  }
}
