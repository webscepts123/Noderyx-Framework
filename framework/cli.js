#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync, watch as watchFs } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compileFile } from "./compiler.js";
import { ERROR_KEY } from "./errors.js";
import { pagesOnly } from "./layouts.js";
import { run } from "./shell.js";
import {
  buildCpanel,
  CPANEL_MODES,
  deployConfig,
  deployPhp,
  deployShell,
  deployShellReadme,
  deployWorkflow,
  doctorPhp,
  installerPhp,
  passengerHtaccess,
  proxyHtaccess,
  staticHtaccess,
  writeDeploymentKit
} from "./cpanel.js";
import { connect } from "./database.js";
import { buildDesktop, DESKTOP_TARGETS, desktopOptions, desktopWorkflow } from "./desktop.js";
import { migrate, migrationStatus, rollback } from "./migrations.js";
import { buildMobile, mobileAppConfig, mobileApps, mobileOptions, platformDirectory, webDirectory } from "./mobile.js";
import { buildNative, initNativeProject } from "./native.js";
import { solutionProfile, solutionProfiles } from "./profiles.js";
import { formatQaReport, inspectProject, saveQaRun, writeQaReport } from "./qa.js";
import { applyFixes } from "./qa/fix.js";
import { explainQa, listQa } from "./qa/knowledge.js";
import { formatProjectsReport, inspectProjects, projectsMarkdown } from "./qa/projects.js";
import { createDevQa } from "./qa/watch.js";
import { describeMatrix, MatrixSystem, matrixTemplate, parseMatrix } from "./matrix.js";
import { createLogo, DEFAULT_LOGO, logoBackground, logoPath } from "./logo.js";
import { generateKey, hashPassword } from "./security.js";
import { runMNodeFrame } from "./mnoderframe-runner.js";
import { runSeeders } from "./seeders.js";

const [, , command = "help", ...args] = process.argv;

function option(name, fallback) {
  const equals = args.find((argument) => argument.startsWith(`--${name}=`));
  if (equals) return equals.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith("--")
    ? args[index + 1]
    : fallback;
}

function hasFlag(name) {
  return args.includes(`--${name}`);
}

function positional() {
  return args.filter((argument, index) => {
    if (argument.startsWith("--")) return false;
    return index === 0 || !args[index - 1]?.startsWith("--");
  });
}

async function loadEnvironment() {
  const envFile = resolve(".env");
  if (existsSync(envFile) && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envFile);
  }
}

async function loadConfig() {
  await loadEnvironment();
  const preferredConfig = existsSync(resolve("noderyx.config.js"))
    ? "noderyx.config.js"
    : "untitled.config.js";
  const configFile = resolve(option("config", preferredConfig));
  if (!existsSync(configFile)) {
    throw new Error(`Configuration file not found: ${configFile}`);
  }
  return (await import(`${pathToFileURL(configFile).href}?t=${Date.now()}`)).default;
}

async function loadOptionalConfig() {
  await loadEnvironment();
  for (const candidate of ["noderyx.config.js", "untitled.config.js"]) {
    if (!existsSync(resolve(candidate))) continue;
    return (await import(`${pathToFileURL(resolve(candidate)).href}?t=${Date.now()}`)).default ?? {};
  }
  return {};
}

async function frameworkVersion() {
  const manifest = fileURLToPath(new URL("../package.json", import.meta.url));
  try {
    const { version } = JSON.parse(await readFile(manifest, "utf8"));
    if (version) return version;
  } catch {}
  throw new Error(`Could not read the framework version from ${manifest}`);
}

async function frameworkUpdate() {
  const manifestPath = resolve("package.json");
  const lockPath = resolve("package-lock.json");
  if (!existsSync(manifestPath)) throw new Error("Run this command from a Node.js project directory");

  const manifest = JSON.parse((await readFile(manifestPath, "utf8")).replace(/^\uFEFF/, ""));
  const dependencySections = ["dependencies", "devDependencies", "optionalDependencies"];
  const section = dependencySections.find((name) => manifest[name]?.["noderyx-framework"]);
  if (!section) {
    throw new Error("This project does not declare noderyx-framework in package.json");
  }

  const currentRange = manifest[section]["noderyx-framework"];
  const [requestedVersion] = positional();
  const target = requestedVersion
    ?? (/^(file:|link:)/.test(currentRange) ? currentRange : "latest");
  const runTests = !hasFlag("no-test") && Boolean(manifest.scripts?.test);

  console.log(`Noderyx update: ${currentRange} -> ${target}`);
  console.log("Application source will not be modified.");
  if (hasFlag("dry-run")) {
    console.log(`Would install noderyx-framework@${target} in ${section}.`);
    console.log(runTests ? "Would run tests before and after the update." : "No test script found; would run an import check.");
    return;
  }

  if (runTests) {
    console.log("Running pre-update tests...");
    await run("npm", ["test"]);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = resolve(".noderyx", "update-backups", stamp);
  const hadLock = existsSync(lockPath);
  await mkdir(backup, { recursive: true });
  await copyFile(manifestPath, join(backup, "package.json"));
  if (hadLock) await copyFile(lockPath, join(backup, "package-lock.json"));

  try {
    console.log("Installing the framework update...");
    await run("npm", ["install", `noderyx-framework@${target}`, "--save-exact"]);
    await run(process.execPath, [
      "--input-type=module",
      "-e",
      "import('noderyx-framework').then(m=>{if(typeof m.noderyx!=='function')process.exit(1)})"
    ]);

    if (runTests) {
      console.log("Running post-update tests...");
      await run("npm", ["test"]);
    }

    const updated = JSON.parse((await readFile(manifestPath, "utf8")).replace(/^\uFEFF/, ""));
    console.log(`Updated safely to ${updated[section]?.["noderyx-framework"] ?? target}.`);
    console.log(`Recovery backup: ${backup}`);
  } catch (error) {
    console.error(`Update verification failed: ${error.message}`);
    console.log("Restoring the previous dependency files...");
    await copyFile(join(backup, "package.json"), manifestPath);
    if (hadLock) await copyFile(join(backup, "package-lock.json"), lockPath);
    else await rm(lockPath, { force: true });

    try {
      await run("npm", ["install", "--ignore-scripts"]);
    } catch (restoreError) {
      throw new Error(`Update failed and dependency reinstall also failed. Backup: ${backup}. ${restoreError.message}`);
    }
    throw new Error(`Update failed; the previous framework was restored. Backup: ${backup}`);
  }
}

const NATIVE_PLATFORMS = new Set(["android", "ios"]);

function requestedPlatforms(fallback = ["android", "ios"]) {
  const requested = positional().filter((value) => NATIVE_PLATFORMS.has(value.toLowerCase()));
  if (!requested.length) return fallback;
  return [...new Set(requested.map((value) => value.toLowerCase()))];
}

const CAPACITOR_PACKAGES = [
  "@capacitor/core",
  "@capacitor/cli",
  "@capacitor/android",
  "@capacitor/ios",
  "@capacitor/app",
  "@capacitor/preferences",
  "@capacitor/share",
  "@capacitor/camera",
  "@capacitor/geolocation",
  "@capacitor/haptics",
  "@capacitor/network",
  "@capacitor/splash-screen",
  "@capacitor/status-bar",
  "@capacitor/keyboard",
  "@capacitor/local-notifications",
  "@capacitor/browser"
];

/**
 * The apps a command targets. `--app=admin` picks one; without it a build
 * covers every app in mobile.apps, while run/open/sync need exactly one.
 * A project without mobile.apps has a single unnamed app (null).
 */
function selectedApps(config, { single = false } = {}) {
  const apps = mobileApps(config);
  const requested = option("app");
  if (requested) {
    mobileAppConfig(config, requested); // reports an unknown name
    return [requested];
  }
  if (!apps.length) return [null];
  if (single && apps.length > 1) {
    throw new Error(`This project has several mobile apps. Choose one with --app=<${apps.join("|")}>`);
  }
  return single ? [apps[0]] : apps;
}

async function buildMobileBundle(overrides = {}, app) {
  const loaded = await loadOptionalConfig();
  const config = mobileAppConfig(loaded, app === undefined ? selectedApps(loaded, { single: true })[0] : app);
  return buildMobile(config, {
    ...(option("app-id") ? { appId: option("app-id") } : {}),
    ...(option("app-name") ? { appName: option("app-name") } : {}),
    ...(option("entry") ? { entry: option("entry") } : {}),
    ...(option("views") ? { views: option("views") } : {}),
    ...(option("out") ? { out: option("out") } : {}),
    ...(option("api-url") ? { apiUrl: option("api-url") } : {}),
    ...(option("live-reload") ? { liveReloadUrl: option("live-reload") } : {}),
    ...overrides
  });
}

function nativeScreenTemplate(name, title, folder = "resources/mobile") {
  const home = name === "home";
  return `html lang="en" data-theme="dark"
  head
    meta charset="utf-8"
    meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"
    title "${title}"
    link rel="stylesheet" href="/public/cool.css"
  body.cool-mobile-body
    div.cool-mobile-shell
      header.cool-appbar.cool-safe-top
        strong "${title}"
        button.cool-icon-btn type="button" aria-label="Open notifications" "!"
      main.cool-mobile-content
        section.cool-stack
          span.cool-eyebrow "Mobile workspace"
          h1 "${home ? "Your mobile UI is independent." : title}"
          p.cool-muted "Edit ${folder}/${name}.noderframe without changing the website."
          div.cool-mobile-grid
            article.cool-card
              strong "Fast"
              p.cool-caption "Responsive, touch-friendly components."
            article.cool-card
              strong "Native ready"
              p.cool-caption "Safe areas and device navigation are included."
      nav.cool-tabbar aria-label="Main navigation"
        a href="/"${home ? ' aria-current="page"' : ""}
          span.cool-tabbar-icon "⌂"
          span "Home"
        a href="/settings"${name === "settings" ? ' aria-current="page"' : ""}
          span.cool-tabbar-icon "⚙"
          span "Settings"
`;
}

async function makeMobileView() {
  const [requested = "home"] = positional();
  const normalized = requested.replaceAll("\\", "/").replace(/\.(noderframe|untitled)$/i, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(normalized) || normalized.includes("..")) {
    throw new Error("Mobile view name may contain letters, numbers, slashes, hyphens, and underscores");
  }
  const title = option("title", basename(normalized).replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()));
  const folder = await mobileViewsFolder();
  await generate(resolve(folder), `${normalized}.noderframe`, nativeScreenTemplate(normalized, title, folder));
  console.log(`Compile native widgets with: noderyx build:native${option("app") ? ` --app=${option("app")}` : ""}`);
}

/** Where mobile screens live: --views, else the --app's folder, else resources/mobile. */
async function mobileViewsFolder() {
  if (option("views")) return option("views");
  const app = option("app");
  return app ? mobileAppConfig(await loadOptionalConfig(), app).mobile.views : "resources/mobile";
}

