import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { DESKTOP_ORIGIN, desktopOptions } from "../desktop.js";
import { mobileAppConfig, mobileApps, mobileOptions, platformDirectory } from "../mobile.js";
import { NATIVE_DEFAULTS } from "../native.js";
import { display, filesBelow } from "./files.js";

const CONFIG = "noderyx.config.js";
const PLACEHOLDER_ID = /^com\.(?:example|noderyx)\b/i;
const LOCAL_HOST = /^(?:localhost|127\.|0\.0\.0\.0|\[?::1)/;
const SECRET_NAME = /secret|passw|private_?key|api_?key|token/i;

async function viewRoutes(root, directory) {
  const folder = resolve(root, directory);
  const files = await filesBelow(folder, (file) => [".noderframe", ".untitled"].includes(extname(file)));
  return new Set(files.map((file) => display(folder, file).replace(/\.\w+$/, "")));
}

function checkApi({ add, code, name, options, origins, cors, links, routes }) {
  const { apiUrl } = options;
  if (!apiUrl) {
    const outside = links.filter(({ tag }) => tag === "a").filter((link) => {
      const path = link.path.replace(/^\/|\/$/g, "");
      return path && path !== options.entry && !routes.has(path);
    });
    if (outside.length) {
      const examples = [...new Set(outside.map((link) => link.path))];
      add("warning", "app-server-links", `The ${name} app has no server address, so ${examples.length} server page${examples.length === 1 ? "" : "s"} it links to will not open (${examples.slice(0, 3).join(", ")}${examples.length > 3 ? ", ..." : ""}).`, `Set ${code}.apiUrl to your https:// site, or build the app from its own views folder.`);
    }
    return;
  }
  let url;
  try { url = new URL(apiUrl); } catch {
    add("error", "app-api-url", `${code}.apiUrl is not a full web address.`, "Use a value such as https://api.example.com.");
    return;
  }
  if (LOCAL_HOST.test(url.hostname)) add("warning", "app-api-url", `${code}.apiUrl points to this computer, which an installed ${name} app cannot reach.`, "Use your public https:// address for release builds.");
  else if (url.protocol !== "https:") add("warning", "app-api-url", `${code}.apiUrl uses http://, which Android, iOS, and the app's secure origin block.`, "Serve the API over https://.");

  if (!origins.length) return; // native apps send no Origin header
  const allowed = Array.isArray(cors) ? cors : cors?.origins ?? [];
  const missing = origins.filter((origin) => !allowed.includes(origin) && !allowed.includes("*"));
  if (missing.length) add("warning", "app-cors", `The server does not allow requests from the ${name} app (${missing.join(", ")}).`, `Add to .env on the server: CORS_ORIGINS=${[...allowed, ...missing].join(",")}`);
}

function checkIdentity(add, code, options) {
  if (PLACEHOLDER_ID.test(options.appId)) add("warning", "app-id-placeholder", `${code} still uses the sample app ID ${options.appId}. Stores reject it, and it cannot change after release.`, "Set your own reverse-domain ID, for example com.yourcompany.app.");
  if (options.liveReloadUrl) add("warning", "app-live-reload", `${code}.liveReloadUrl is set, so release builds would load your development server.`, "Remove it from the config and pass --live-reload on the command line instead.");
}

/**
 * Check the packaged mobile, native, and desktop builds. A platform is checked
 * once its project exists or when it is asked for by name, so a web-only
 * project is not told about app stores.
 */
export async function inspectPlatforms({ config, root, requested, links, manifest, add: report }) {
  const checked = [];
  const skipped = [];
  const names = mobileApps(config);
  const seenIds = new Map();

  for (const target of ["mobile", "native", "desktop"]) {
    const variants = target === "desktop" || !names.length ? [null] : names;
    let active = requested.has(target);

    for (const name of variants) {
      const code = name ? `mobile.apps.${name}` : target;
      const add = (severity, issueCode, message, fix, file = CONFIG) => report({ severity, code: issueCode, target, file, line: 1, message, fix });
      let options;
      try {
        const resolved = name ? mobileAppConfig(config, name) : config;
        if (target === "mobile") options = mobileOptions(resolved);
        else if (target === "desktop") {
          // Defaults such as the entry view live in the nested web bundle options.
          const desktop = desktopOptions(resolved);
          options = { ...desktop.web, ...desktop };
        }
        else options = { ...NATIVE_DEFAULTS, ...(resolved.native ?? {}) };
      } catch (error) {
        if (config[target]) add("error", "app-config", `The ${target} build stops with: ${error.message}`, `Correct the ${code} block in ${CONFIG}.`);
        continue;
      }
      const started = target === "mobile"
        ? ["android", "ios"].some((platform) => existsSync(resolve(root, platformDirectory(options, platform)))) || existsSync(resolve(root, options.out, "www"))
        : existsSync(resolve(root, options.out));
      if (!started && !requested.has(target)) continue;
      active = true;

      const routes = await viewRoutes(root, options.views);
      if (!routes.has(options.entry)) add("error", "app-entry", `The ${target} app opens "${options.entry}", but ${options.views} has no such view.`, `Create ${options.views}/${options.entry}.noderframe or change ${code}.entry.`);
      checkIdentity(add, code, options);
      if (target === "mobile") {
        if (seenIds.has(options.appId)) add("error", "app-id-duplicate", `${code} and ${seenIds.get(options.appId)} share the app ID ${options.appId}, so installing one replaces the other.`, "Give each app its own appId.");
        seenIds.set(options.appId, code);
      }

      const usesWebViews = resolve(root, options.views) === resolve(root, config.views ?? "resources/views");
      const origins = target === "mobile" ? [`${options.androidScheme}://localhost`, "capacitor://localhost"]
        : target === "desktop" ? [DESKTOP_ORIGIN] : [];
      checkApi({ add, code, name: target, options, origins, cors: config.security?.cors, links: usesWebViews && target !== "native" ? links : [], routes });

      const secrets = Object.entries(options.data ?? {}).filter(([key, value]) => SECRET_NAME.test(key) && value).map(([key]) => key);
      if (secrets.length) add("error", "app-bundled-secret", `${code}.data puts ${secrets.join(", ")} inside the installed app, where anyone can read it.`, "Keep secrets on the server and let the app call a route that uses them.");

      if (target === "desktop") {
        const { window } = options;
        if (window.minWidth > window.width || window.minHeight > window.height) add("warning", "desktop-window", `The desktop window opens at ${window.width}x${window.height}, smaller than its minimum ${window.minWidth}x${window.minHeight}.`, "Make desktop.window.width and height at least minWidth and minHeight.");
        if (options.devTools === true) add("warning", "desktop-devtools", "desktop.devTools is on, so customers can open developer tools in the released app.", "Remove it: the default turns developer tools on only while developing.");
        const version = options.version ?? manifest?.version;
        if (!/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(version ?? "")) add("error", "desktop-version", "The desktop installer needs a version such as 1.0.0.", "Set version in package.json, or desktop.version in noderyx.config.js.", "package.json");
      }
    }
    (active ? checked : skipped).push(target);
  }
  return { checked, skipped };
}
