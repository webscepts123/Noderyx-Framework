import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { buildDesktop, buildMobile, createLogo, decodePng, encodePng, injectPwa, noderyx, noderyxIcon, noderyxSplash } from "../framework/index.js";
import { initNativeProject } from "../framework/native.js";

const CLI = fileURLToPath(new URL("../framework/cli.js", import.meta.url));
const RED = [220, 20, 40, 255];
const square = (color, size = 64) => encodePng(size, size, () => color);
/** A dot in the middle of a clear canvas. */
const dot = (color, size = 64) => encodePng(size, size, (x, y) => (Math.hypot(x - size / 2, y - size / 2) < size / 3 ? color : [0, 0, 0, 0]));
const pixel = (png, x, y) => {
  const { width, height, data } = decodePng(png);
  const index = (Math.floor(y * (height - 1)) * width + Math.floor(x * (width - 1))) * 4;
  return [...data.subarray(index, index + 4)];
};

function png({ width, height, depth, color, interlace = 0, rows, extra = [] }) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    const check = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    ...extra.map(([type, data]) => chunk(type, Buffer.from(data))),
    chunk("IDAT", deflateSync(Buffer.from(rows.flat()))), chunk("IEND", Buffer.alloc(0))
  ]);
}

test("PNG files of every kind are decoded", () => {
  const pixels = (options) => [...decodePng(png(options)).data];
  assert.deepEqual(pixels({ width: 2, height: 1, depth: 8, color: 2, rows: [[0, 1, 2, 3, 4, 5, 6]] }), [1, 2, 3, 255, 4, 5, 6, 255]);
  assert.deepEqual(pixels({ width: 2, height: 1, depth: 8, color: 4, rows: [[0, 9, 128, 7, 0]] }), [9, 9, 9, 128, 7, 7, 7, 0]);
  assert.deepEqual(pixels({ width: 1, height: 1, depth: 16, color: 6, rows: [[0, 1, 99, 2, 99, 3, 99, 4, 99]] }), [1, 2, 3, 4]);
  assert.deepEqual(pixels({ width: 3, height: 1, depth: 1, color: 0, rows: [[0, 0b10100000]] }), [255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
  assert.deepEqual(pixels({ width: 3, height: 1, depth: 2, color: 3, rows: [[0, 0b00011000]], extra: [["PLTE", [1, 1, 1, 2, 2, 2, 3, 3, 3]], ["tRNS", [0, 50]]] }), [1, 1, 1, 0, 2, 2, 2, 50, 3, 3, 3, 255]);
  assert.deepEqual(pixels({ width: 2, height: 1, depth: 8, color: 0, rows: [[0, 7, 8]], extra: [["tRNS", [0, 7]]] }), [7, 7, 7, 0, 8, 8, 8, 255]);
  // Filters: sub, up, average, and Paeth, one row each.
  assert.deepEqual(pixels({ width: 2, height: 4, depth: 8, color: 0, rows: [[1, 10, 5], [2, 1, 1], [3, 10, 10], [4, 1, 1]] }).filter((_, index) => index % 4 === 0), [10, 15, 11, 16, 15, 25, 16, 26]);
  // Interlaced 2×2: the first, sixth, and seventh passes.
  assert.deepEqual(pixels({ width: 2, height: 2, depth: 8, color: 0, interlace: 1, rows: [[0, 1], [0, 2], [0, 3, 4]] }).filter((_, index) => index % 4 === 0), [1, 2, 3, 4]);
});

test("files that are not usable PNGs are refused with a reason", () => {
  assert.throws(() => decodePng(Buffer.from("<svg/>")), /must be a PNG image/);
  assert.throws(() => decodePng(square(RED).subarray(0, 60)), /damaged/);
  assert.throws(() => decodePng(png({ width: 9000, height: 9000, depth: 8, color: 0, rows: [[0]] })), /at most 4096/);
  assert.throws(() => decodePng(png({ width: 2, height: 2, depth: 8, color: 0, rows: [Array(100_000).fill(0)] })), /damaged/, "a file that unpacks to more than its size");
  assert.throws(() => createLogo(square([0, 0, 0, 0])), /completely transparent/);
  assert.throws(() => createLogo(dot(RED), { background: "red" }), /colour such as #ffffff/);
});

test("each picture shows the logo on a background it can be seen on", () => {
  const dark = createLogo(dot([20, 20, 30, 255]));
  assert.equal(dark.background, "#ffffff");
  assert.equal(createLogo(dot([250, 250, 250, 255])).background, "#090b14");
  assert.equal(createLogo(square(RED)).background, "#dc1428");
  assert.equal(createLogo(dot(RED), { background: "#112233" }).background, "#112233");

  assert.equal(pixel(dark.icon(192), 0, 0)[3], 0, "browser icons stay clear");
  assert.deepEqual(pixel(dark.opaque(180), 0, 0), [255, 255, 255, 255]);
  assert.deepEqual(pixel(dark.maskable(512), 0.5, 0.5), [20, 20, 30, 255]);
  const social = decodePng(dark.social());
  assert.deepEqual([social.width, social.height], [1200, 630]);
  assert.deepEqual([...dark.favicon().subarray(0, 8)], [0, 0, 1, 0, 1, 0, 48, 48]);

  const wide = createLogo(encodePng(200, 50, () => RED));
  assert.equal(pixel(wide.icon(192), 0.5, 0)[3], 0, "a wide logo is not stretched");
  assert.deepEqual(pixel(wide.icon(192), 0.5, 0.5), RED);
});

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), "noderyx-logo-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, "public"));
  await mkdir(join(root, "views"));
  await writeFile(join(root, "public/cool.css"), "");
  await writeFile(join(root, "views/home.noderframe"), `html\n  head\n    title "x"\n  body\n    if logo\n      img src="{{logo}}" alt=""\n    else\n      b "N"\n    i "{{siteName}}"\n`);
  return root;
}

async function serve(t, root, options = {}) {
  const app = noderyx({ views: join(root, "views"), public: join(root, "public"), name: "Acme & Co", url: "https://acme.example/", environment: "test", security: { appKey: "logo-test-key-that-is-long-enough", rateLimit: false }, ...options });
  app.get("/", ({ render }) => render("home"));
  app.get("/about", ({ render }) => render("home"));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return async (path) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { accept: "text/html" } });
    const body = Buffer.from(await response.arrayBuffer());
    return { status: response.status, type: response.headers.get("content-type"), body, text: body.toString() };
  };
}

