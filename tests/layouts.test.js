import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildCpanel, buildNative, clearCompilerCache, compile, compileFile, loadTemplate, noderyx, renderNative } from "../framework/index.js";
import { compileMobilePages, mobileOptions } from "../framework/mobile.js";
import { inspectProject } from "../framework/qa.js";

const CLI = resolve("framework/cli.js");

const SITE = {
  "layouts/main": `html lang="en"
  head
    meta name="viewport" content="width=device-width, initial-scale=1"
    meta name="description" content="A site"
    title "{{title}} | {{siteName}}"
    slot head
  body
    include "partials/header" label="Menu"
    main
      slot
    include "partials/footer"`,
  "partials/header": `header
  nav aria-label="{{label}}"
    if active == "home"
      a href="/" aria-current="page" "Home"
    else
      a href="/" "Home"`,
  "partials/footer": `footer
  p "{{siteName}}"`,
  home: `layout "layouts/main" title="Welcome" active="home"
h1 "{{title}}, {{user.name}}"`,
  about: `layout "layouts/main" title="About"
h1 "{{title}}"
fill head
  link rel="canonical" href="/about"`
};

async function views(t, files, folder = "") {
  const root = await mkdtemp(join(tmpdir(), "noderyx-layout-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  for (const [name, source] of Object.entries(files)) {
    const file = join(root, folder, `${name}.noderframe`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  }
  return join(root, folder);
}

const render = (root, name, data) => compileFile(join(root, `${name}.noderframe`), data, { root });

test("a page is placed in its layout with a separate header and footer", async (t) => {
  const root = await views(t, SITE);
  const html = await render(root, "home", { siteName: "Shop", user: { name: "<Ada>" } });
  assert.match(html, /<title>Welcome \| Shop<\/title>/);
  assert.match(html, /<nav aria-label="Menu">\s*<a href="\/" aria-current="page">Home<\/a>/);
  assert.match(html, /<main>\s*<h1>Welcome, &lt;Ada&gt;<\/h1>\s*<\/main>\s*<footer>\s*<p>Shop<\/p>/);
  assert.equal(html.match(/<html/g).length, 1);

  const about = await render(root, "about", { siteName: "Shop" });
  assert.match(about, /<link rel="canonical" href="\/about">\s*<\/head>/);
  assert.doesNotMatch(about, /aria-current/);
});

test("views without a layout compile exactly as before", async (t) => {
  const source = `html\n  head\n    title "Plain"\n  body\n    header "Mine"\n    p "{{text}}"`;
  const root = await views(t, { plain: source });
  assert.equal(await render(root, "plain", { text: "a & b" }), compile(source, { text: "a & b" }));
});

test("layout and include variables keep objects, and lists reach the shared files", async (t) => {
  const root = await views(t, {
    base: `html\n  body\n    include "menu" items="{{links}}"\n    slot`,
    menu: `ul\n  for item in items\n    include "entry" entry="{{item}}"`,
    entry: `li "{{entry.label}} {{item.label}}"`,
    page: `layout "base" links="{{nav}}"\np "x"`
  });
  const html = await render(root, "page", { nav: [{ label: "A" }, { label: "B" }] });
  assert.match(html, /<li>A A<\/li>\s*<li>B B<\/li>/);
});

test("a layout can sit inside another, and each file keeps its own variables", async (t) => {
  const root = await views(t, {
    base: `html\n  head\n    title "{{title}}"\n  body\n    slot\n    aside\n      slot side\n        p "Default side"`,
    blog: `layout "base" title="{{title}} - Blog"\narticle\n  slot\nfill side\n  slot side\n    p "Blog side"`,
    post: `layout "blog" title="Post"\nh1 "{{title}}"`,
    other: `layout "blog" title="Other"\nh1 "{{title}}"\nfill side\n  p "Mine: {{title}}"`,
    direct: `layout "base" title="Direct"\np "x"`
  });
  const post = await render(root, "post");
  assert.match(post, /<title>Post - Blog<\/title>/);
  assert.match(post, /<article>\s*<h1>Post<\/h1>\s*<\/article>/);
  assert.match(post, /Blog side/);
  assert.match(await render(root, "other"), /<aside>\s*<p>Mine: Other<\/p>/);
  assert.match(await render(root, "direct"), /Default side/);
});

test("components can be shared through an included file", async (t) => {
  const root = await views(t, {
    base: `html\n  body\n    include "cards"\n    slot`,
    cards: `component Card(text)\n  p.card "{{text}}"`,
    page: `layout "base"\nCard text="One"`,
    clash: `layout "base"\ncomponent Card(text)\n  b "{{text}}"\nCard text="Two"`
  });
  assert.match(await render(root, "page"), /<p class="card">One<\/p>/);
  await assert.rejects(render(root, "clash"), { message: /^Line 1 of cards\.noderframe: component Card is already defined in clash\.noderframe/ });
});

test("mistakes name the file and line", async (t) => {
  const root = await views(t, {
    base: `html\n  body\n    slot\n    slot extra`,
    noslot: `html\n  body\n    p "x"`,
    missing: `layout "nope"\np "x"`,
    outside: `layout "../secret"\np "x"`,
    typo: `layout "base"\nfill extar\n  p "x"`,
    nowhere: `layout "noslot"\np "x"`,
    document: `layout "base"\nhtml\n  body`,
    late: `p "x"\nlayout "base"`,
    nested: `layout "base"\n  p "x"`,
    loop: `div\n  include "loop"`,
    uses: `layout "base"\ninclude "broken"`,
    broken: `div\n  p "ok"\n  if a b`,
    tag: `layout "base"\ninclude "iframe"`,
    iframe: `div\n  iframe src="/x"`
  });
  const expected = {
    missing: /^Line 1: layout not found: nope\.noderframe$/,
    outside: /^Line 1: layout takes the name of a file in the views folder/,
    typo: /^Line 2: base\.noderframe has no slot named extar; it has: extra$/,
    nowhere: /^Line 2: noslot\.noderframe has no slot/,
    document: /^Line 2: html comes from the layout/,
    late: /^Line 2: layout must be the first line/,
    nested: /^Line 2: nothing can be indented under layout/,
    loop: /^Line 2: include goes in a circle: loop\.noderframe > loop\.noderframe$/,
    uses: /^Line 3 of broken\.noderframe: could not read condition/,
    tag: /^Line 2 of iframe\.noderframe: Unsupported HTML tag: iframe$/
  };
  for (const [name, message] of Object.entries(expected)) await assert.rejects(render(root, name), { message }, name);
  assert.throws(() => compile(`layout "base"`), /needs the other view files/);
});

test("editing a header refreshes every page that uses it", async (t) => {
  const root = await views(t, SITE);
  assert.match(await render(root, "home", { siteName: "Before" }), /<footer>/);
  const footer = join(root, "partials/footer.noderframe");
  await writeFile(footer, `footer\n  p "Changed"`);
  await utimes(footer, new Date(), new Date(Date.now() + 5000));
  assert.match(await render(root, "home"), /Changed/);
});

test("app.share gives variables to every page and to error pages", async (t) => {
  const root = await views(t, {
    ...SITE,
    "partials/footer": `footer\n  for link in menu\n    a href="{{link.href}}" "{{link.label}}"\n  p "{{path}} {{fragile}}"`,
    "errors/404": `layout "layouts/main"\nh1 "{{title}}"`
  });
  const app = noderyx({ views: root, security: { appKey: "x".repeat(40), rateLimit: false, exposeErrors: false } });
  app.share("menu", [{ href: "/help", label: "Help" }]);
  app.share({
    path: ({ request }) => request.url,
    fragile: ({ params }) => { if (!Object.hasOwn(params, "id")) throw new Error("no id"); return params.id; }
  });
  assert.throws(() => app.share("bad name", 1), /letters, numbers/);
  app.get("/show/:id", ({ render: send }) => send("home", { user: { name: "Ada" } }));
  app.get("/own/:id", ({ render: send }) => send("home", { menu: [] }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  const get = (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { accept: "text/html" } });

  const page = await (await get("/show/7")).text();
  assert.match(page, /<a href="\/help">Help<\/a>\s*<p>\/show\/7 7<\/p>/);
  assert.doesNotMatch(await (await get("/own/7")).text(), /Help/);

  const logged = t.mock.method(console, "error", () => {});
  const missing = await get("/missing");
  assert.equal(missing.status, 404);
  const body = await missing.text();
  assert.match(body, /Help<\/a>\s*<p>\/missing\s*<\/p>/);
  assert.match(body, /<title>Page not found \| /);
  assert.ok(logged.mock.calls.some((call) => /Shared variable fragile/.test(call.arguments[0])));
});

test("static, mobile, and native builds use layouts without publishing them as pages", async (t) => {
  const folder = await views(t, SITE, "resources/views");
  const root = resolve(folder, "../..");
  execFileSync(process.execPath, [CLI, "build", folder, join(root, "generated")], { cwd: root });
  assert.match(await readFile(join(root, "generated/about.html"), "utf8"), /<header>/);
  assert.ok(!existsSync(join(root, "generated/layouts")) && !existsSync(join(root, "generated/partials")));

  const site = await buildCpanel({ root, mode: "static", out: join(root, "static") });
  assert.ok(site.files.includes("about.html"));
  assert.ok(!site.files.some((file) => /layouts|partials/.test(file)));

  const { routes, pages } = await compileMobilePages(mobileOptions({ mobile: { views: folder, entry: "home" } }));
  assert.deepEqual([...routes].sort(), ["about", "home"]);
  assert.match(JSON.stringify(pages.get("home")), /aria-current/);

  const native = await buildNative({ native: { views: folder, out: join(root, "native"), entry: "home" } }, {}, () => {});
  assert.deepEqual(native.screens.map((screen) => screen.route).sort(), ["about", "home"]);
});

test("native screens evaluate layout variables in the right scope", async (t) => {
  const root = await views(t, {
    base: `html\n  head\n    title "{{title}} | {{siteName}}"\n  body\n    include "top" label="{{title}}"\n    for title in names\n      slot`,
    top: `component Name(text)\n  p "{{text}} {{label}}"\nName text="hi"`,
    page: `layout "base" title="{{heading}}"\nh1 "{{title}}"`
  });
  const { tree } = await loadTemplate(join(root, "page.noderframe"), { root });
  const { source } = renderNative(tree, { route: "page" });
  const titleSource = source.match(/export const title = (.*);/)[1];
  const read = (data, path) => path.split(".").reduce((value, key) => value?.[key], data);
  const title = new Function("read", "value", `return ${titleSource}`)(read, read);
  assert.equal(title({ heading: "Home", siteName: "Shop" }), "Home | Shop");

  // The page's own {{title}} is the page's, not the loop variable around the slot.
  assert.match(source, /\(\(data, \$page0 = data\) => \(<>/);
  assert.match(source, /<Text style=\{s\.h1\}>\{`\$\{value\(data, "title"\)\}`\}<\/Text>\s*<\/>\)\)\(\$page0\)\}/);
  assert.match(source, /import \{[^}]*\bread\b[^}]*\} from "\.\/runtime"/);
});

