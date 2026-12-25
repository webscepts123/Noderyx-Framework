# Layouts, header, and footer

Layouts are optional. A view that is a whole document (`html`, `head`, `body`)
works as it always has. Use a layout when several pages share the same header
and footer and you want each of those in one file.

## Start

```bash
npx noderyx make:layout              # the layout, header, and footer
npx noderyx make:view about --layout # a page that uses them
```

```text
resources/views/
  layouts/main.noderframe      the document around every page
  partials/header.noderframe   the header
  partials/footer.noderframe   the footer
  about.noderframe             a page: only its own content
```

`make:layout` never replaces a header or footer you already have. For a second
layout, run `make:layout shop` and `make:view cart --layout=shop`.

## The page

```text
layout "layouts/main" title="About" active="about"

h1 "{{title}}"
p "Who we are."
```

`layout` is the first line. The content that follows starts at the left edge.

## The layout

```text
html lang="en"
  head
    meta name="viewport" content="width=device-width, initial-scale=1"
    title "{{title}} | {{siteName}}"
    link rel="stylesheet" href="/public/cool.css"
    slot head
  body
    include "partials/header"
    main
      slot
    include "partials/footer"
```

`slot` is where the page's content goes. `include` puts another file in place.
Names start from the views folder and need no `.noderframe`.

## Variables that connect the files

There are three ways to give the header, footer, and layout a value.

| Where you write it | Who can use it |
| --- | --- |
| `layout "layouts/main" title="About"` | the layout, everything it includes, and the page |
| `include "partials/header" label="Menu"` | that included file only |
| `app.share("menu", [...])` | every page of the site |

The names are yours to choose, using letters, numbers, and underscores. Data
passed to `render()` is available everywhere too. When the same name is set in
more than one place, the `layout` or `include` line wins, then `render()`, then
`app.share`.

A value that is exactly one placeholder passes the value itself, so lists and
objects work:

```text
layout "layouts/main" title="{{post.title}}" author="{{post.author}}"
```

### Mark the current page

The page says which one it is, and the header compares:

```text
if active == "about"
  a href="/about" aria-current="page" "About"
else
  a href="/about" "About"
```

### A menu for every page

```js
app.share("menu", [
  { label: "Home", href: "/" },
  { label: "About", href: "/about" }
]);

// A function runs for each page, with the request.
app.share("user", ({ session }) => session.user);
```

```text
for link in menu
  a href="{{link.href}}" "{{link.label}}"
if user
  span "{{user.name}}"
```

Use a function for anything about the visitor. A plain value is the same for
everyone. Functions run on error pages too; if one fails there, the page is
still shown without that variable.

## More than one slot

A named slot takes extra content from a page. Lines under a slot are shown when
the page leaves it empty.

```text
aside
  slot sidebar
    p "Nothing here yet."
```

```text
layout "layouts/main" title="Blog"
h1 "Blog"

fill sidebar
  a href="/feed" "Subscribe"
fill head
  link rel="canonical" href="https://example.com/blog"
```

## A layout inside a layout

A layout may start with `layout` as well, for example a blog layout inside the
main one. Each file keeps its own variables: `title` in the page stays the
page's title even when the blog layout passes a longer one on.

```text
layout "layouts/main" title="{{title}} - Blog"
article
  slot
```

## Shared components

Components defined in an included file can be used by the whole page. Put
`include "partials/cards"` in the layout to share them. Two files cannot define
a component with the same name.

## Builds and checks

- Layouts and included files are parts, not pages. A file is a part when another
  view names it or when it has a `slot`. `npm run build`, static cPanel sites,
  and mobile and native apps join them into the pages and do not publish them
  separately.
- Values from `app.share` come from the running server. Static and native
  builds have no server. For mobile apps, set the same names in `mobile.data`.
- `noderyx qa` checks each page together with its layout, reports a problem in
  the file it belongs to, and tells you when a page leaves out a variable its
  layout uses. Wrap optional variables in `if` to say they may be missing.
- While you develop, editing a header refreshes every page that uses it.