async function scaffoldMobileScreens(folder, appTitle = null) {
  const directory = resolve(folder);
  await mkdir(directory, { recursive: true });
  for (const [name, title] of [["home", appTitle ?? "Mobile Home"], ["settings", "Settings"]]) {
    const target = join(directory, `${name}.noderframe`);
    if (!existsSync(target)) await writeFile(target, nativeScreenTemplate(name, title, folder), { flag: "wx" });
  }
  return directory;
}

async function initMobileUi() {
  const directory = await scaffoldMobileScreens(await mobileViewsFolder());
  console.log(`Standalone native UI source is ready at ${directory}`);
  if (!option("app")) console.log('Set native.views to "resources/mobile", then run: noderyx mobile:builder');
}

async function mobileBuilder() {
  await initMobileUi();
  const loaded = await loadOptionalConfig();
  const [app] = selectedApps(loaded, { single: true });
  const overrides = { ...nativeOverrides(), views: await mobileViewsFolder() };
  const { root } = await initNativeProject(mobileAppConfig(loaded, app), overrides);
  if (!hasFlag("no-install")) {
    console.log("\nInstalling standalone React Native dependencies...");
    await run("npm", ["install"], { cwd: root });
  }
  console.log("No WebView is used. Screens were compiled to React Native platform widgets.");
}

const APP_SLUG = /^[a-z][a-z0-9-]*$/;

/**
 * Add an app to a multi-app project: customer, admin, partner, and so on each
 * get their own screens, app ID, and Android/iOS projects.
 */
async function makeMobileApp() {
  const [name] = positional();
  if (!name || !APP_SLUG.test(name)) {
    throw new Error("Example: noderyx mobile:app admin   (lowercase letters, numbers, and hyphens)");
  }
  const config = await loadOptionalConfig();
  const shared = mobileOptions({ mobile: { ...(config.mobile ?? {}), apps: undefined } });
  const title = name.replace(/-+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  const appId = option("app-id", `${shared.appId}.${name.replaceAll("-", "_")}`);
  const appName = option("app-name", `${shared.appName} ${title}`);
  const folder = option("views", `resources/mobile/${name}`);
  const directory = await scaffoldMobileScreens(folder, appName);
  console.log(`Screens for "${name}" are ready at ${relative(process.cwd(), directory) || directory}`);

  if (mobileApps(config).includes(name)) {
    console.log(`"${name}" is already in mobile.apps.`);
    return;
  }
  const views = folder === `resources/mobile/${name}` ? "" : `, views: ${JSON.stringify(folder)}`;
  console.log(`
Add it to mobile.apps in noderyx.config.js:

  mobile: {
    ...
    apps: {
      ${/^[a-z]\w*$/.test(name) ? name : JSON.stringify(name)}: { appId: ${JSON.stringify(appId)}, appName: ${JSON.stringify(appName)}${views} }
    }
  }

Then:
  noderyx build:mobile --app=${name}
  noderyx mobile:init android --app=${name}
  noderyx mobile:run android --app=${name}`);
}

async function listMobileApps() {
  const config = await loadOptionalConfig();
  const apps = mobileApps(config);
  if (!apps.length) {
    console.log("This project has one mobile app (no mobile.apps). Add more with: noderyx mobile:app <name>");
    return;
  }
  for (const name of apps) {
    const options = mobileOptions(mobileAppConfig(config, name));
    const platforms = ["android", "ios"]
      .filter((platform) => existsSync(resolve(platformDirectory(options, platform))));
    console.log(`${name.padEnd(14)} ${options.appId.padEnd(32)} ${options.views.padEnd(28)} ${platforms.join(", ") || "no platforms yet"}`);
  }
}

async function runMobileFrame() {
  const app = option("app");
  const out = app ? mobileAppConfig(await loadOptionalConfig(), app).mobile.out : "platforms/mobile";
  const [file = `${out}/www/home.mnoderframe`] = positional();
  if (!existsSync(resolve(file))) throw new Error(`Mobile frame not found: ${resolve(file)}`);
  const port = Number(option("port", 4173));
  const host = option("host", "127.0.0.1");
  runMNodeFrame(file, { port, host });
  console.log(`Running ${file} at http://${host}:${port}`);
}

async function qaCheck() {
  const topic = option("explain", hasFlag("explain") ? "" : undefined);
  if (topic !== undefined) return console.log(topic ? explainQa(topic) : listQa());

  const target = option("target", "auto");
  const config = await loadOptionalConfig();
  if (hasFlag("fix")) {
    const fixed = await applyFixes(await inspectProject(config, { target, syntax: false }));
    for (const issue of fixed) console.error(`Repaired ${issue.file}:${issue.line}  ${issue.code}`);
    if (!fixed.length) console.error("Nothing could be repaired automatically.");
  }
  if (hasFlag("run")) console.error("Starting the app, test builds, and tests. This can take a minute...");
  const report = await inspectProject(config, {
    target, url: option("url"), run: hasFlag("run"), tests: !hasFlag("no-tests"), entry: option("entry")
  });
  if (!hasFlag("no-save")) {
    // CI checkouts can be read-only, and a report matters more than its history.
    try { report.changes = await saveQaRun(report, target); } catch (error) { console.warn(`QA history was not saved: ${error.message}`); }
  }
  console.log(hasFlag("json") ? JSON.stringify(report, null, 2) : formatQaReport(report, { all: hasFlag("all") }));
  if (option("out")) console.error(`Report written to ${await writeQaReport(report, option("out"))}`);
  if (!report.ok || (hasFlag("strict") && report.counts.warnings)) process.exitCode = 1;
}

/** QA over every Noderyx project in the given folders. */
async function qaProjects() {
  const folders = positional();
  const summary = await inspectProjects(folders.length ? folders : ["."], { target: option("target", "auto") });
  console.log(hasFlag("json") ? JSON.stringify(summary, null, 2) : formatProjectsReport(summary));
  if (option("out")) console.error(`Report written to ${await writeQaReport(summary, option("out"), projectsMarkdown)}`);
  if (!summary.ok || (hasFlag("strict") && summary.counts.warnings)) process.exitCode = 1;
}

async function copyTree(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await copyFile(from, to);
  }
}

async function installEditorSupport() {
  const editor = option("editor", "vscode").toLowerCase();
  const folders = {
    vscode: ".vscode/extensions",
    cursor: ".cursor/extensions",
    vscodium: ".vscode-oss/extensions"
  };
  if (!folders[editor]) throw new Error("Editor must be vscode, cursor, or vscodium");

  const source = resolve(fileURLToPath(new URL("../tooling/editors/vscode", import.meta.url)));
  if (!existsSync(source)) throw new Error(`Bundled editor support not found: ${source}`);
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const target = join(
    homedir(),
    folders[editor],
    `${manifest.publisher}.${manifest.name}-${manifest.version}`
  );
  await copyTree(source, target);
  console.log(`Installed Noderyx icons and language support for ${editor}: ${target}`);
  console.log("Reload the editor window to activate .noderframe and .mnoderframe support.");
}

/**
 * Write a fresh APP_KEY into .env. Every signature the framework produces —
 * sessions, CSRF tokens, signed cookies — depends on it.
 */
async function sparkKey() {
  const key = generateKey();
  const target = resolve(option("env", ".env"));

  if (hasFlag("show")) {
    console.log(`APP_KEY=${key}`);
    return;
  }

  if (!existsSync(target)) {
    const example = resolve(`${target}.example`);
    const contents = existsSync(example) ? await readFile(example, "utf8") : "";
    const updated = /^APP_KEY=.*$/m.test(contents)
      ? contents.replace(/^APP_KEY=.*$/m, `APP_KEY=${key}`)
      : `${contents.replace(/\n*$/, "\n")}APP_KEY=${key}\n`;
    await writeFile(target, updated);
    console.log(`Created ${basename(target)} and wrote a secure APP_KEY`);
    return;
  }

  const contents = await readFile(target, "utf8");
  if (/^APP_KEY=.+$/m.test(contents) && !hasFlag("force")) {
    throw new Error(`APP_KEY already exists in ${basename(target)}. Use --force to replace it, which signs out every user.`);
  }

  const updated = /^APP_KEY=.*$/m.test(contents)
    ? contents.replace(/^APP_KEY=.*$/m, `APP_KEY=${key}`)
    : `${contents.replace(/\n*$/, "\n")}APP_KEY=${key}\n`;
  await writeFile(target, updated);
  console.log(`Wrote a new APP_KEY to ${basename(target)}`);
}

/** Hash a password with the same scrypt settings the framework verifies with. */
async function hashCommand() {
  const [password] = positional();
  if (!password) throw new Error("Example: noderyx hash \"correct horse battery staple\"");
  console.log(await hashPassword(password));
}

function nativeOverrides() {
  return {
    views: option("views"),
    out: option("out"),
    entry: option("entry"),
    appId: option("app-id"),
    appName: option("app-name"),
    apiUrl: option("api-url")
  };
}

async function buildNativeScreens() {
  const config = await loadOptionalConfig();
  for (const app of selectedApps(config)) await buildNative(mobileAppConfig(config, app), nativeOverrides());
}

async function buildAllMobile() {
  const config = await loadOptionalConfig();
  for (const app of selectedApps(config)) await buildMobileBundle({}, app);
}

async function nativeTarget() {
  const config = await loadOptionalConfig();
  const [app] = selectedApps(config, { single: true });
  return { config: mobileAppConfig(config, app), app };
}

async function nativeInit() {
  const { config } = await nativeTarget();
  const { root } = await initNativeProject(config, nativeOverrides());
  if (hasFlag("no-install")) return;

  console.log("\nInstalling React Native dependencies...");
  await run("npm", ["install"], { cwd: root });
}

function initHint(command, app) {
  return `noderyx ${command}${app ? ` --app=${app}` : ""}`;
}

/** Build the screens, then hand off to Expo to compile and launch the app. */
async function nativeRun() {
  const [platform] = requestedPlatforms(["android"]);
  const { config, app } = await nativeTarget();
  const { out } = await buildNative(config, nativeOverrides());

  if (!existsSync(join(out, "package.json"))) {
    throw new Error(`No native project yet. Run: ${initHint("native:init", app)}`);
  }
  if (platform === "ios" && process.platform !== "darwin") {
    throw new Error("Building for iOS requires macOS and Xcode");
  }
  await run("npx", ["expo", `run:${platform}`], { cwd: out });
}

async function nativeStart() {
  const { config, app } = await nativeTarget();
  const { out } = await buildNative(config, nativeOverrides());
  if (!existsSync(join(out, "package.json"))) {
    throw new Error(`No native project yet. Run: ${initHint("native:init", app)}`);
  }
  await run("npx", ["expo", "start", ...(hasFlag("clear") ? ["--clear"] : [])], { cwd: out });
}

