/**
 * Runs in its own process, started by run.js with the project as its working
 * folder: the builders and noderyx.config.js both read from there.
 *
 *   node build-check.js <scratch folder> <result file> <targets>
 */
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildDesktop } from "../desktop.js";
import { buildMobile, mobileAppConfig, mobileApps } from "../mobile.js";
import { buildNative } from "../native.js";

const [, , scratch, resultFile, targets] = process.argv;
if (existsSync(".env")) process.loadEnvFile(".env");
const { default: config = {} } = await import(pathToFileURL(resolve("noderyx.config.js")).href);

const results = [];
const quiet = () => {};
const apps = mobileApps(config);
for (const target of targets.split(",").filter(Boolean)) {
  for (const app of target === "desktop" || !apps.length ? [null] : apps) {
    const out = join(scratch, target, app ?? "app");
    const result = { target, app, ok: true, pages: 0 };
    try {
      if (target === "mobile") result.pages = (await buildMobile(mobileAppConfig(config, app), { out, capacitor: false }, quiet)).pages.length;
      else if (target === "native") result.pages = (await buildNative(mobileAppConfig(config, app), { out }, quiet)).screens.length;
      else result.pages = (await buildDesktop(config, { out }, quiet)).pages.length;
    } catch (error) {
      result.ok = false;
      result.message = error.message;
    }
    results.push(result);
  }
}
await writeFile(resultFile, JSON.stringify(results));
