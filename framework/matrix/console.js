import { escapeHtml as e } from "../renderers/html.js";
import { MatrixError } from "./engine.js";

/**
 * A working back office for a matrix: lists, forms, and step buttons. It goes
 * through the same Records as the API, so it can never show or change more
 * than the signed-in user could anyway. Plain forms, no client JavaScript.
 */

const title = (name) => {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return words[0].toUpperCase() + words.slice(1);
};

const INPUTS = { integer: "number", number: "number", money: "number", date: "date", email: "email", url: "url" };

/** The field that best names a record in a list or a dropdown. */
function labelField(entity) {
  return [...entity.fields.values()].find((field) => ["text", "email"].includes(field.type) && !field.hidden && !field.compute)?.name;
}

const labelOf = (entity, record) => record?.[labelField(entity)] ?? `#${record.id}`;

function display(field, value) {
  if (value === null || value === undefined || value === "") return '<span class="cool-muted">—</span>';
  if (field.state) return `<span class="cool-badge">${e(title(value))}</span>`;
  if (field.type === "boolean") return value ? "Yes" : "No";
  if (field.type === "money") return e(value.toFixed(2));
  if (field.type === "datetime") return e(value.slice(0, 16).replace("T", " "));
  const text = String(value);
  return e(text.length > 80 ? `${text.slice(0, 79)}…` : text);
}

function control(field, value, options) {
  const required = field.required ? " required" : "";
  const base = `id="f-${field.name}" name="${field.name}"`;
  const select = (choices) => `<select ${base}${required}>${field.required ? "" : '<option value=""></option>'}${choices
    .map(([key, label]) => `<option value="${e(key)}"${String(value ?? "") === String(key) ? " selected" : ""}>${e(label)}</option>`).join("")}</select>`;

  if (field.type === "reference") return select(options);
  if (field.type === "choice") return select(field.choices.map((choice) => [choice, title(choice)]));
  // The hidden value is what an unticked box sends; a ticked one overrides it.
  if (field.type === "boolean") return `<input type="hidden" name="${field.name}" value="false"><input type="checkbox" ${base} value="true"${[true, "true"].includes(value) ? " checked" : ""}>`;
  if (field.type === "longtext") return `<textarea ${base} rows="5"${required}>\n${e(value ?? "")}</textarea>`;
  const type = INPUTS[field.type] ?? "text";
  const limits = type === "number"
    ? `${field.min != null ? ` min="${field.min}"` : ""}${field.max != null ? ` max="${field.max}"` : ""} step="${{ integer: "1", money: "0.01" }[field.type] ?? "any"}"`
    : field.max ? ` maxlength="${field.max}"` : "";
  return `<input type="${type}" ${base} value="${e(value ?? "")}"${limits}${required}>`;
}

