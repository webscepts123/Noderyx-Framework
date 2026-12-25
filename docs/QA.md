# QA checks

Noderyx includes a QA tool for developers, testers, and CI. It is part of the
framework: there is nothing to install, and it does not send anything anywhere.

```powershell
npm run qa                                      # web, plus any app you have set up
npm run qa -- --target=all                      # web, mobile, native, and desktop
npm run qa -- --target=desktop                  # one platform
npm run qa -- --run                             # start the app, build the apps, run the tests
npm run qa -- --fix                             # repair what has one right answer
npm run qa -- --url=http://localhost:3000       # also visit a site that is already running
npm run qa -- --out=qa-results/report.md        # save a report (.md or .json)
npm run qa -- --explain=csrf-exempt             # why a finding matters
npm run qa -- --explain                         # every check
```

Each finding gives the file, the line, what is wrong, and how to fix it. The same
problem in many places is listed once; add `--all` to see every place.

## What is checked

| Area | Examples |
| --- | --- |
| Breaks the app | Views that cannot compile, JavaScript syntax errors, missing imports and exports, controller actions and views that do not exist, incomplete migrations, letter case that only fails on Linux |
| Links and routes | Links and forms with no route, routes that are never reached, missing files under `/public`, values never passed to a view |
| Security | Weak `APP_KEY`, debug mode in production, credentials in code, private files under `public/`, pages exempt from CSRF, values placed inside SQL, scripts and styles the Content-Security-Policy blocks |
| Accessibility and search | Titles, descriptions, headings, labels, alt text, repeated ids, zoom |
| Mobile and desktop | App IDs, first screens, server addresses, CORS for packaged apps, secrets inside the app, desktop window and version settings, elements and inputs without a native widget |
| Seen while running | Failed requests, broken links people followed, slow requests |

Without `--run`, QA reads your code and does not run it, except `noderyx.config.js`,
which it loads for the settings. When a route is computed at runtime or added by an installed
package, QA cannot see it, so link findings become suggestions.

A platform is checked once you have created it (for example with
`noderyx desktop:init`) or when you name it with `--target`.

## Prove that it works: `--run`

`npm run qa -- --run` does what a careful tester would do before a release:

1. Starts `server.js` on a spare port. If it stops, you get the error, file, and line.
2. Opens every page and script it can reach, and names the line behind each failure.
   Pages that fail for the same reason are one finding.
3. Builds the mobile, native, and desktop apps from your settings into a temporary
   folder. This checks the framework's build, not Android Studio, Xcode, or the
   finished app on a device.
4. Runs `npm test`, if the project has tests. Leave it out with `--no-tests`.

The report lists the routes it could not open because they need a real ID or a
sign-in, so you know what is left to test by hand.

The app starts with your own `.env`, so whatever it does at start-up happens for
real, in the database it names. QA does not start it when `NODE_ENV=production`.

## Errors while you type

`npm run dev` checks the project when it starts and after every save. It prints
errors with their file, line, and fix, tells you when they are gone, and is silent
otherwise. Warnings stay in `npm run qa`. Turn it off with `--no-qa`.

## Repairs: `--fix`

`--fix` changes your files, so commit first. It only makes repairs with one right
answer: `required` to `required=""`, the letter case of file names, and a missing
`.env` line in `.gitignore`. The report says how many findings it can repair.

## Results

| Level | Meaning | Exit code |
| --- | --- | --- |
| Error | It is broken, or it is a security problem | 1 |
| Warning | It is probably wrong | 0, or 1 with `--strict` |
| Suggestion | It could be better | 0 |

QA saves each run in `.noderyx/qa/history.json` and tells you what is new and what
was fixed since the last one. `--no-save` turns that off.

`--json` prints machine-readable output for CI and dashboards. Each issue has
`severity`, `code`, `category`, `target`, `file`, `line`, `message`, and `fix`.

## Accept a finding

List codes in `noderyx.config.js`, for the whole project or for one path. The
report still says how many findings are hidden.

```js
qa: {
  ignore: ["meta-description", "input-label:resources/views/admin/"]
}
```

## Problems recorded while the app runs

`npm run dev` and `npm run live` record problems in `.noderyx/qa/runtime.jsonl`,
and the next `npm run qa` reports them:

- requests that failed with a 5xx error or an expired form (419), with the file and line
- broken links that were followed from one of your own pages
- requests that took longer than one second

A failure becomes a suggestion once its file has changed. To start again, delete
`.noderyx/qa/runtime.jsonl`.

The files stay on the machine that wrote them, ignored by git, and hold about 2 MB
at most. They never contain request bodies, query strings, headers, cookies, or
IP addresses. Failed requests are stored by route (`/users/:id`, not `/users/42`),
and email addresses, passwords, tokens, and long numbers are removed from error
messages. That removal is a best effort: an error message that quotes a person's
name still contains it.

Production does not record anything unless you set `QA_COLLECT=true` in `.env`.
Set `QA_COLLECT=false` to stop it during development too.

## Visit the running site

`--url` opens the pages like a signed-out visitor and follows their links. It only
sends GET requests to that address, stops after 100 pages, and skips links that
look like sign-out, delete, or download. Start the app first.

## Check several projects

```powershell
noderyx qa:projects D:/sites D:/clients/shop --out=qa-results/all.md
```

This finds every Noderyx project in those folders (three levels deep) and shows
the result of each, its framework version, and the most common problems across all
of them. It loads each project's `noderyx.config.js`, so only use it on projects you
trust. It writes nothing into the projects.