test("QA judges pages with their layout and names the shared file", async (t) => {
  const folder = await views(t, {
    ...SITE,
    "partials/footer": `footer\n  img src="/public/x.png"\n  p "{{motto}} {{tagline}}"`,
    broken: `layout "layouts/gone"\nh1 "x"`
  }, "resources/views");
  const root = resolve(folder, "../..");
  await mkdir(join(root, "public"));
  await writeFile(join(root, "public/cool.css"), "");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "x", type: "module" }));
  await writeFile(join(root, "noderyx.config.js"), "export default {};");
  await writeFile(join(root, "server.js"), `
app.share("tagline", "Hi");
app.get("/", ({ render }) => render("home", { user: 1 }));
app.get("/about", ({ render }) => render("about", {}));
`);
  const { issues } = await inspectProject({}, { root, target: "web", syntax: false });
  const about = (code) => issues.filter((issue) => issue.code === code);

  assert.deepEqual(about("missing-layout").map(({ file, line }) => [file, line]), [["resources/views/broken.noderframe", 1]]);
  assert.deepEqual(about("image-alt").map(({ file, line }) => [file, line]), [["resources/views/partials/footer.noderframe", 2]]);
  const motto = about("undefined-data");
  assert.deepEqual(motto.map(({ file }) => file).sort(), ["resources/views/about.noderframe", "resources/views/home.noderframe"]);
  assert.match(motto[0].message, /partials\/footer\.noderframe uses \{\{motto\}\}/);
  for (const code of ["viewport", "page-title", "page-heading", "view-link", "template-syntax"]) assert.deepEqual(about(code), [], code);
});

test("make:layout writes separate files and make:view --layout uses them", async (t) => {
  const folder = await views(t, { keep: `p "x"` }, "resources/views");
  const root = resolve(folder, "../..");
  const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", stdio: "pipe" });
  assert.throws(() => cli("make:view", "about", "--layout"), /make:layout main/);
  cli("make:layout");
  await writeFile(join(folder, "partials/header.noderframe"), `header "Mine"`);
  assert.match(cli("make:layout", "shop"), /Kept .*header/);
  assert.equal(await readFile(join(folder, "partials/header.noderframe"), "utf8"), `header "Mine"`);
  cli("make:view", "about", "--layout");
  cli("make:view", "team", "--layout=shop");
  cli("make:view", "plain");
  clearCompilerCache();
  for (const name of ["about", "team"]) {
    const html = await render(folder, name, { siteName: "Shop" });
    assert.match(html, new RegExp(`<title>${name} \\| Shop</title>`));
    assert.match(html, /<header>Mine<\/header>/);
    assert.match(html, /<footer/);
  }
  assert.match(await readFile(join(folder, "plain.noderframe"), "utf8"), /^html/);
});