export function registerConsole(app, system, { path, identify }) {
  const entities = [...system.model.entities.values()];
  // A hidden field can be filled in once, but an edit form could only show it
  // empty and would then erase it.
  const writable = (entity, creating) => [...entity.fields.values()].filter((field) => !field.readonly && (creating || !field.hidden));
  const visible = (entity) => [...entity.fields.values()].filter((field) => !field.hidden);

  const page = (context, user, heading, body, status = 200) => {
    const links = entities.filter((entity) => system.records(entity.name, user).scope("read") !== "none")
      .map((entity) => `<a href="${path}/${entity.table}">${e(title(entity.table))}</a>`).join("");
    return context.text(app.finishHead(`<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${e(heading)} — ${e(system.name)}</title><link rel="stylesheet" href="/public/cool.css"></head>
<body><header class="cool-container cool-nav"><a class="cool-brand" href="${path}">${app.brandMark(system.name[0].toUpperCase())}<span>${e(title(system.name))}</span></a><nav class="cool-row" aria-label="Records">${links}</nav></header>
<main class="cool-container cool-stack"><h1>${e(heading)}</h1>${body}</main></body></html>`, context.nonce), status, "text/html; charset=utf-8");
  };

  const redirect = (context, target) => {
    const { response } = context;
    response.writeHead(303, app.finalHeaders(response, { location: target, "cache-control": "no-store" }));
    response.end();
  };

  const form = async (context, records, { action, heading, label, creating = false, values = {}, errors = {} }) => {
    const rows = [];
    for (const field of writable(records.entity, creating)) {
      let options;
      if (field.type === "reference") {
        const target = system.records(field.target, records.user);
        const found = target.scope("read") === "none" ? [] : (await target.list({ limit: 100 })).data;
        // Keep the current choice even when it is older than the newest 100.
        const current = values[field.name];
        if (current && !found.some((record) => String(record.id) === String(current))) {
          await target.find(current).then(({ data }) => found.push(data), () => {});
        }
        options = found.map((record) => [record.id, labelOf(target.entity, record)]);
      }
      const error = errors[field.name] ? `<span role="alert">${e(errors[field.name])}</span>` : "";
      rows.push(`<div class="cool-stack"><label for="f-${field.name}">${e(title(field.name))}${field.required ? " *" : ""}</label>${control(field, values[field.name], options)}${error}</div>`);
    }
    return `<form class="cool-card cool-stack" method="post" action="${action}"><input type="hidden" name="_csrf" value="${e(context.csrfToken)}"><h2>${e(heading)}</h2>${rows.join("")}<div><button class="cool-btn" type="submit">${e(label)}</button></div></form>`;
  };

  const button = (context, action, label, style = "cool-btn cool-btn-small") => `<form method="post" action="${action}"><input type="hidden" name="_csrf" value="${e(context.csrfToken)}"><button class="${style}" type="submit">${e(label)}</button></form>`;
  const alert = (message) => (message ? `<p class="cool-card" role="alert">${e(message)}</p>` : "");

  const included = (entity) => visible(entity).filter((field) => field.type === "reference").map((field) => field.name).join(",");
  const cell = (entity, field, record, references) => {
    const value = record[field.name];
    if (field.type !== "reference" || value == null) return display(field, value);
    const target = references?.[field.name]?.[value];
    const other = system.model.entities.get(field.target);
    return target ? `<a href="${path}/${other.table}/${value}">${e(labelOf(other, target))}</a>` : `#${value}`;
  };

  /** Run a page; an expected refusal becomes a page too. */
  const guarded = (work) => async (context) => {
    const user = system.identify(await identify(context));
    try {
      return await work(context, user);
    } catch (error) {
      if (!(error instanceof MatrixError)) throw error;
      return page(context, user, error.status === 401 ? "Sign in required" : "Not available", alert(error.message), error.status);
    }
  };

  app.get(path, guarded(async (context, user) => {
    const cards = [];
    for (const entity of entities) {
      const records = system.records(entity.name, user);
      if (records.scope("read") === "none") continue;
      const { total } = await records.list({ limit: 1 });
      cards.push(`<a class="cool-card" href="${path}/${entity.table}"><span class="cool-eyebrow">${e(title(entity.table))}</span><h2>${total}</h2></a>`);
    }
    if (!cards.length) throw system.records(entities[0].name, user).refuse("Your account has no access to this system.");
    return page(context, user, title(system.name), `<div class="cool-grid">${cards.join("")}</div>`);
  }));

  for (const entity of entities) {
    const base = `${path}/${entity.table}`;

    const showList = async (context, user, { status = 200, message, values, errors } = {}) => {
      const records = system.records(entity.name, user);
      const { page: requested = 1, search = "" } = context.query;
      const searchable = [...entity.fields.values()].some((field) => field.search);
      const result = await records.list({ page: requested, include: included(entity), ...(searchable && search ? { search } : {}) });
      const columns = visible(entity).filter((field) => field.type !== "longtext").slice(0, 7);
      const rows = result.data.map((record) => `<tr><td><a href="${base}/${record.id}">#${record.id}</a></td>${columns.map((field) => `<td>${cell(entity, field, record, result.included)}</td>`).join("")}</tr>`).join("");
      const pages = Math.max(1, Math.ceil(result.total / result.limit));
      const link = (number, label) => `<a class="cool-btn secondary cool-btn-small" href="${base}?page=${number}${search ? `&amp;search=${encodeURIComponent(search)}` : ""}">${label}</a>`;
      const finder = searchable ? `<form class="cool-row" method="get" action="${base}"><input type="search" name="search" aria-label="Search" placeholder="Search" value="${e(search)}"><button class="cool-btn secondary cool-btn-small" type="submit">Search</button></form>` : "";
      return page(context, user, title(entity.table), `${alert(message)}${finder}
<div class="cool-card cool-table-responsive"><table><thead><tr><th align="left">ID</th>${columns.map((field) => `<th align="left">${e(title(field.name))}</th>`).join("")}</tr></thead><tbody>${rows || `<tr><td colspan="${columns.length + 1}">Nothing here yet.</td></tr>`}</tbody></table></div>
<div class="cool-row">${result.page > 1 ? link(result.page - 1, "Previous") : ""}<span class="cool-muted">Page ${result.page} of ${pages} · ${result.total} total</span>${result.page < pages ? link(result.page + 1, "Next") : ""}</div>
${records.can("create") ? await form(context, records, { action: base, creating: true, heading: `New ${title(entity.name).toLowerCase()}`, label: "Create", values: values ?? Object.fromEntries(writable(entity, true).map((field) => [field.name, field.default])), errors }) : ""}`, status);
    };

    const showRecord = async (context, user, { status = 200, message, values, errors } = {}) => {
      const records = system.records(entity.name, user);
      const { data, actions, included: references } = await records.find(context.params.id, { include: included(entity) });
      const here = `${base}/${data.id}`;
      // Ownership decides which forms to offer, but is hidden from most users.
      const { data: stored } = await system.server(entity.name).find(data.id);
      const editable = records.can("update", stored) && !records.isLocked(stored);
      const removable = records.can("delete", stored) && !records.isLocked(stored);
      const facts = visible(entity).map((field) => `<tr><th align="left">${e(title(field.name))}</th><td>${cell(entity, field, data, references)}</td></tr>`).join("");
      return page(context, user, `${title(entity.name)} ${labelOf(entity, data)}`, `${alert(message)}
<div class="cool-card cool-table-responsive"><table><tbody>${facts}</tbody></table></div>
<div class="cool-row">${actions.map((action) => button(context, `${here}/${action}`, title(action))).join("")}</div>
${editable ? await form(context, records, { action: here, heading: `Edit ${title(entity.name).toLowerCase()}`, label: "Save changes", values: values ?? data, errors }) : ""}
${removable ? `<details><summary>Delete</summary>${button(context, `${here}/delete`, "Delete permanently")}</details>` : ""}
<p><a href="${base}">Back to ${e(title(entity.table).toLowerCase())}</a></p>`, status);
    };

    /** Submit a form, or show it again with what was typed and what is wrong. */
    const submit = (work, target, again) => guarded(async (context, user) => {
      try {
        const result = await work(system.records(entity.name, user), context);
        return redirect(context, target(result));
      } catch (error) {
        if (!(error instanceof MatrixError) || ![409, 422].includes(error.status)) throw error;
        const typed = again.values && context.body && typeof context.body === "object" ? { values: context.body } : {};
        return again.show(context, user, { status: error.status, message: error.message, errors: error.errors, ...typed });
      }
    });
    const record = ({ data }) => `${base}/${data.id}`;

    app.get(base, guarded(showList));
    app.post(base, submit((records, { body }) => records.create(body), record, { show: showList, values: true }));
    app.get(`${base}/:id`, guarded(showRecord));
    app.post(`${base}/:id`, submit((records, { params, body }) => records.update(params.id, body), record, { show: showRecord, values: true }));
    app.post(`${base}/:id/delete`, submit((records, { params }) => records.delete(params.id), () => base, { show: showRecord }));
    app.post(`${base}/:id/:action`, submit((records, { params }) => records.run(params.id, params.action), record, { show: showRecord }));
  }
}
