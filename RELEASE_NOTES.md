# Release 1.0.0

- Noderyx is now stable and ready for production.
- Add Noderyx Matrix: one `.matrix` file describes tables, a validated JSON API, access by role and owner, calculated fields, rules, transactional workflows, and an optional back office. New commands: `make:matrix`, `matrix:check`, and `matrix:sync`. See docs/MATRIX.md.
- Add optional layouts. A view can start with `layout "layouts/main" title="Home"` and hold only its own content, while the header and footer live in separate files added with `include`. Variables on those lines reach every connected file, `slot` and `fill` place content, and `app.share` gives a variable to every page. Layouts work on the server and in static, mobile, and native builds. New commands: `make:layout` and `make:view --layout`. Existing views need no changes. See docs/LAYOUTS.md.
- Let projects design their own error pages without editing the framework's. The default page now ships inside the framework and covers every status. `make:error 404`, a file such as `errors/404`, `errors/4xx`, or `errors/default`, or `app.errorPage(404, "pages/not-found")` replaces it. If a custom page fails, visitors get the default page. Preview at `/__noderyx/errors/404` during development. See docs/ERROR-PAGES.md.
- Use the site's own logo. `noderyx logo my-logo.png`, or a `public/logo.png` file, now supplies the browser icon, `/favicon.ico`, installed-app icons, the image for shared links, the organization logo for search engines, and mobile, native, and desktop icons and splash screens. Views can use `{{logo}}` and `{{siteName}}`. See docs/SEO-PERFORMANCE.md.
- Stop adding the default Noderyx icon to pages that declare their own.
- Fix the version range written into new projects, so they install 1.0 and later compatible releases.
- Add SQLite through Node's built-in driver: `--database=sqlite`, `DB_TYPE=sqlite`, and `DB_FILE`.
- Extend `noderyx qa` to routes, controllers, imports, security settings, and mobile, native, and desktop builds. Add `--run`, `--fix`, `--explain`, `--url`, `--out`, and `qa:projects`. See docs/QA.md.
- Report QA errors in the terminal while `npm run dev` is running, and record failed and slow requests locally in `.noderyx/qa`. Turn these off with `--no-qa` and `QA_COLLECT=false`.
- Support standard HTML elements in views, including tables, media, `details`, `h4`–`h6`, and inline text, with native equivalents where they exist.
- Name the line of an unsupported element in template errors.
- Fix placeholders in attributes being escaped twice, which showed `Tom & Jerry` as `Tom &amp; Jerry` in form fields and broke links containing `&`.
- Require mysql2 3.27 or newer, which fixes a SQL injection advisory (GHSA-f763-mv98-7rv9).

## Migration

Projects created with 0.9.0 or earlier stop at versions below 1.0. Run `npm run framework:update` to move them. No code changes are needed. `noderyx qa` checks more than before, so a CI job that runs it, especially with `--strict`, may report problems it previously missed. Findings can be accepted with `qa.ignore` in noderyx.config.js.

Error pages already in `resources/views/errors` keep working. New projects no longer get copies of the default pages. A project's `errors/500` page is no longer used for errors below 500 that have no page of their own; add `errors/4xx` or `errors/default` for those.

## Known limits

- Matrix does not sign users in and does not support MongoDB.
- The optional MongoDB driver stays on version 6, which has a critical advisory (GHSA-qmhq-mh7j-xr7c and others) fixed only in version 8. It is loaded only by projects that use MongoDB.
- The framework has not had an independent security audit. See docs/SECURITY.md.

# Release 0.9.0

- Require Node.js 26 or newer; align Docker images, publishing, and generated desktop workflows with Node.js 26.
- Refresh stale CSRF cookies when sessions expire and add hidden CSRF fields to local POST forms in Noderyx views.
- Give form fields white backgrounds and readable text, and keep checkboxes compact on mobile.
- Add a trading security profile with production HTTPS enforcement, bounded sessions, and stricter request limits.
- Preserve security profile session and rate-limit settings in application configuration.
- Reject expired API credentials and malformed sessions; preserve active rate limits when storage reaches capacity.

## Migration

Node.js 26 or newer is required. Existing projects can select SECURITY_PROFILE=trading and remove old environment overrides to adopt its defaults. Configure HTTPS and secure production cookies. See docs/SECURITY.md for migration details and remaining application-level responsibilities.

## Validation

167 tests passed. Framework QA: zero errors; one warning because the checkout has no local .env file.
