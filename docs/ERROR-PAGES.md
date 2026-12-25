# Error pages

Noderyx has a built-in page for every error. It uses your site's name and logo,
and it lives inside the framework, so you never edit it. Your own pages live in
your project, and framework updates never change them.

## Create your own

```bash
npx noderyx make:error 404               # one status
npx noderyx make:error 5xx               # every error from 500 to 599
npx noderyx make:error default --layout  # everything else, in your layout
```

Each command writes one file under `resources/views/errors`. Design it like any
other view, with your own stylesheet, header, and footer. See
[layouts](LAYOUTS.md).

## Preview while you design

During development an error opens the debug page, because that is what helps you
fix it. To see what visitors get, open:

```text
http://localhost:3000/__noderyx/errors/404
```

Any status from 400 to 599 works, and the page reloads when you save. The debug
page has a link to it too. This address does not exist in production.

## Variables

| Variable | Example |
| --- | --- |
| `{{status}}` | `404` |
| `{{title}}` | `Page not found` |
| `{{message}}` | `The page you requested could not be found.` |
| `{{label}}` | `Lost in the routes` |
| `{{requestId}}` | the ID in the `X-Request-Id` header, useful in support messages |
| `{{siteName}}`, `{{logo}}` | your site's name and logo |

Variables from `app.share` work here as well. The message of an unexpected error
is never shown to visitors; `{{message}}` is then a general sentence. A message
you write yourself, as in `abort(403, "Admins only")`, is shown.

## Use a view from another folder

```js
app.errorPage(404, "pages/not-found");
app.errorPage({ "4xx": "pages/oops", default: "pages/error" });
```

This is also the way to add your own design in a project that already has copies
of the default pages in `resources/views/errors`: those files can stay as they
are, because `app.errorPage` comes first.

## Which page is shown

For a 404, Noderyx takes the first one that exists:

1. `app.errorPage` for `404`, then `4xx`, then `default`
2. `errors/404`, then `errors/4xx`, then `errors/default` in your views folder
3. the framework's own page

An `errors/500` page also serves other errors from 500 to 599. If your page has
a mistake in it, the mistake is logged and the visitor gets the framework's page.

API requests receive JSON with the same status instead of a page. For a
completely custom response, use `app.onError(handler)`.