// Each Capacitor command first rebuilds the selected app, which also points
// capacitor.config.json at that app's web bundle and android/ios folders.
async function mobileInit() {
  const { options } = await buildMobileBundle();
  const platforms = requestedPlatforms();
  const flag = options.app ? ` --app=${options.app}` : "";

  if (!hasFlag("no-install")) {
    console.log(`Installing Capacitor for ${platforms.join(" and ")}...`);
    await run("npm", ["install", ...CAPACITOR_PACKAGES]);
  }

  for (const platform of platforms) {
    const directory = platformDirectory(options, platform);
    if (existsSync(resolve(directory))) {
      console.log(`Skipping ${platform}: ${directory} already exists.`);
      continue;
    }
    if (platform === "ios" && process.platform !== "darwin") {
      console.log("Adding the iOS project on Windows. Building an .ipa still requires macOS and Xcode.");
    }
    await run("npx", ["cap", "add", platform]);
  }

  console.log(`
Mobile projects are ready.

  noderyx mobile:run android${flag}     Build, sync, and launch on a device or emulator
  noderyx mobile:open ios${flag}        Open the Xcode project (macOS)
  noderyx mobile:sync${flag}            Re-copy the web build after changing views

App ID: ${options.appId}   Web directory: ${webDirectory(options)}`);
}

async function mobileAdd() {
  const platforms = requestedPlatforms([]);
  if (!platforms.length) throw new Error("Example: noderyx mobile:add android");
  await buildMobileBundle();
  for (const platform of platforms) await run("npx", ["cap", "add", platform]);
}

async function mobileSync() {
  const { options } = await buildMobileBundle();
  const platforms = requestedPlatforms(["android", "ios"])
    .filter((platform) => existsSync(resolve(platformDirectory(options, platform))));
  if (!platforms.length) {
    throw new Error(`No Android or iOS project yet. Run: ${initHint("mobile:init android", options.app)}`);
  }
  for (const platform of platforms) await run("npx", ["cap", "sync", platform]);
}

async function mobileOpen() {
  const [platform] = requestedPlatforms([]);
  if (!platform) throw new Error("Example: noderyx mobile:open android");
  await buildMobileBundle();
  await run("npx", ["cap", "open", platform]);
}

async function mobileRun() {
  const [platform] = requestedPlatforms([]);
  if (!platform) throw new Error("Example: noderyx mobile:run android");
  const { options } = await buildMobileBundle();
  if (!existsSync(resolve(platformDirectory(options, platform)))) {
    throw new Error(`No ${platform} project yet. Run: ${initHint(`mobile:init ${platform}`, options.app)}`);
  }
  await run("npx", ["cap", "sync", platform]);
  const target = option("target");
  await run("npx", ["cap", "run", platform, ...(target ? ["--target", target] : [])]);
}

async function buildDesktopApp() {
  return buildDesktop(await loadOptionalConfig(), {
    ...(option("app-id") ? { appId: option("app-id") } : {}),
    ...(option("app-name") ? { appName: option("app-name") } : {}),
    ...(option("entry") ? { entry: option("entry") } : {}),
    ...(option("views") ? { views: option("views") } : {}),
    ...(option("out") ? { out: option("out") } : {}),
    ...(option("api-url") ? { apiUrl: option("api-url") } : {}),
    ...(option("live-reload") ? { liveReloadUrl: option("live-reload") } : {})
  });
}

// Editors built on Electron (VS Code among them) can leak this into child
// processes, and Electron then starts as plain Node with no window.
function electronEnv() {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  return env;
}

function requireElectron(root) {
  if (!existsSync(join(root, "node_modules/electron"))) {
    throw new Error("Electron is not installed for the desktop app yet. Run: noderyx desktop:init");
  }
}

// Electron and electron-builder live in the desktop project, not the web app,
// so the server's dependencies stay small.
async function desktopInit() {
  const { root } = await buildDesktopApp();
  if (!hasFlag("no-install")) {
    if (existsSync(join(root, "package-lock.json"))) {
      await run("npm", ["ci"], { cwd: root });
    } else {
      console.log("Installing Electron and electron-builder...");
      await run("npm", ["install", "--save-dev", "electron", "electron-builder"], { cwd: root });
    }
  }
  const folder = relative(process.cwd(), root).replaceAll("\\", "/");
  console.log(`
Desktop app is ready in ${folder}.

  noderyx desktop:run                Build and open the app in a window
  noderyx desktop:package windows    Windows installer (.exe) in ${folder}/dist
  noderyx desktop:package mac        macOS disk image (.dmg), on a Mac
  noderyx desktop:workflow           Build both on GitHub Actions

Commit ${folder}/package.json and package-lock.json; www/, node_modules/, and dist/ are generated.`);
}

async function desktopRun() {
  const { root } = await buildDesktopApp();
  requireElectron(root);
  await run("npx", ["electron", "."], { cwd: root, env: electronEnv() });
}

async function desktopPackage() {
  const requested = positional().map((value) => value.toLowerCase())
    .map((value) => (value === "win" ? "windows" : value === "macos" || value === "darwin" ? "mac" : value));
  const host = Object.keys(DESKTOP_TARGETS).find((name) => DESKTOP_TARGETS[name].host === process.platform);
  const targets = requested.includes("all") ? Object.keys(DESKTOP_TARGETS) : requested.length ? requested : [host];
  for (const target of targets) {
    if (!DESKTOP_TARGETS[target]) throw new Error(`Unknown desktop target: ${target} (use windows, mac, or linux)`);
  }
  if (targets.includes("mac") && process.platform !== "darwin") {
    throw new Error("macOS apps can only be built and signed on a Mac. Run on macOS, or use: noderyx desktop:workflow");
  }

  const { root } = await buildDesktopApp();
  requireElectron(root);
  await run("npx", ["electron-builder", ...targets.map((target) => DESKTOP_TARGETS[target].flag), "--publish", "never"], { cwd: root, env: electronEnv() });
  console.log(`Packaged ${targets.map((target) => DESKTOP_TARGETS[target].label).join(", ")} into ${relative(process.cwd(), join(root, "dist"))}`);
}

async function desktopWorkflowFile() {
  const options = desktopOptions(await loadOptionalConfig());
  await generate(resolve(".github/workflows"), "desktop.yml", desktopWorkflow(options));
}

function portAvailable(port, host) {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.unref();
    probe.once("error", (error) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") return done(false);
      fail(error);
    });
    probe.listen(port, host, () => probe.close(() => done(true)));
  });
}

async function selectPort(requested, host, strict = false) {
  const automatic = String(requested).toLowerCase() === "auto";
  let port = automatic ? 3000 : Number(requested);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be a number from 1 to 65535, or auto");
  }
  for (let attempts = 0; attempts < 100; attempts += 1, port += 1) {
    if (await portAvailable(port, host)) return port;
    if (strict && !automatic) throw new Error(`Port ${port} is already in use`);
  }
  throw new Error(`No available port found starting at ${automatic ? 3000 : requested}`);
}

async function checkPort() {
  const [positionalPort] = positional();
  const requested = option("port", positionalPort ?? process.env.PORT ?? "3000");
  const host = option("host", process.env.HOST ?? "0.0.0.0");
  const port = Number(requested);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Provide a port from 1 to 65535");
  const available = await portAvailable(port, host);
  console.log(`Port ${port} on ${host} is ${available ? "available" : "in use"}.`);
  if (!available) process.exitCode = 1;
}

// Watches a file or a directory tree, calling onChange for any change beneath
// it. Node's own --watch mode is deliberately not used here: it runs the app as
// a grandchild process that is routinely orphaned on Ctrl+C or mid-restart, and
// every orphan keeps holding its TCP port, which is what pushes `serve` onto a
// new port and leaves the browser pointed at a dead one.
function watchTree(root, onChange) {
  const watched = new Set();
  const add = (path) => {
    if (watched.has(path)) return;
    watched.add(path);
    try {
      watchFs(path, (_event, name) => {
        onChange();
        if (!name) return;
        const child = join(path, name);
        try {
          if (statSync(child).isDirectory()) add(child);
        } catch {}
      });
    } catch {}
    let entries = [];
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      add(join(path, entry.name));
    }
  };
  add(root);
}

async function waitForPort(port, host, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portAvailable(port, host)) return true;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  return false;
}

async function serve(forceWatch = false) {
  const [positionalPort] = positional();
  const requestedPort = option("port", positionalPort ?? process.env.PORT ?? "3000");
  const host = option("host", process.env.HOST ?? "0.0.0.0");
  const port = await selectPort(requestedPort, host, hasFlag("strict-port"));
  const entry = resolve(option("entry", "server.js"));
  const watch = forceWatch || hasFlag("watch");

  const displayHost = host === "0.0.0.0" ? "localhost" : host;
  console.log(`${watch ? "Live development" : "Noderyx server"}: http://${displayHost}:${port}`);
  if (Number(requestedPort) !== port) console.log(`Requested port was unavailable; selected ${port}.`);
  console.log(`Watching: ${watch ? "enabled" : "disabled"}`);

  const childEnv = {
    ...process.env,
    HOST: host,
    PORT: String(port),
    NODE_ENV: process.env.NODE_ENV ?? "development",
    // Lets the app record failures for `noderyx qa`. QA_COLLECT=false opts out.
    NODERYX_DEV_SERVER: "true"
  };

  // Errors show up in this terminal on save, before anyone opens the page.
  const qa = watch && !hasFlag("no-qa") ? createDevQa(process.cwd()) : null;

  let child = null;
  let restarting = false;
  let shuttingDown = false;

  function startChild() {
    child = spawn(process.execPath, [entry], { stdio: "inherit", env: childEnv });
    child.on("error", (error) => {
      console.error(`Unable to start Noderyx server: ${error.message}`);
      if (!watch) process.exitCode = 1;
    });
    child.on("exit", (code, signal) => {
      if (shuttingDown || restarting) return;
      if (!watch) {
        if (signal) process.kill(process.pid, signal);
        else process.exitCode = code ?? 0;
        return;
      }
      // A crash in watch mode should not end the session: hold the port and
      // wait for the next save so the developer keeps the same URL.
      console.error(`Server stopped (${signal ?? `exit ${code}`}); waiting for a file change.`);
      child = null;
    });
  }

  function stopChild(signal) {
    if (!child) return Promise.resolve();
    const dying = child;
    child = null;
    return new Promise((done) => {
      const force = setTimeout(() => dying.kill("SIGKILL"), 3000);
      force.unref();
      dying.once("exit", () => {
        clearTimeout(force);
        done();
      });
      dying.kill(signal);
    });
  }

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    await stopChild(signal === "SIGINT" ? "SIGINT" : "SIGTERM");
    process.exit(process.exitCode ?? 0);
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("exit", () => {
    qa?.close();
    if (child) child.kill("SIGKILL");
  });

  startChild();
  if (!watch) return;
  void qa?.check();

  let pending = false;
  let debounce = null;

  async function restart() {
    if (shuttingDown) return;
    if (restarting) {
      pending = true;
      return;
    }
    restarting = true;
    console.log("Change detected; restarting Noderyx server");
    await stopChild("SIGTERM");
    // Let the OS reclaim the listening socket so the restart lands on the same
    // port instead of drifting to the next free one.
    await waitForPort(port, host, 5000);
    restarting = false;
    if (shuttingDown) return;
    startChild();
    void qa?.check();
    if (pending) {
      pending = false;
      queueRestart();
    }
  }

  function queueRestart() {
    clearTimeout(debounce);
    debounce = setTimeout(restart, 150);
  }

  for (const target of [
    "server.js",
    "noderyx.config.js",
    "untitled.config.js",
    ".env",
    "app",
    "database",
    "packages",
    "framework",
    "resources",
    "public"
  ]) {
    if (existsSync(resolve(target))) watchTree(resolve(target), queueRestart);
  }
}