test("a logo reaches icons, shared links, search engines, and views, and can be changed live", async (t) => {
  const root = await folder(t);
  const get = await serve(t, root);
  const before = await get("/");
  assert.match(before.text, /<b>N<\/b>/);
  assert.doesNotMatch(before.text, /og:image|ld\+json/);

  await writeFile(join(root, "public/logo.png"), square(RED));
  const { text } = await get("/");
  const version = text.match(/icon-192\.png\?v=(\w+)/)[1];
  assert.equal(text.match(/rel="icon"/g).length, 1);
  assert.equal(text.match(/rel="apple-touch-icon"/g).length, 1);
  assert.ok(text.includes(`<meta property="og:image" content="https://acme.example/public/icons/social.png?v=${version}">`));
  assert.ok(text.includes('<meta name="twitter:card" content="summary_large_image">'));
  assert.ok(text.includes(`<img src="/public/icons/icon-192.png?v=${version}" alt="">`));
  const organization = JSON.parse(text.match(/ld\+json"[^>]*>(.*?)<\/script>/)[1]);
  assert.deepEqual([organization.name, organization.url, organization.logo], ["Acme & Co", "https://acme.example", `https://acme.example/public/icons/icon-512.png?v=${version}`]);
  assert.doesNotMatch((await get("/about")).text, /ld\+json/, "the organization belongs on the home page");

  for (const name of ["icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png", "social.png"]) {
    const icon = await get(`/public/icons/${name}?v=${version}`);
    assert.equal(icon.type, "image/png", name);
    assert.deepEqual(pixel(icon.body, 0.5, 0.5), RED, name);
  }
  assert.equal((await get("/favicon.ico")).type, "image/x-icon");
  assert.equal(JSON.parse((await get("/manifest.webmanifest")).text).icons[0].src, `/public/icons/icon-192.png?v=${version}`);

  await writeFile(join(root, "public/logo.png"), square([0, 90, 200, 255], 80));
  const changed = await get("/");
  assert.doesNotMatch(changed.text, new RegExp(version));
  assert.deepEqual(pixel((await get("/public/icons/icon-192.png")).body, 0.5, 0.5), [0, 90, 200, 255]);

  // A broken upload keeps the last good logo.
  t.mock.method(console, "error", () => {});
  await writeFile(join(root, "public/logo.png"), "not a picture");
  assert.equal((await get("/")).status, 200);
  assert.deepEqual(pixel((await get("/public/icons/icon-192.png")).body, 0.5, 0.5), [0, 90, 200, 255]);
});

test("the page's and the project's own icons win", async (t) => {
  const root = await folder(t);
  await writeFile(join(root, "brand.png"), square(RED));
  await writeFile(join(root, "views/home.noderframe"), `html\n  head\n    link rel="icon" href="/public/mine.svg"\n    meta property="og:image" content="https://acme.example/card.jpg"\n  body\n    p "x"\n`);
  await mkdir(join(root, "public/icons"));
  await writeFile(join(root, "public/icons/icon-512.png"), square([1, 2, 3, 255]));
  await writeFile(join(root, "public/favicon.ico"), "ico");
  const get = await serve(t, root, { logo: join(root, "brand.png") });
  const { text } = await get("/");
  assert.equal(text.match(/rel="icon"/g).length, 1);
  assert.equal(text.match(/og:image"/g).length, 1);
  assert.deepEqual(pixel((await get("/public/icons/icon-512.png")).body, 0, 0), [1, 2, 3, 255]);
  assert.equal((await get("/favicon.ico")).text, "ico");
  // Without a logo too, the default must not override a page's own icon.
  assert.equal(injectPwa('<head><link rel="icon" href="/a.svg"></head>').match(/rel="icon"/g).length, 1);
});

test("without a public address or the app layer the logo still works", async (t) => {
  const root = await folder(t);
  await writeFile(join(root, "public/logo.png"), square(RED));
  const get = await serve(t, root, { pwa: false, url: "not an address" });
  const { text } = await get("/");
  assert.match(text, /rel="icon"/);
  assert.doesNotMatch(text, /og:image|ld\+json|manifest/);
  assert.deepEqual(pixel((await get("/public/icons/icon-192.png")).body, 0.5, 0.5), RED);
});

test("app builds use the logo, follow changes, and keep artwork the project made", async (t) => {
  const previous = process.cwd();
  // Registered first, so it runs before the folder is removed.
  t.after(() => process.chdir(previous));
  const root = await folder(t);
  process.chdir(root);
  const quiet = () => {};
  const config = { mobile: { appId: "com.acme.app", appName: "Acme", views: "views", out: "mobile" }, native: { appId: "com.acme.app", appName: "Acme", views: "views", out: "native", entry: "home" }, desktop: { out: "desktop" } };
  const center = async (file) => pixel(await readFile(join(root, file)), 0.5, 0.5);
  const build = async () => {
    await buildMobile(config, { capacitor: false }, quiet);
    await buildDesktop(config, {}, quiet);
    await initNativeProject(config, {}, quiet);
  };

  // Projects from before 1.0 have untagged default pictures.
  await mkdir(join(root, "native/assets"), { recursive: true });
  const untagged = (file) => { const { width, height, data } = decodePng(file); return encodePng(width, height, (x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)]); };
  await writeFile(join(root, "native/assets/icon.png"), untagged(noderyxIcon(1024)));
  await writeFile(join(root, "native/assets/adaptive-icon.png"), square([5, 5, 5, 255]));
  await writeFile(join(root, "native/assets/splash.png"), noderyxSplash(2048));

  await writeFile(join(root, "public/logo.png"), square(RED));
  await build();
  for (const file of ["mobile/www/public/icons/icon-512.png", "mobile/www/public/icons/splash.png", "desktop/build/icon.png", "native/assets/icon.png", "native/assets/splash.png"]) assert.deepEqual(await center(file), RED, file);
  assert.deepEqual(await center("native/assets/adaptive-icon.png"), [5, 5, 5, 255]);
  await build(); // app.json exists from the first run on
  const { expo } = JSON.parse(await readFile(join(root, "native/app.json"), "utf8"));
  assert.equal(expo.splash.backgroundColor, "#dc1428");
  assert.equal(expo.android.adaptiveIcon.backgroundColor, "#090B14", "the project's own picture keeps its colour");

  await writeFile(join(root, "public/logo.png"), square([0, 200, 0, 255]));
  await build();
  for (const file of ["mobile/www/public/icons/icon-512.png", "desktop/build/icon.png", "native/assets/icon.png"]) assert.deepEqual(await center(file), [0, 200, 0, 255], file);

  await writeFile(join(root, "public/logo.png"), "broken");
  await assert.rejects(buildMobile(config, { capacitor: false }, quiet), /Could not use the logo public\/logo\.png: the logo must be a PNG/);
});

test("noderyx logo installs a PNG and refuses anything else", async (t) => {
  const root = await folder(t);
  const run = (...args) => spawnSync(process.execPath, [CLI, "logo", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, SITE_LOGO: "", SITE_URL: "https://acme.example" } });
  assert.match(run().stdout, /default Noderyx icons/);
  await writeFile(join(root, "bad.png"), "GIF89a");
  const bad = run("bad.png");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /must be a PNG image/);
  assert.equal(existsSync(join(root, "public/logo.png")), false);
  await writeFile(join(root, "mine.png"), square(RED, 512));
  const good = run("mine.png");
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /Your logo is now public[\\/]logo\.png \(512×512, background #dc1428\)/);
  assert.match(run().stdout, /Your logo is public/);
});
