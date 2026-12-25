import test from "node:test";
import assert from "node:assert/strict";
import { compile } from "../framework/compiler.js";

test("compiles nested Untitled markup and interpolates escaped data", () => {
  const html = compile(`html
  body
    h1.title "Hello {{user.name}}"
    input type="email"`, { user: { name: "<Ada>" } });

  assert.match(html, /<h1 class="title">Hello &lt;Ada&gt;<\/h1>/);
  assert.match(html, /<input type="email">/);
  assert.match(html, /<\/body>/);
});

test("rejects invalid indentation", () => {
  assert.throws(() => compile("html\n   body"), /indentation/);
});

test("renders icons, tables, media, and other standard elements", () => {
  const html = compile(`div
  i class="fa-solid fa-{{icon}}" aria-hidden="true"
  h4 "Prices"
  table
    thead
      tr
        th scope="col" "Plan"
    tbody
      for plan in plans
        tr
          td "{{plan}}"
  details
    summary "More"
    p "Text"
  video controls="" src="/public/demo.mp4"`, { icon: "gem", plans: ["<Pro>"] });

  assert.match(html, /<i class="fa-solid fa-gem" aria-hidden="true"><\/i>/);
  assert.match(html, /<h4>Prices<\/h4>/);
  assert.match(html, /<td>&lt;Pro&gt;<\/td>/);
  assert.match(html, /<summary>More<\/summary>/);
  assert.match(html, /<video controls="" src="\/public\/demo\.mp4"><\/video>/);
});

test("void elements have no closing tag and refuse children", () => {
  for (const tag of ["br", "hr", "wbr", "col", "source", "track", "area"]) {
    assert.equal(compile(tag), `<!doctype html>\n<${tag}>`);
    assert.throws(() => compile(`${tag}\n  span "x"`), /cannot contain child elements/);
  }
});

test("pre adds no whitespace around its children", () => {
  assert.equal(
    compile(`div\n  pre\n    code\n      span "{{code}}"`, { code: "a\n  b" }),
    "<!doctype html>\n<div>\n  <pre><code><span>a\n  b</span></code></pre>\n</div>"
  );
});

test("elements that embed documents or raw content stay unsupported", () => {
  for (const tag of ["iframe", "object", "embed", "base", "style", "svg"]) {
    assert.throws(() => compile(`div\n  ${tag}`), new RegExp(`Line 2: Unsupported HTML tag: ${tag}`));
  }
});

test("placeholders in attributes are escaped exactly once", () => {
  const html = compile(`div
  input value="{{name}}"
  a href="{{link}}" "{{name}}"`, { name: `Tom & "Jerry" <b>'s`, link: "/search?a=1&b=2" });
  assert.ok(html.includes('<input value="Tom &amp; &quot;Jerry&quot; &lt;b&gt;&#039;s">'));
  assert.ok(html.includes('<a href="/search?a=1&amp;b=2">Tom &amp; &quot;Jerry&quot; &lt;b&gt;&#039;s</a>'));
});

test("a placeholder in an attribute cannot add another attribute or element", () => {
  const html = compile('input value="{{value}}"', { value: '" autofocus onfocus="alert(1)"><script>' });
  assert.equal(html, '<!doctype html>\n<input value="&quot; autofocus onfocus=&quot;alert(1)&quot;&gt;&lt;script&gt;">');
});

test("a form whose action comes from data only gets a token when it stays on this site", () => {
  const form = (action) => compile('form method="post" action="{{action}}"', { action, csrfToken: "secret" });
  assert.match(form("/save?a=1&b=2"), /secret/);
  for (const action of ["https://evil.example/", "//evil.example/", "/\\evil.example", "java\nscript:alert(1)"]) {
    assert.doesNotMatch(form(action), /secret/, action);
  }
});