async function build() {
  const [input = "resources/views", output = "public/generated"] = positional();
  const inputPath = resolve(input);
  const outputPath = resolve(output);
  await mkdir(outputPath, { recursive: true });

  async function collect(directory) {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) files.push(...await collect(path));
      else if (entry.isFile() && /\.(noderframe|untitled)$/.test(entry.name)) files.push(path);
    }
    return files;
  }

  const files = await pagesOnly(await collect(inputPath), inputPath);
  const preferred = new Set(files
    .filter((file) => file.endsWith(".noderframe"))
    .map((file) => file.slice(0, -".noderframe".length)));

  for (const file of files) {
    const extension = file.endsWith(".noderframe") ? ".noderframe" : ".untitled";
    if (extension === ".untitled" && preferred.has(file.slice(0, -extension.length))) continue;
    const sourceRelative = relative(inputPath, file);
    const target = join(outputPath, `${sourceRelative.slice(0, -extension.length)}.html`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, await compileFile(file, {}, { root: inputPath, cache: false }));
    console.log(`Built ${target}`);
  }
}

function cpanelSettings() {
  return {
    out: option("out", "platforms/cpanel"),
    mode: option("mode", "passenger"),
    user: option("user"),
    directory: option("dir", "public_html"),
    appRoot: option("app-root"),
    baseUri: option("base-uri", "/"),
    nodeBinary: option("node"),
    startupFile: option("startup", "app.js"),
    environment: option("env", "production"),
    port: Number(option("port", 3000)),
    host: option("host", "127.0.0.1"),
    views: option("views", "resources/views"),
    public: option("public", "public"),
    repository: option("repo"),
    branch: option("branch", "main"),
    withModules: hasFlag("with-modules")
  };
}

async function cpanelBuild() {
  const result = await buildCpanel(cpanelSettings());
  console.log(`Built the ${result.mode} bundle in ${relative(process.cwd(), result.out) || "."}`);
  if (result.mode !== "static") console.log(`Application root: ${result.appRoot}`);
  console.log(`Files: ${result.files.length}`);
  for (const note of result.notes) console.log(`  - ${note}`);
  console.log("\nUpload the contents of that folder into public_html, then read README-CPANEL.md.");
}

/** Print a single artefact so an existing deployment can be patched by hand. */
async function cpanelFile() {
  const [what = "htaccess"] = positional();
  const settings = cpanelSettings();
  if (what === "htaccess") {
    if (!CPANEL_MODES.includes(settings.mode)) {
      throw new Error(`Unknown cPanel mode: ${settings.mode}. Use ${CPANEL_MODES.join(", ")}.`);
    }
    const writers = { passenger: passengerHtaccess, proxy: proxyHtaccess, static: staticHtaccess };
    console.log(writers[settings.mode](settings));
    return;
  }
  if (what === "check" || what === "doctor") {
    console.log(doctorPhp(settings));
    return;
  }
  if (what === "install" || what === "installer") {
    console.log(installerPhp(settings));
    return;
  }
  if (what === "deploy" || what === "panel") {
    console.log(deployPhp(settings));
    return;
  }
  if (what === "deploy.sh" || what === "shell" || what === "script") {
    console.log(deployShell(settings));
    return;
  }
  if (what === "config" || what === "deploy.config") {
    console.log(deployConfig(settings));
    return;
  }
  if (what === "workflow" || what === "actions") {
    console.log(deployWorkflow(settings));
    return;
  }
  if (what === "readme" || what === "deploy-readme") {
    console.log(deployShellReadme(settings));
    return;
  }
  throw new Error("Example: noderyx cpanel:file install --user=myaccount > noderyx-install.php");
}

/**
 * Write the shell deploy route into this repository, so the files reach the
 * server on the next deploy and stay current afterwards.
 */
async function cpanelDeployScript() {
  const settings = cpanelSettings();
  const root = resolve(option("root", process.cwd()));
  const written = await writeDeploymentKit(settings, root);

  if (hasFlag("workflow") || hasFlag("github")) {
    const target = join(root, ".github", "workflows", "deploy-cpanel.yml");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, deployWorkflow(settings));
    written.push(".github/workflows/deploy-cpanel.yml");
  }

  for (const file of written) console.log(`Created ${file}`);
  console.log(`
Commit deployment/, then on the server:

  bash ~/${settings.directory}/deployment/deploy.sh init
  bash ~/${settings.directory}/deployment/deploy.sh

Read deployment/README.md for the rest. Add --workflow to also write the
GitHub Actions workflow that runs the same command over SSH after a push.`);
}

async function withDatabase(action) {
  const config = await loadConfig();
  const db = await connect(config.database);
  try {
    return await action(
      db,
      resolve(config.migrations ?? "database/migrations"),
      resolve(config.seeders ?? "database/seeders")
    );
  } finally {
    await db.close();
  }
}

