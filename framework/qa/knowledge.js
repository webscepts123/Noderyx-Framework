/**
 * What each QA code means and why it matters. `noderyx qa --explain=<code>`
 * prints an entry, so a report can stay short.
 */
const entry = (category, title, why, example = null, docs = null) => Object.freeze({ category, title, why, example, docs });

export const QA_KNOWLEDGE = Object.freeze({
  // Things that stop a page or the whole application
  "missing-file": entry("Breaks the app", "A required file is missing", "The framework loads this file when it starts or on every page."),
  "missing-views": entry("Breaks the app", "No views were found", "Pages and screens are compiled from .noderframe files in this folder.", null, "docs/INSTALLATION.md"),
  "template-syntax": entry("Breaks the app", "The view cannot be read", "The compiler needs two spaces per level and never skips a level. A view it cannot read fails with a 500.", "main\n  h1 \"Title\"\n  p \"Text\""),
  "missing-layout": entry("Breaks the app", "Layout or included file does not exist", "Names start from the views folder, so layouts/main is resources/views/layouts/main.noderframe.", "layout \"layouts/main\" title=\"Home\"\ninclude \"partials/header\"", "docs/LAYOUTS.md"),
  "html-unsupported": entry("Breaks the app", "Element is not supported on the web", "The renderer refuses elements outside its allowlist, so the page fails when that part renders, even inside a rarely used if."),
  "void-children": entry("Breaks the app", "Element cannot hold other elements", "Elements such as img, input, and br have no closing tag, so nothing can be nested in them.", "label \"Email\"\n  input name=\"email\""),
  "unknown-component": entry("Breaks the app", "Component is not defined", "A capitalised name is a component, and components are defined in the view that uses them.", "component Card(title)\n  article\n    h2 \"{{title}}\"\nCard title=\"Hello\""),
  "component-recursion": entry("Breaks the app", "Component renders itself", "The renderer stops a component that would never finish."),
  "javascript-syntax": entry("Breaks the app", "JavaScript cannot be parsed", "Node.js refuses the file, and every file that imports it."),
  "missing-import": entry("Breaks the app", "Imported file does not exist", "The app stops with ERR_MODULE_NOT_FOUND when it starts."),
  "missing-export": entry("Breaks the app", "Imported name does not exist", "JavaScript modules check names before running, so the whole app fails to start."),
  "missing-dependency": entry("Breaks the app", "Package is not in package.json", "It may be installed on this computer by accident. A clean install on the server does not have it."),
  "controller-action": entry("Breaks the app", "Controller has no such action", "The route is registered, but every request to it fails with a 500."),
  "missing-view": entry("Breaks the app", "Rendered view does not exist", "render() throws \"View not found\" and the visitor sees a 500."),
  "filename-case": entry("Breaks the app", "Letter case does not match the file", "Windows and macOS ignore letter case. Linux servers do not, so this only breaks after deployment."),
  "migration-exports": entry("Breaks the app", "Migration is incomplete", "Every migration needs up and down so it can be applied and rolled back.", "export async function up(db) {}\nexport async function down(db) {}"),

  // Links and routes
  "view-link": entry("Links and routes", "Link goes nowhere", "Visitors get a 404. QA compares links with the routes in your code and the files in your views folder."),
  "form-route": entry("Links and routes", "Form has no matching route", "Submitting the form ends in a 404 or 405.", "app.post(\"/contact\", ContactController.handle(\"send\"));"),
  "duplicate-route": entry("Links and routes", "Route is registered twice", "The first match answers, so the second handler is dead code."),
  "shadowed-route": entry("Links and routes", "Route is never reached", "Routes are tried in order and a :parameter matches any text.", "app.get(\"/posts/new\", ...);   // first\napp.get(\"/posts/:id\", ...);"),
  "missing-asset": entry("Links and routes", "File under /public does not exist", "The browser gets a 404, so a style, script, or picture is missing."),
  "undefined-data": entry("Links and routes", "Value is never passed to the view", "A placeholder without a value shows nothing, with no error.", "return this.render(\"home\", { siteName: \"My site\" });"),
  "placeholder-syntax": entry("Links and routes", "Placeholder is not a plain name", "Views show values and do not calculate. Anything else inside {{ }} is printed to visitors as written."),
  "boolean-attribute": entry("Links and routes", "Attribute is printed as text", "Views read name=value as an attribute and any other word as text.", "input name=\"email\" required=\"\""),

  // Security
  "environment": entry("Security", "There is no .env file", "Keys and per-machine settings belong in .env, outside git."),
  "app-key": entry("Security", "APP_KEY is missing or short", "Sessions, cookies, and CSRF tokens are signed with it.", "npx noderyx spark:key", "docs/SECURITY.md"),
  "production-debug": entry("Security", "Debug mode is on in production", "Error pages then include source code and file paths.", null, "docs/SECURITY.md"),
  "insecure-session": entry("Security", "Session cookie is not HTTPS-only", "Someone on the same network could copy a session.", null, "docs/SECURITY.md"),
  "cors-any": entry("Security", "Every website may call the API", "CORS should name the sites and apps that need access.", null, "docs/SECURITY.md"),
  "env-not-ignored": entry("Security", ".env can be committed", "Once pushed, keys stay in git history even after the file is deleted."),
  "env-undocumented": entry("Security", "Setting is missing from .env.example", "The next developer, or your server, will not know the setting exists."),
  "hardcoded-secret": entry("Security", "A credential is in the code", "Everyone with the code can use it, and a file under public/ gives it to everyone."),
  "exposed-file": entry("Security", "Private file is public", "Every file under public/ can be downloaded by its address."),
  "password-in-url": entry("Security", "Password is sent in the address", "GET forms put every field in the URL."),
  "form-csrf": entry("Security", "Form is missing its CSRF token", "Noderyx adds the token to local POST forms, except when a button changes the destination.", null, "docs/SECURITY.md"),
  "csrf-disabled": entry("Security", "CSRF protection is off", "Another website could then submit forms as your signed-in users.", null, "docs/SECURITY.md"),
  "csrf-exempt": entry("Security", "A page route skips the CSRF check", "Exemptions are for APIs that use bearer tokens. A page that uses the session cookie needs the check. Paths below the exemption are exempt too.", null, "docs/SECURITY.md"),
  "sql-interpolation": entry("Security", "Value is placed inside SQL", "Text from a visitor can change what the query does. Placeholders keep values separate.", "db.query(\"SELECT * FROM users WHERE id = ?\", [id])"),
  "unsafe-eval": entry("Security", "Text is executed as code", "If any of that text comes from a visitor, they can run code on your server."),
  "csp-inline-style": entry("Security", "Inline style is blocked", "The Content-Security-Policy only accepts styles from your own files, so style=\"...\" is ignored.", null, "docs/SECURITY.md"),
  "csp-inline-script": entry("Security", "Inline script is blocked", "The Content-Security-Policy only runs scripts from your own files.", null, "docs/SECURITY.md"),
  "inline-handler": entry("Security", "Inline event is blocked", "onclick=\"...\" counts as an inline script.", null, "docs/SECURITY.md"),
  "csp-external": entry("Security", "Another site is blocked", "The Content-Security-Policy only allows this site until you name others.", "security: { headers: { scriptSrc: [\"'self'\", \"https://cdn.example.com\"] } }", "docs/SECURITY.md"),
  "insecure-asset": entry("Security", "File loads over http://", "Browsers block http:// files on an https:// page."),

  // Accessibility and search
  "viewport": entry("Accessibility and search", "Page is not set up for phones", "Without it, phones draw a shrunken desktop page."),
  "viewport-zoom": entry("Accessibility and search", "Zoom is blocked", "People with low vision need to zoom in."),
  "page-title": entry("Accessibility and search", "Page has no title", "The title names the tab, the bookmark, and the search result.", null, "docs/SEO-PERFORMANCE.md"),
  "page-heading": entry("Accessibility and search", "Page has no main heading", "Screen readers and search engines use the h1 to learn what the page is.", null, "docs/SEO-PERFORMANCE.md"),
  "html-lang": entry("Accessibility and search", "Language is not declared", "Screen readers choose a voice from it."),
  "meta-description": entry("Accessibility and search", "Page has no description", "Search results show it under the title. Private pages can use robots noindex instead.", null, "docs/SEO-PERFORMANCE.md"),
  "image-alt": entry("Accessibility and search", "Image has no alt text", "Screen readers read the file name instead."),
  "control-name": entry("Accessibility and search", "Link or button has no name", "A screen reader only says \"button\".", "button aria-label=\"Close\"\n  i.icon-close"),
  "input-label": entry("Accessibility and search", "Field has no label", "A placeholder disappears while typing and is not a label.", "label for=\"email\" \"Email\"\ninput id=\"email\" name=\"email\" type=\"email\""),
  "duplicate-id": entry("Accessibility and search", "Id is used more than once", "Labels, links, and scripts only find the first one."),
  "large-asset": entry("Accessibility and search", "File is very large", "It delays the page, most of all on mobile networks.", null, "docs/SEO-PERFORMANCE.md"),

  // Mobile and desktop apps
  "native-unsupported": entry("Mobile and desktop", "Element has no native widget", "Native screens draw platform widgets, not HTML, so this part is left out or simplified.", null, "docs/NATIVE.md"),
  "native-image-url": entry("Mobile and desktop", "Image has no server address", "A native app has no website of its own, so /public/... points nowhere.", null, "docs/NATIVE.md"),
  "native-input-type": entry("Mobile and desktop", "Input type becomes a text box", "The native renderer draws every input as a text field.", null, "docs/NATIVE.md"),
  "native-input-name": entry("Mobile and desktop", "Typed text is lost", "The native app passes on what is typed by the input's name.", null, "docs/NATIVE.md"),
  "app-config": entry("Mobile and desktop", "App settings are not valid", "The build refuses this configuration.", null, "docs/MOBILE.md"),
  "app-entry": entry("Mobile and desktop", "First screen is missing", "The app has nothing to open.", null, "docs/MOBILE.md"),
  "app-id-placeholder": entry("Mobile and desktop", "App ID is still the sample", "The ID identifies your app forever in the App Store and Google Play.", null, "docs/MOBILE.md"),
  "app-id-duplicate": entry("Mobile and desktop", "Two apps share an ID", "A device treats them as one app.", null, "docs/MOBILE.md"),
  "app-api-url": entry("Mobile and desktop", "Server address will not work", "Installed apps run on other devices and need a public https:// address.", null, "docs/MOBILE.md"),
  "app-server-links": entry("Mobile and desktop", "Links need a server", "Only views are packed into the app. Other pages live on your server.", null, "docs/MOBILE.md"),
  "app-cors": entry("Mobile and desktop", "Server refuses the app", "A packaged app has its own origin, which the server must allow.", "CORS_ORIGINS=noderyx://app,capacitor://localhost,https://localhost", "docs/DESKTOP.md"),
  "app-live-reload": entry("Mobile and desktop", "Release loads the development server", "Live reload is for testing on a device.", null, "docs/MOBILE.md"),
  "app-bundled-secret": entry("Mobile and desktop", "Secret is packed into the app", "Anyone can unpack an installed app and read its files.", null, "docs/SECURITY.md"),
  "desktop-window": entry("Mobile and desktop", "Window is smaller than its minimum", "The system enlarges it at launch, so the design size is never used.", null, "docs/DESKTOP.md"),
  "desktop-devtools": entry("Mobile and desktop", "Developer tools ship to customers", "They expose the app's code and storage.", null, "docs/DESKTOP.md"),
  "desktop-version": entry("Mobile and desktop", "Installer has no valid version", "Installers use it to decide whether an update is newer.", null, "docs/DESKTOP.md"),

  // Seen while the app was running
  "runtime-error": entry("Seen while running", "A request failed", "Recorded by the app during development. QA drops it to a suggestion once the file changes.", null, "docs/QA.md"),
  "runtime-not-found": entry("Seen while running", "Someone followed a broken link", "Only links from your own pages are recorded.", null, "docs/QA.md"),
  "runtime-slow": entry("Seen while running", "A request was slow", "It took longer than one second.", null, "docs/SEO-PERFORMANCE.md"),
  "app-start": entry("Seen while running", "The app does not start", "QA started it the way npm start does, on a spare port. Nothing works until this is fixed.", null, "docs/QA.md"),
  "app-crash": entry("Seen while running", "The app stopped by itself", "One unhandled error outside a request ends the process for every visitor."),
  "app-warning": entry("Seen while running", "Node.js prints a warning", "Often a deprecated feature that a later Node.js version removes."),
  "build-failed": entry("Seen while running", "An app build fails", "QA ran the real build into a temporary folder.", null, "docs/MOBILE.md"),
  "tests-failed": entry("Seen while running", "The project's tests fail", "QA ran npm test."),
  "run-skipped": entry("Seen while running", "The app was not started", "Starting it could send mail or change data on the live site.", null, "docs/QA.md"),
  "live-asset": entry("Seen while running", "A file used by a page does not load", "A script, style, or picture named by the finished page is missing."),
  "live-error": entry("Seen while running", "A page fails on the running site", "QA opened it like a signed-out visitor.", null, "docs/QA.md"),
  "live-not-found": entry("Seen while running", "A link on the running site is broken", "QA followed it from another page.", null, "docs/QA.md"),
  "live-headers": entry("Seen while running", "Security headers are missing", "They limit what injected code can do.", null, "docs/SECURITY.md"),
  "live-slow": entry("Seen while running", "A page is slow", "It took longer than one second.", null, "docs/SEO-PERFORMANCE.md"),
  "live-limited": entry("Seen while running", "The check was cut short", "The app's own rate limiter answered.", null, "docs/QA.md")
});

export function explainQa(code) {
  const item = QA_KNOWLEDGE[code];
  if (!item) throw new Error(`Unknown QA code: ${code}. List them with: noderyx qa --explain`);
  return [
    `${code} — ${item.title}`,
    `Group: ${item.category}`,
    "",
    item.why,
    ...(item.example ? ["", "Example:", ...item.example.split("\n").map((line) => `  ${line}`)] : []),
    ...(item.docs ? ["", `Read more: ${item.docs}`] : []),
    "",
    `Accept it on purpose: add "${code}" or "${code}:path/to/file" to qa.ignore in noderyx.config.js`
  ].join("\n");
}

export function listQa() {
  const groups = Map.groupBy(Object.entries(QA_KNOWLEDGE), ([, item]) => item.category);
  return [...groups].map(([category, items]) => [category, ...items.map(([code, item]) => `  ${code.padEnd(22)} ${item.title}`)].join("\n")).join("\n\n");
}