function className(value) {
  const result = value
    .replace(/\.(js|mjs)$/i, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join("");
  if (!result || !/^[A-Za-z]/.test(result)) throw new Error(`Invalid class name: ${value}`);
  return result;
}

async function generate(directory, fileName, contents) {
  await mkdir(directory, { recursive: true });
  const target = join(directory, fileName);
  await writeFile(target, contents, { flag: "wx" });
  console.log(`Created ${target}`);
}

async function scaffoldProject() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx new my-project");
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(requested)) {
    throw new Error("Project name may contain letters, numbers, hyphens, and underscores");
  }

  const target = resolve(requested);
  if (existsSync(target) && (await readdir(target)).length) {
    throw new Error(`Target directory is not empty: ${target}`);
  }

  const database = option("database", "mysql").toLowerCase();
  if (!["sqlite", "mysql", "postgres", "postgresql", "mongo", "mongodb"].includes(database)) {
    throw new Error("Database must be sqlite, mysql, postgres, or mongo");
  }
  const profile = solutionProfile(option("profile", "saas"));

  const folders = [
    ".vscode",
    "app/Controllers",
    "app/Commands",
    "app/Middleware",
    "app/Models",
    "app/Observers",
    "database/seeders",
    "database/migrations",
    "packages",
    "public",
    "resources/views",
    "resources/mobile"
  ];
  for (const folder of folders) await mkdir(join(target, folder), { recursive: true });

  const frameworkRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const localFramework = hasFlag("local") || !frameworkRoot.toLowerCase().includes("node_modules");
  // The generated config imports whatever this version exports, so the range has
  // to start here. From 1.0 a caret allows every compatible release.
  const frameworkDependency = localFramework
    ? `file:${frameworkRoot.replaceAll("\\", "/")}`
    : `^${await frameworkVersion()}`;

  const files = {
    ".vscode/extensions.json": `${JSON.stringify({
      recommendations: ["Noderyxframework.noderyx-language-support"]
    }, null, 2)}\n`,
    ".vscode/settings.json": `${JSON.stringify({
      "files.exclude": {
        "**/node_modules": true,
        "platforms/mobile/www": true,
        "platforms/native": true,
        "platforms/desktop/www": true,
        "platforms/desktop/node_modules": true,
        "public/generated": true
      }
    }, null, 2)}\n`,
    "package.json": JSON.stringify({
      name: requested.toLowerCase(),
      version: "0.1.0",
      private: true,
      type: "module",
      scripts: {
        dev: "noderyx-framework serve --watch",
        live: "noderyx-framework live",
        start: "node server.js",
        "framework:update": "noderyx-framework update",
        qa: "noderyx-framework qa",
        build: "noderyx-framework build resources/views public/generated",
        "cpanel:build": "noderyx-framework cpanel:build",
        "build:native": "noderyx-framework build:native --views=resources/mobile",
        "mobile:builder": "noderyx-framework mobile:builder",
        "native:init": "noderyx-framework native:init",
        "native:android": "noderyx-framework native:run android",
        "native:ios": "noderyx-framework native:run ios",
        "native:start": "noderyx-framework native:start",
        "build:mobile": "noderyx-framework build:mobile",
        "mobile:init": "noderyx-framework mobile:init",
        "mobile:android": "noderyx-framework mobile:run android",
        "mobile:ios": "noderyx-framework mobile:run ios",
        "build:desktop": "noderyx-framework build:desktop",
        "desktop:init": "noderyx-framework desktop:init",
        "desktop:run": "noderyx-framework desktop:run",
        "desktop:windows": "noderyx-framework desktop:package windows",
        "desktop:mac": "noderyx-framework desktop:package mac",
        "editor:install": "noderyx-framework editor:install",
        migrate: "noderyx-framework migrate",
        seed: "noderyx-framework db:seed"
      },
      dependencies: {
        "noderyx-framework": frameworkDependency
      },
      engines: { node: ">=26" }
    }, null, 2) + "\n",
    "server.js": `import { ai, bearerToken, loadEnvironment, loadPackages, noderyx, registerMobileUi } from "noderyx-framework";
import { fileURLToPath } from "node:url";
import { HomeController } from "./app/Controllers/HomeController.js";

loadEnvironment();
const { default: config } = await import("./noderyx.config.js");

const app = noderyx({
  requireAppKey: true,
  name: config.app.name,
  environment: config.app.environment,
  debug: config.app.debug,
  cache: config.cache,
  views: fileURLToPath(new URL("./resources/views", import.meta.url)),
  public: fileURLToPath(new URL("./public", import.meta.url)),
  security: {
    ...config.security,
    cors: config.security.cors.length
      ? { origins: config.security.cors, credentials: true }
      : null
  }
});

app.provide("ai", ai(config.ai));

app.get("/", HomeController.handle("index"));
app.get("/health", HomeController.handle("health"));

// Mobile Studio (/mobile-studio) edits the theme, text, and flags of installed
// apps. Set MOBILE_STUDIO_TOKEN (16+ characters) to allow changes; without it
// the studio is read-only. Swap in your own check, e.g. an admin session.
registerMobileUi(app, config, {
  authorize: process.env.MOBILE_STUDIO_TOKEN ? bearerToken(process.env.MOBILE_STUDIO_TOKEN) : null
});
await loadPackages(app, config.packages, { config });

// Phusion Passenger (cPanel) may hand the application a unix socket path in
// PORT instead of a number, so only treat a numeric value as a TCP port.
const requestedPort = String(process.env.PORT ?? 3000);
const socketPath = /^\\d+$/.test(requestedPort) ? null : requestedPort;
const host = process.env.HOST ?? "0.0.0.0";
const port = Number(requestedPort);
let closing = false;

if (socketPath) app.listen(socketPath, () => console.log(\`Listening on \${socketPath}\`));
else {
  let bindAttempts = 0;
  const server = app.listen(port, host, () => console.log(\`Running at http://localhost:\${port}\`));
  server.on("error", (error) => {
    // A watch restart can fire before the old process frees the socket. Retry
    // the same port instead of moving the app to a different one, which would
    // leave the browser tab you already opened pointing at nothing.
    if (!closing && error.code === "EADDRINUSE" && bindAttempts++ < 20) {
      setTimeout(() => server.listen(port, host), 250).unref();
      return;
    }
    console.error(\`Server error: \${error.message}\`);
    process.exit(1);
  });
  const stop = () => {
    if (closing) return;
    closing = true;
    server.close(() => process.exit(0));
    // The dev live-reload stream never ends on its own and would block close.
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
`,
    "app/Controllers/HomeController.js": `import { Controller } from "noderyx-framework";

export class HomeController extends Controller {
  async index() {
    return this.render("home", {
      siteName: process.env.SITE_NAME ?? "${requested}",
      siteUrl: process.env.SITE_URL ?? "http://localhost:3000",
      description: process.env.SITE_DESCRIPTION ?? "Built with Noderyx Framework."
    });
  }

  async health() {
    return this.json({ status: "ok", runtime: "Node.js" });
  }
}
`,
    "resources/views/home.noderframe": `html lang="en"
  head
    meta charset="utf-8"
    meta name="viewport" content="width=device-width, initial-scale=1"
    meta name="description" content="{{description}}"
    link rel="canonical" href="{{siteUrl}}"
    title "{{siteName}}"
    link rel="stylesheet" href="/public/cool.css"
  body
    main.cool-container.cool-welcome.cool-stack
      span.cool-badge "Noderyx Framework"
      h1 "{{siteName}}"
      p.cool-muted "{{description}}"
    script src="/public/untitled-live.js" defer=""
`,
    "resources/mobile/home.noderframe": nativeScreenTemplate("home", "Mobile Home"),
    "resources/mobile/settings.noderframe": nativeScreenTemplate("settings", "Settings"),
    "noderyx.config.js": `import { envBoolean, envList, envNumber, securityProfile, solutionProfile } from "noderyx-framework";

const type = (process.env.DB_TYPE ?? "${database}").toLowerCase();
const profile = solutionProfile(process.env.APP_PROFILE ?? "${profile.name}");
const selectedSecurity = securityProfile(process.env.SECURITY_PROFILE ?? profile.security.profile ?? "standard");
const aiProviderName = (process.env.AI_PROVIDER ?? "openai").toLowerCase();
const aiProvider = aiProviderName === "claude" ? "anthropic" : aiProviderName;
const usingClaude = aiProvider === "anthropic";

export default {
  app: {
    name: process.env.APP_NAME ?? "${requested}",
    environment: process.env.NODE_ENV ?? "development",
    debug: envBoolean("APP_DEBUG", process.env.NODE_ENV !== "production"),
    url: process.env.APP_URL ?? "http://localhost:3000",
    timezone: process.env.APP_TIMEZONE ?? "UTC",
    locale: process.env.APP_LOCALE ?? "en",
    logLevel: process.env.LOG_LEVEL ?? "info",
    profile: profile.name
  },
  // Local packages under packages/ load automatically. Add published packages here.
  packages: [],
  ai: {
    provider: aiProvider,
    enabled: envBoolean("AI_ENABLED", false),
    apiKey: usingClaude ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY,
    baseURL: usingClaude
      ? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com/v1"
      : process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    model: usingClaude
      ? process.env.ANTHROPIC_MODEL ?? "claude-opus-5"
      : process.env.OPENAI_MODEL ?? "gpt-5.6-sol",
    reasoningEffort: process.env.AI_REASONING_EFFORT ?? "medium",
    verbosity: process.env.AI_VERBOSITY ?? "medium",
    maxOutputTokens: envNumber("AI_MAX_OUTPUT_TOKENS", usingClaude ? 4000 : 1200),
    inputLimit: envNumber("AI_INPUT_LIMIT", 8000),
    timeoutMs: envNumber("AI_TIMEOUT_MS", usingClaude ? 60000 : 30000),
    store: envBoolean("AI_STORE", false),
    fallbacks: envBoolean("ANTHROPIC_FALLBACKS", true),
    instructions: process.env.AI_INSTRUCTIONS ?? "Be practical, concise, and honest."
  },
  database: type === "sqlite"
    ? { type: "sqlite", file: process.env.DB_FILE ?? "storage/database.sqlite" }
    : type.startsWith("post")
    ? { type: "postgres", connectionString: process.env.DATABASE_URL }
    : type.startsWith("mongo")
      ? { type: "mongo", url: process.env.MONGODB_URL, database: process.env.DB_NAME }
      : {
          type: "mysql",
          host: process.env.DB_HOST,
          port: envNumber("DB_PORT", 3306),
          user: process.env.DB_USER ?? "root",
          password: process.env.DB_PASSWORD ?? "",
          database: process.env.DB_NAME,
          connectionLimit: envNumber("DB_POOL_MAX", 10)
        },
  migrations: "database/migrations",
  seeders: "database/seeders",

  cache: {
    driver: process.env.CACHE_DRIVER ?? "memory",
    prefix: process.env.CACHE_PREFIX ?? "noderyx",
    ttl: envNumber("CACHE_TTL", profile.cache.ttl),
    maxItems: envNumber("CACHE_MAX_ITEMS", profile.cache.maxItems),
    staticMaxAge: envNumber("CACHE_STATIC_MAX_AGE", profile.cache.staticMaxAge),
    staleWhileRevalidate: envNumber("CACHE_STALE_WHILE_REVALIDATE", profile.cache.staleWhileRevalidate)
  },

  mail: {
    driver: process.env.MAIL_DRIVER ?? "log",
    host: process.env.MAIL_HOST ?? "127.0.0.1",
    port: envNumber("MAIL_PORT", 1025),
    secure: envBoolean("MAIL_SECURE", false),
    username: process.env.MAIL_USERNAME ?? null,
    password: process.env.MAIL_PASSWORD ?? null,
    from: {
      address: process.env.MAIL_FROM_ADDRESS ?? "hello@example.com",
      name: process.env.MAIL_FROM_NAME ?? process.env.APP_NAME ?? "${requested}"
    }
  },

  security: {
    ...selectedSecurity,
    appKey: process.env.APP_KEY,
    trustProxy: envBoolean("TRUST_PROXY", false),
    bodyLimit: envNumber("REQUEST_BODY_LIMIT", selectedSecurity.bodyLimit ?? profile.security.bodyLimit),
    cors: envList("CORS_ORIGINS"),
    rateLimit: {
      ...selectedSecurity.rateLimit,
      windowMs: envNumber("RATE_LIMIT_WINDOW_MS", selectedSecurity.rateLimit.windowMs ?? 60000),
      max: envNumber("RATE_LIMIT_MAX", selectedSecurity.rateLimit.max ?? profile.security.rateLimitMax)
    },
    session: {
      ...selectedSecurity.session,
      name: process.env.SESSION_COOKIE ?? "noderyx_session",
      maxAge: envNumber("SESSION_MAX_AGE", selectedSecurity.session.maxAge ?? 604800),
      sameSite: process.env.SESSION_SAME_SITE ?? selectedSecurity.session.sameSite ?? "Lax",
      secure: envBoolean("SESSION_SECURE", process.env.NODE_ENV === "production")
    }
  },

  // Android and iOS builds: noderyx mobile:init
  mobile: {
    appId: process.env.MOBILE_APP_ID ?? "com.example.${requested.toLowerCase().replaceAll("-", "")}",
    appName: process.env.MOBILE_APP_NAME ?? "${requested}",
    views: "resources/views",
    public: "public",
    entry: "home",
    out: "platforms/mobile",
    // The packaged app has no server of its own, so point it at your API.
    apiUrl: process.env.MOBILE_API_URL ?? null,
    // Installed apps fetch theme, text, flags, and screens published from the
    // web app (Mobile Studio at /mobile-studio), so no store release is needed.
    remoteUi: true,
    // Several apps from one project. Each gets its own screens
    // (resources/mobile/<name>), app ID, and Android/iOS projects under
    // platforms/mobile/<name>. Add one with: noderyx mobile:app <name>
    // apps: {
    //   customer: { appId: "com.example.customer", appName: "Example" },
    //   admin: { appId: "com.example.admin", appName: "Example Admin" },
    //   partner: { appId: "com.example.partner", appName: "Example Partner" }
    // },
    data: {
      siteName: process.env.SITE_NAME ?? "${requested}",
      siteUrl: process.env.SITE_URL ?? "http://localhost:3000",
      description: process.env.SITE_DESCRIPTION ?? "Built with Noderyx Framework."
    }
  },

  // Native Android and iOS: noderyx native:init
  // Screens draw real platform widgets. There is no WebView.
  native: {
    appId: process.env.MOBILE_APP_ID ?? "com.example.${requested.toLowerCase().replaceAll("-", "")}",
    appName: process.env.MOBILE_APP_NAME ?? "${requested}",
    views: "resources/mobile",
    out: "platforms/native",
    entry: "home",
    // The app has no server of its own, so point it at yours.
    apiUrl: process.env.MOBILE_API_URL ?? null
  },

  // Windows and macOS apps: noderyx desktop:init
  // App ID, name, views, and API URL fall back to the mobile block.
  desktop: {
    out: "platforms/desktop",
    window: { width: 1200, height: 800, minWidth: 720, minHeight: 480 }
  }
};
`,
    ".env.example": `# Application
NODE_ENV=development
APP_PROFILE=${profile.name}
APP_DEBUG=true
APP_KEY=
APP_NAME="${requested}"
APP_URL=http://localhost:3000
APP_TIMEZONE=UTC
APP_LOCALE=en
LOG_LEVEL=debug
# Record failed and slow requests in .noderyx/qa for "npm run qa". The development
# server does this by itself; set true to record in production, false to stop.
# QA_COLLECT=true
SITE_NAME="${requested}"
SITE_URL=http://localhost:3000
SITE_DESCRIPTION="${profile.description}"
# Your logo as a PNG, used for icons, shared links, and search engines.
# Without this, public/logo.png is used if it exists: npx noderyx logo my-logo.png
# SITE_LOGO=public/logo.png
# SITE_LOGO_BACKGROUND="#ffffff"
HOST=0.0.0.0
PORT=3000

# AI (optional; keep the API key server-side)
# AI_PROVIDER selects which credential block is used: openai or anthropic (claude).
AI_ENABLED=false
AI_PROVIDER=openai

# Used when AI_PROVIDER=openai
OPENAI_API_KEY=
OPENAI_MODEL=gpt-5.6-sol
OPENAI_BASE_URL=https://api.openai.com/v1

# Used when AI_PROVIDER=anthropic (Claude)
# Thinking tokens count toward AI_MAX_OUTPUT_TOKENS: raise it to 4000 or more,
# or set AI_REASONING_EFFORT=none, to avoid truncated answers.
ANTHROPIC_API_KEY=
ANTHROPIC_MODEL=claude-opus-5
ANTHROPIC_BASE_URL=https://api.anthropic.com/v1
ANTHROPIC_FALLBACKS=true

AI_REASONING_EFFORT=medium
AI_VERBOSITY=medium
AI_MAX_OUTPUT_TOKENS=1200
AI_INPUT_LIMIT=8000
AI_TIMEOUT_MS=30000
AI_STORE=false
AI_INSTRUCTIONS="Be practical, concise, and honest."

# Database
DB_TYPE=${database}
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=root
DB_PASSWORD=
DB_NAME=${requested.replaceAll("-", "_")}
DB_POOL_MIN=0
DB_POOL_MAX=10
# Used when DB_TYPE=sqlite
DB_FILE=storage/database.sqlite
DATABASE_URL=postgresql://user:password@localhost:5432/database
MONGODB_URL=mongodb://localhost:27017

# Cache
CACHE_DRIVER=memory
CACHE_PREFIX=noderyx
CACHE_TTL=${profile.cache.ttl}
CACHE_MAX_ITEMS=${profile.cache.maxItems}
CACHE_STATIC_MAX_AGE=${profile.cache.staticMaxAge}
CACHE_STALE_WHILE_REVALIDATE=${profile.cache.staleWhileRevalidate}

# Email (log is safe for development; SMTP packages consume these settings)
MAIL_DRIVER=log
MAIL_HOST=127.0.0.1
MAIL_PORT=1025
MAIL_SECURE=false
MAIL_USERNAME=
MAIL_PASSWORD=
MAIL_FROM_ADDRESS=hello@example.com
MAIL_FROM_NAME="${requested}"

# Security and sessions
SECURITY_PROFILE=${profile.security.profile ?? "standard"}
TRUST_PROXY=false
CORS_ORIGINS=
REQUEST_BODY_LIMIT=${profile.security.bodyLimit}
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=${profile.security.rateLimitMax}
SESSION_COOKIE=noderyx_session
SESSION_MAX_AGE=${profile.name === "trading" ? 3600 : 604800}
SESSION_SAME_SITE=${profile.name === "trading" ? "Strict" : "Lax"}
# Empty uses secure cookies in production and allows local HTTP development.
SESSION_SECURE=

# Mobile and native
MOBILE_APP_ID=com.example.${requested.toLowerCase().replaceAll("-", "")}
MOBILE_APP_NAME="${requested}"
MOBILE_API_URL=
# Allows changes in Mobile Studio (/mobile-studio). 16+ random characters.
MOBILE_STUDIO_TOKEN=
`,
    ".gitignore": `# Dependencies and package-manager caches
node_modules/
.npm/
.pnpm-store/
.yarn/cache/
.yarn/unplugged/

# Environment files and local secrets
.env
.env.*
!.env.example
*.pem
*.key
*.p12
*.pfx
*.jks
*.keystore
*.mobileprovision
google-services.json
GoogleService-Info.plist

# Logs, diagnostics, tests, and coverage
*.log
npm-debug.log*
yarn-debug.log*
yarn-error.log*
pnpm-debug.log*
logs/
coverage/
.nyc_output/
test-results/
playwright-report/
qa-results/

# Noderyx generated output and local recovery data
.noderyx/
public/generated/
platforms/mobile/www/
platforms/mobile/*/www/
storage/mobile-ui/
storage/*.sqlite*
platforms/native/
platforms/desktop/www/
platforms/desktop/node_modules/
platforms/desktop/dist/

# Written on the server by deploy.sh; can hold a GitHub token
deployment/deploy.config

# General build output and temporary files
dist/
build/
out/
tmp/
temp/
.cache/
*.tmp
*.temp
*.tsbuildinfo

# Expo and React Native
.expo/
.expo-shared/
web-build/
metro-cache/
react-native-packager-cache-*

# Android/Gradle output (keep Android source and project settings)
.gradle/
android/.gradle/
android/local.properties
android/**/build/
android/captures/
android/.idea/
*.hprof

# iOS/Xcode output (keep iOS source and project files)
ios/Pods/
ios/build/
ios/DerivedData/
ios/**/xcuserdata/
ios/**/*.xcuserstate
ios/.symlinks/
DerivedData/

# IDE and operating-system state
.idea/
*.iml
.vscode/*.local.json
.vscode/.ropeproject/
.DS_Store
.AppleDouble
.LSOverride
Thumbs.db
Desktop.ini
$RECYCLE.BIN/
`,
    "Procfile": "web: node server.js\n",
    "Dockerfile": `FROM node:26-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
EXPOSE 3000
USER node
CMD ["node", "server.js"]
`,
    "README.md": `# ${requested}

Generated with the Noderyx **${profile.label}** profile.

\`\`\`powershell
npm install
npm run dev
\`\`\`
`
  };

  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(target, name), contents, { flag: "wx" });
  }

  // A project starts with its own signing key, so nothing is ever signed with
  // a shared or example value.
  await writeFile(
    join(target, ".env"),
    files[".env.example"].replace(/^APP_KEY=$/m, `APP_KEY=${generateKey()}`),
    { flag: "wx" }
  );

  await writeFile(
    join(target, "public/cool.css"),
    await readFile(join(frameworkRoot, "public/cool.css"))
  );
  await writeFile(
    join(target, "public/json-viewer.js"),
    await readFile(join(frameworkRoot, "public/json-viewer.js"))
  );
  await writeFile(
    join(target, "public/noderyx-native.js"),
    await readFile(join(frameworkRoot, "public/noderyx-native.js"))
  );
  await writeFile(
    join(target, "public/untitled-live.js"),
    await readFile(join(frameworkRoot, "public/untitled-live.js"))
  );
  // The framework adds these to its pages, so without them every page logs a 404.
  for (const name of ["noderyx-router.js", "error-debug.js"]) {
    await writeFile(join(target, "public", name), await readFile(join(frameworkRoot, "public", name)));
  }
  for (const placeholder of [
    "app/Controllers/.gitkeep",
    "app/Commands/.gitkeep",
    "app/Middleware/.gitkeep",
    "app/Models/.gitkeep",
    "app/Observers/.gitkeep",
    "database/seeders/.gitkeep",
    "database/migrations/.gitkeep",
    "packages/.gitkeep"
  ]) await writeFile(join(target, placeholder), "");

  // deployment/ ships with the project so a cPanel account can update itself
  // with one command once the repository is on GitHub.
  await writeDeploymentKit({ repository: option("repo"), branch: option("branch", "main") }, target);

  console.log(`Created Noderyx project at ${target}`);

  if (!hasFlag("no-install")) {
    console.log("Installing npm dependencies...");
    try {
      // run() routes through cmd.exe on Windows; spawning npm.cmd directly
      // fails with EINVAL on current Node releases.
      await run("npm", ["install"], { cwd: target });
    } catch (error) {
      throw new Error(`npm install failed; the project files were still created. Run "cd ${requested} && npm install" to finish. ${error.message}`);
    }
  }

  console.log(`\nNext:\n  cd ${requested}\n  npm run dev\n\nFor Android and iOS:\n  npm run mobile:init\n  npm run mobile:android\n\nFor Windows and macOS:\n  npm run desktop:init\n  npm run desktop:run\n\nOn cPanel, once this is on GitHub:\n  bash ~/public_html/deployment/deploy.sh init\n  bash ~/public_html/deployment/deploy.sh\n\nA .env with its own APP_KEY was created. Keep it out of version control.`);
}

async function makeController() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:controller UserController");
  const name = className(requested).replace(/Controller$/, "") + "Controller";
  await generate(resolve("app/Controllers"), `${name}.js`, `import { Controller } from "noderyx-framework";

export class ${name} extends Controller {
  async index() {
    return this.json({ message: "${name}.index" });
  }

  async show() {
    return this.json({ id: this.params.id });
  }

  async store() {
    return this.json({ data: this.body }, 201);
  }
}

`);
}

async function makePackage() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:package hello-world");
  const slug = requested.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
  if (!slug) throw new Error("Package name must contain letters or numbers");
  const target = resolve("packages", slug);
  if (existsSync(target)) throw new Error(`Package already exists: ${target}`);
  const npmName = option("package-name", slug);
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(npmName)) throw new Error("Invalid npm package name");

  await mkdir(join(target, "src"), { recursive: true });
  await writeFile(join(target, "package.json"), `${JSON.stringify({
    name: npmName,
    version: "0.1.0",
    private: true,
    type: "module",
    main: "src/index.js",
    peerDependencies: { "noderyx-framework": ">=0.1.0" },
    keywords: ["noderyx", "noderyx-package"]
  }, null, 2)}\n`, { flag: "wx" });
  await writeFile(join(target, "src", "index.js"), `import { definePackage } from "noderyx-framework";

export default definePackage({
  name: "${npmName}",

  register({ app, options }) {
    app.get("/${slug}", ({ json }) => json({
      package: "${npmName}",
      message: options.message ?? "${slug} package is working"
    }));
  },

  async boot({ name }) {
    // Connect services or warm caches after all packages are registered.
    console.log(\`Loaded Noderyx package: \${name}\`);
  }
});
`, { flag: "wx" });
  await writeFile(join(target, "README.md"), `# ${npmName}

Local package generated by Noderyx.

- Provider: \`src/index.js\`
- Example route: \`/${slug}\`
- Package guide: \`docs/PACKAGES.md\` in the framework repository

Local packages are discovered automatically. Restart \`npm run dev\` after
creating the package.
`, { flag: "wx" });
  console.log(`Created Noderyx package at ${target}`);
  console.log(`Route available after restart: /${slug}`);
}

function layoutName(requested) {
  const name = requested.replaceAll("\\", "/").replace(/\.noderframe$/i, "");
  if (!/^\w[\w-]*(?:\/[\w-]+)*$/.test(name)) {
    throw new Error("Layout name may contain letters, numbers, slashes, hyphens, and underscores");
  }
  return name.includes("/") ? name : `layouts/${name}`;
}

async function existingLayout(requested) {
  const layout = layoutName(requested);
  if (!existsSync(resolve("resources/views", `${layout}.noderframe`))) {
    throw new Error(`Layout not found: resources/views/${layout}.noderframe. Create it with: noderyx make:layout ${layout.replace(/^layouts\//, "")}`);
  }
  return layout;
}

/** A layout with its header and footer in files of their own. */
async function makeLayout() {
  const layout = layoutName(positional()[0] ?? "main");
  const views = resolve("resources/views");
  await generate(dirname(join(views, layout)), `${basename(layout)}.noderframe`, `// Used by pages that start with: layout "${layout}" title="Page title" active="home"
html lang="en"
  head
    meta charset="utf-8"
    meta name="viewport" content="width=device-width, initial-scale=1"
    if description
      meta name="description" content="{{description}}"
    title "{{title}} | {{siteName}}"
    link rel="stylesheet" href="/public/cool.css"
    slot head
  body
    include "partials/header"
    main#content.cool-container
      slot
    include "partials/footer"
`);

  const partials = {
    header: `// Sees every variable of the page: title, active, logo, siteName, and shared data.
header.cool-nav-wrap
  nav.cool-container.cool-nav aria-label="Main navigation"
    a.cool-brand href="/" aria-label="{{siteName}} home"
      if logo
        img.cool-brand-logo src="{{logo}}" alt="" width="32" height="32"
      else
        span.cool-brand-mark "N"
      span "{{siteName}}"
    div.cool-nav-links
      if active == "home"
        a href="/" aria-current="page" "Home"
      else
        a href="/" "Home"
`,
    footer: `footer.cool-container
  p.cool-muted "{{siteName}}"
`
  };
  for (const [name, contents] of Object.entries(partials)) {
    const file = join(views, "partials", `${name}.noderframe`);
    if (existsSync(file)) console.log(`Kept ${file}`);
    else await generate(dirname(file), basename(file), contents);
  }
  console.log(`\nUse it in a page:\n  layout "${layout}" title="About" active="about"\n\nOr create one: noderyx make:view about --layout${layout === "layouts/main" ? "" : `=${layout.replace(/^layouts\//, "")}`}`);
}

/** An error page of the project's own; the framework's stays untouched. */
async function makeError() {
  const key = (positional()[0] ?? "").toLowerCase();
  if (!ERROR_KEY.test(key)) throw new Error("Example: noderyx make:error 404 (or 4xx, 5xx, or default for every error)");
  const views = resolve("resources/views");
  const target = join(views, "errors", `${key}.noderframe`);
  if (existsSync(target)) {
    throw new Error(`You already have resources/views/errors/${key}.noderframe. To keep it and use another view, add this to server.js: app.errorPage(${/^\d/.test(key) && !key.endsWith("xx") ? key : `"${key}"`}, "pages/my-error")`);
  }

  const content = `section.cool-hero
  div
    span.cool-badge "{{status}}"
    h1 "{{title}}"
    p.cool-muted "{{message}}"
    a.cool-btn href="/" "Back home"
`;
  let source;
  if (hasFlag("layout") || option("layout")) {
    const layout = await existingLayout(option("layout", "main"));
    source = `layout "${layout}"\n\n${content}`;
  } else {
    source = `html lang="en"
  head
    meta charset="utf-8"
    meta name="viewport" content="width=device-width, initial-scale=1"
    meta name="robots" content="noindex"
    title "{{status}} | {{siteName}}"
    link rel="stylesheet" href="/public/cool.css"
  body
    main.cool-container
${content.replace(/^(?=.)/gm, "      ")}`;
  }
  await generate(dirname(target), basename(target), source);
  const sample = /^\d{3}$/.test(key) ? key : key === "5xx" ? "500" : "404";
  console.log(`Preview it while npm run dev is running: /__noderyx/errors/${sample}`);
}

async function makeView() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:view dashboards/admin");
  const normalized = requested.replaceAll("\\", "/").replace(/\.(noderframe|untitled)$/i, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(normalized) || normalized.includes("..")) {
    throw new Error("View name may contain letters, numbers, slashes, hyphens, and underscores");
  }
  const target = resolve("resources/views", `${normalized}.noderframe`);

  // The layout is optional: without --layout the page is a whole document.
  if (hasFlag("layout") || option("layout")) {
    const layout = await existingLayout(option("layout", "main"));
    await generate(dirname(target), basename(target), `layout "${layout}" title="${basename(normalized)}" active="${basename(normalized)}"

section.cool-hero
  h1 "{{title}}"
  p.cool-muted "Built with Noderyx Framework."
`);
    return;
  }

  await generate(dirname(target), basename(target), `html lang="en"
  head
    meta charset="utf-8"
    meta name="viewport" content="width=device-width, initial-scale=1"
    title "${basename(normalized)}"
    link rel="stylesheet" href="/public/cool.css"
  body
    main.cool-container.cool-hero
      h1 "${basename(normalized)}"
      p.cool-muted "Built with Noderyx Framework."
`);
}

async function makeModel() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:model User");
  const name = className(requested);
  const table = option("table", `${name.toLowerCase()}s`);
  await generate(resolve("app/Models"), `${name}.js`, `import { Model } from "noderyx-framework";

export class ${name} extends Model {
  static table = "${table}";
  static primaryKey = "id";
  static fillable = [];
}
`);
}

/** `noderyx logo my-logo.png` installs a logo; without a file it reports. */
async function siteLogo() {
  const config = await loadOptionalConfig();
  const publicRoot = config.mobile?.public ?? "public";
  const [source] = positional();
  const target = resolve(publicRoot, DEFAULT_LOGO);
  const path = source ? resolve(source) : logoPath(undefined, publicRoot);
  if (!path) {
    console.log("This project uses the default Noderyx icons. Use your own with: noderyx logo my-logo.png");
    return;
  }
  if (!existsSync(path)) throw new Error(`Logo not found: ${path}`);
  const file = await readFile(path);
  const logo = createLogo(file, { background: logoBackground() });
  if (source && path !== target) {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file);
  }
  console.log(`${source ? "Your logo is now" : "Your logo is"} ${relative(process.cwd(), source ? target : path)} (${logo.width}×${logo.height}, background ${logo.background}).`);
  if (Math.min(logo.width, logo.height) < 512) console.warn("It is smaller than 512×512, so large icons will look soft.");
  if (source && process.env.SITE_LOGO && logoPath(undefined, publicRoot) !== target) console.warn(`SITE_LOGO in .env still points to ${process.env.SITE_LOGO}. Remove it to use the new logo.`);
  if (/^https?:\/\/(localhost|127\.)|^$/.test(process.env.SITE_URL ?? "")) console.warn("Set SITE_URL to your public address, so shared links and search engines can find the logo.");
  console.log("The website uses it straight away. Rebuild mobile and desktop apps to update theirs.");
}

const MATRIX_DIRECTORY = "resources/matrix";

async function makeMatrix() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:matrix Shop");
  const name = className(requested);
  const file = `${name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()}.matrix`;
  await generate(resolve(MATRIX_DIRECTORY), file, matrixTemplate(name));
  console.log(`Next: noderyx matrix:sync creates its tables. Then add this to server.js:

  import { connect, loadMatrix } from "noderyx-framework";
  const db = await connect(config.database);
  await loadMatrix(app, "${MATRIX_DIRECTORY}/${file}", { db, console: "/console" });`);
}

/** The .matrix files named on the command line, or all of the project's. */
async function matrixModels() {
  let files = positional();
  if (!files.length) {
    const found = existsSync(resolve(MATRIX_DIRECTORY)) ? await readdir(resolve(MATRIX_DIRECTORY)) : [];
    files = found.filter((name) => name.endsWith(".matrix")).sort().map((name) => `${MATRIX_DIRECTORY}/${name}`);
  }
  if (!files.length) throw new Error(`No .matrix files in ${MATRIX_DIRECTORY}. Create one with: noderyx make:matrix Shop`);
  return Promise.all(files.map(async (file) => ({ file, model: parseMatrix(await readFile(resolve(file), "utf8"), { file }) })));
}

async function matrixCheck() {
  for (const { file, model } of await matrixModels()) {
    const { name, warnings, ...counts } = describeMatrix(model);
    console.log(`${file} is valid (${name}): ${Object.entries(counts).map(([label, count]) => `${count} ${label}`).join(", ")}`);
    for (const warning of warnings) console.warn(`  ${file}:${warning.line} ${warning.message}`);
  }
}

async function matrixSync() {
  const models = await matrixModels();
  await withDatabase(async (db) => {
    for (const { file, model } of models) {
      const system = new MatrixSystem(model, db);
      const { steps, notes } = hasFlag("dry-run") ? await system.plan() : await system.sync();
      console.log(steps.length ? `${file}: ${hasFlag("dry-run") ? "would run" : "done"}` : `${file}: already up to date`);
      for (const step of steps) console.log(`  ${step.label}${hasFlag("dry-run") ? `\n    ${step.sql.replaceAll("\n", "\n    ")}` : ""}`);
      for (const note of notes) console.log(`  note: ${note}`);
    }
  });
}

async function makeMiddleware() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:middleware Authenticate");
  const name = className(requested).replace(/Middleware$/, "") + "Middleware";
  await generate(resolve("app/Middleware"), `${name}.js`, `export class ${name} {
  async handle(context, next) {
    // Inspect context.request, context.params, context.body, or context.query here.
    return next();
  }
}
`);
}

async function makeObserver() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:observer UserObserver");
  const name = className(requested).replace(/Observer$/, "") + "Observer";
  await generate(resolve("app/Observers"), `${name}.js`, `export class ${name} {
  async creating(values) {}
  async created(model) {}
  async updating(payload) {}
  async updated(model) {}
  async deleting(id) {}
  async deleted(id) {}
}
`);
}

async function makeCommand() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:command SendReports");
  const name = className(requested).replace(/Command$/, "") + "Command";
  const signature = option("signature", requested
    .replace(/Command$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1:$2")
    .toLowerCase());
  await generate(resolve("app/Commands"), `${name}.js`, `export default {
  name: "${signature}",
  description: "Describe what this command does",
  async run(args) {
    console.log("Running ${signature}", args);
  }
};
`);
}

async function runCustomCommand() {
  const [requested, ...commandArgs] = positional();
  if (!requested) throw new Error("Example: noderyx run reports:send");
  const directory = resolve("app/Commands");
  if (!existsSync(directory)) throw new Error("No app/Commands directory found");
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const definition = (await import(`${pathToFileURL(join(directory, entry.name)).href}?t=${Date.now()}`)).default;
    if (definition?.name !== requested) continue;
    if (typeof definition.run !== "function") throw new Error(`${entry.name} must define run(args)`);
    await definition.run(commandArgs);
    return;
  }
  throw new Error(`Command not found: ${requested}`);
}

async function makeSeeder() {
  const [requested] = positional();
  if (!requested) throw new Error("Example: noderyx make:seeder UserSeeder");
  const name = className(requested).replace(/Seeder$/, "") + "Seeder";
  const config = await loadConfig();
  await generate(resolve(config.seeders ?? "database/seeders"), `${name}.js`, `export async function run(db) {
  // SQL: await db.query("INSERT INTO users (email) VALUES (?)", ["admin@example.com"]);
  // MongoDB: await db.collection("users").insertOne({ email: "admin@example.com" });
  console.log("Running ${name} on", db.kind);
}
`);
}

async function makeMigration() {
  const [name] = positional();
  if (!name) throw new Error("Provide a migration name, for example: noderyx make:migration create_users");
  const config = await loadConfig();
  const directory = resolve(config.migrations ?? "database/migrations");
  await mkdir(directory, { recursive: true });
  const timestamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const safeName = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const target = join(directory, `${timestamp}_${safeName}.js`);
  const inferredTable = safeName.replace(/^(create|add|alter)_/, "").replace(/_table$/, "") || "records";
  const table = option("table", inferredTable);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error("Invalid table name");
  const template = `export async function up(db) {
  if (db.kind === "mongo") {
    await db.createCollection("${table}").catch(() => {});
    return;
  }

  await db.query(\`
    CREATE TABLE ${table} (
      id INTEGER PRIMARY KEY,
      email VARCHAR(255) NOT NULL UNIQUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  \`);
}

export async function down(db) {
  if (db.kind === "mongo") {
    await db.collection("${table}").drop().catch(() => {});
    return;
  }

  await db.query("DROP TABLE ${table}");
}
`;
  await writeFile(target, template, { flag: "wx" });
  console.log(`Created ${target}`);
}

function help() {
  console.log(`
Noderyx Framework CLI

  noderyx new <project> [--profile=${solutionProfiles.join("|")}] [--database=mysql] [--local] [--no-install]
  noderyx serve [--watch] [--no-qa] [--port=3000] [--host=0.0.0.0]
  noderyx live [port|auto] [--host=0.0.0.0] [--strict-port]
  noderyx port:check [port] [--host=0.0.0.0]
  noderyx build [views-directory] [output-directory]
  noderyx update [version|tag] [--dry-run] [--no-test]

  Quality checks (web, mobile, native, and desktop)
  noderyx qa [--target=all|web,mobile,native,desktop] [--strict] [--all]
             [--run] [--no-tests]                                 # start the app, build the apps, run tests
             [--fix]                                              # repair what has one right answer
             [--json] [--out=report.md|report.json] [--url=http://localhost:3000] [--no-save]
  noderyx qa --explain[=<code>]                                    # why it matters, with an example
  noderyx qa:projects <folder...> [--out=report.md]                # every Noderyx project in those folders

  Shared hosting (cPanel, runs from public_html without Setup Node.js App)
  noderyx cpanel:build [--mode=passenger|proxy|static] [--user=account] [--dir=public_html]
                       [--with-modules] [--repo=owner/name] [--branch=main]
                       [--node=/opt/alt/alt-nodejs20/root/usr/bin/node] [--port=3000] [--out=platforms/cpanel]
  noderyx cpanel:file <htaccess|check|install|deploy|deploy.sh|config|workflow> [--mode=passenger] [--user=account]
  noderyx cpanel:deploy-script [--repo=owner/name] [--branch=main] [--dir=public_html] [--workflow]
                       # writes deployment/deploy.sh, run on the server as:
                       #   bash ~/public_html/deployment/deploy.sh

  Native Android and iOS (real platform widgets, no WebView)
  noderyx native:init [--app-id=com.example.app] [--app-name=Name] [--no-install]
  noderyx native:run <android|ios>
  noderyx native:start [--clear]
  noderyx build:native [--views=views] [--out=native] [--entry=home]
  noderyx mobile:builder [--views=resources/mobile] [--no-install]  # standalone; no WebView
  noderyx mobile:make <name> [--title=Title]                       # native screen

  Several apps from one project (customer, admin, partner...)
  noderyx mobile:app <name> [--app-id=com.example.admin] [--app-name=Name]
  noderyx mobile:apps
  Add --app=<name> to any mobile or native command. Builds without it cover every app.
  Edit theme, text, and flags of installed apps from the web app at /mobile-studio.

  Packaged web build (Cool.css in a native shell)
  noderyx build:mobile [--app-id=com.example.app] [--app-name=Name] [--entry=home]
  noderyx mobile:ui:init [--views=resources/mobile]                # source only
  noderyx make:mobile-view <name> [--title=Title] [--views=resources/mobile]
  noderyx mnoderframe:run [file] [--port=4173] [--host=127.0.0.1]
  noderyx editor:install [--editor=vscode|cursor|vscodium]
  noderyx mobile:init [android] [ios] [--no-install]
  noderyx mobile:add <android|ios>
  noderyx mobile:sync [android] [ios]
  noderyx mobile:open <android|ios>
  noderyx mobile:run <android|ios> [--target=<device>] [--live-reload=http://192.168.1.10:3000]

  Desktop apps for Windows and macOS (Electron)
  noderyx desktop:init [--no-install]
  noderyx desktop:run [--live-reload=http://localhost:3000]
  noderyx desktop:package [windows] [mac] [linux] [all]           # mac requires macOS
  noderyx build:desktop [--app-id=com.example.app] [--app-name=Name] [--api-url=https://...]
  noderyx desktop:workflow                                        # GitHub Actions for both

  noderyx spark:key [--show] [--force]
  noderyx hash <password>

  noderyx logo [my-logo.png]                                       # your logo for icons, sharing, and search

  Noderyx Matrix: a whole system from one file (docs/MATRIX.md)
  noderyx make:matrix <name>                                       # resources/matrix/<name>.matrix
  noderyx matrix:check [file...]                                   # find mistakes without starting the app
  noderyx matrix:sync [file...] [--dry-run]                        # create missing tables and columns

  noderyx make:controller <name>
  noderyx make:package <name> [--package-name=@scope/name]
  noderyx make:view <name> [--layout[=main]]
  noderyx make:layout [name]                                       # optional layout, header, and footer files
  noderyx make:error <404|4xx|5xx|default> [--layout[=main]]       # your own error page
  noderyx make:model <name> [--table=users]
  noderyx make:migration <name> [--table=users]
  noderyx make:middleware <name>
  noderyx make:observer <name>
  noderyx make:command <name> [--signature=reports:send]
  noderyx make:seeder <name>
  noderyx run <command> [...arguments]
  noderyx migrate
  noderyx migrate:status
  noderyx migrate:rollback [--steps=1]
  noderyx db:seed [--class=UserSeeder]
  noderyx help

From this repository use: npm run noderyx -- <command>
`);
}

try {
  if (command === "new" || command === "create") await scaffoldProject();
  else if (command === "update" || command === "self:update" || command === "framework:update") await frameworkUpdate();
  else if (command === "serve") await serve();
  else if (command === "live") await serve(true);
  else if (command === "port:check" || command === "port:status") await checkPort();
  else if (command === "build") await build();
  else if (command === "qa" || command === "check") await qaCheck();
  else if (command === "qa:projects" || command === "qa:collect") await qaProjects();
  else if (command === "cpanel:build" || command === "build:cpanel" || command === "deploy:cpanel") await cpanelBuild();
  else if (command === "cpanel:file" || command === "cpanel:htaccess") await cpanelFile();
  else if (command === "cpanel:deploy-script" || command === "deploy:init" || command === "cpanel:deploy") await cpanelDeployScript();
  else if (command === "build:mobile" || command === "mobile:build") await buildAllMobile();
  else if (command === "mobile:app" || command === "make:mobile-app") await makeMobileApp();
  else if (command === "mobile:apps") await listMobileApps();
  else if (command === "mnoderframe:run" || command === "mobile:preview") await runMobileFrame();
  else if (command === "editor:install") await installEditorSupport();
  else if (command === "build:native") await buildNativeScreens();
  else if (command === "native:init") await nativeInit();
  else if (command === "native:run") await nativeRun();
  else if (command === "native:start") await nativeStart();
  else if (command === "spark:key") await sparkKey();
  else if (command === "key:generate") {
    console.warn("[Noderyx] key:generate is deprecated; use the Noderyx command spark:key.");
    await sparkKey();
  }
  else if (command === "hash") await hashCommand();
  else if (command === "build:desktop" || command === "desktop:build") await buildDesktopApp();
  else if (command === "desktop:init") await desktopInit();
  else if (command === "desktop:run" || command === "desktop:start") await desktopRun();
  else if (command === "desktop:package" || command === "desktop:dist") await desktopPackage();
  else if (command === "desktop:workflow") await desktopWorkflowFile();
  else if (command === "mobile:init") await mobileInit();
  else if (command === "mobile:add") await mobileAdd();
  else if (command === "mobile:sync") await mobileSync();
  else if (command === "mobile:open") await mobileOpen();
  else if (command === "mobile:run") await mobileRun();
  else if (command === "mobile:ui:init") await initMobileUi();
  else if (command === "mobile:builder") await mobileBuilder();
  else if (command === "make:mobile-view" || command === "mobile:make") await makeMobileView();
  else if (command === "make:controller") await makeController();
  else if (command === "make:package" || command === "package:make") await makePackage();
  else if (command === "make:view" || command === "make:page") await makeView();
  else if (command === "make:model") await makeModel();
  else if (command === "make:migration") await makeMigration();
  else if (command === "logo") await siteLogo();
  else if (command === "make:layout") await makeLayout();
  else if (command === "make:error") await makeError();
  else if (command === "make:matrix") await makeMatrix();
  else if (command === "matrix:check") await matrixCheck();
  else if (command === "matrix:sync") await matrixSync();
  else if (command === "make:middleware") await makeMiddleware();
  else if (command === "make:observer") await makeObserver();
  else if (command === "make:command") await makeCommand();
  else if (command === "make:seeder") await makeSeeder();
  else if (command === "run") await runCustomCommand();
  else if (command === "migrate") {
    await withDatabase(async (db, directory) => {
      const applied = await migrate(db, directory);
      console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Nothing to migrate.");
    });
  } else if (command === "migrate:status") {
    await withDatabase(async (db, directory) => {
      for (const item of await migrationStatus(db, directory)) {
        console.log(`${item.applied ? "Ran    " : "Pending"} ${item.name}`);
      }
    });
  } else if (command === "migrate:rollback") {
    await withDatabase(async (db, directory) => {
      const reverted = await rollback(db, directory, Number(option("steps", 1)));
      console.log(reverted.length ? `Rolled back: ${reverted.join(", ")}` : "Nothing to roll back.");
    });
  } else if (command === "db:seed") {
    await withDatabase(async (db, _migrations, seeders) => {
      const completed = await runSeeders(db, seeders, option("class"));
      console.log(completed.length ? `Seeded: ${completed.join(", ")}` : "No seeders found.");
    });
  } else if (command === "help" || command === "--help" || command === "-h") {
    help();
  } else {
    console.error(`Unknown command: ${command}`);
    help();
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Noderyx error: ${error.message}`);
  process.exitCode = 1;
}
