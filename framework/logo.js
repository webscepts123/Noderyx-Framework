import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { inflateSync } from "node:zlib";
import { drawnByNoderyx, encodePng, noderyxIcon, noderyxSplash } from "./icons.js";
import { escapeHtml } from "./renderers/html.js";

/**
 * One PNG logo becomes every picture a site needs: the browser tab icon, the
 * phone home screen, the installed apps, the card shown when a link is shared,
 * and the logo search engines read. Resizing is done here, in plain
 * JavaScript, so there is no image library to install.
 */

export const DEFAULT_LOGO = "logo.png";
const MAX_SIDE = 4096;
const MAX_BYTES = 10 * 1024 * 1024;
const WORKING_SIDE = 1024; // the largest icon any platform asks for
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const WHITE = [255, 255, 255];
const NIGHT = [9, 11, 20];

// Interlaced files hold seven smaller pictures: x, y, step across, step down.
const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function paeth(left, up, corner) {
  const estimate = left + up - corner;
  const a = Math.abs(estimate - left);
  const b = Math.abs(estimate - up);
  const c = Math.abs(estimate - corner);
  return a <= b && a <= c ? left : b <= c ? up : corner;
}

/** Decode any standard PNG to `{ width, height, data }`, with RGBA bytes. */
export function decodePng(file) {
  if (file.length > MAX_BYTES) throw new Error("the logo must be smaller than 10 MB");
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw new Error("the logo must be a PNG image; export JPG, SVG, or WebP artwork as PNG first");

  let header = null;
  let palette = null;
  let transparency = null;
  const compressed = [];
  for (let offset = 8; offset + 12 <= file.length;) {
    const length = file.readUInt32BE(offset);
    const type = file.toString("latin1", offset + 4, offset + 8);
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length) break;
    if (type === "IHDR" && length === 13) header = body;
    else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") compressed.push(body);
    else if (type === "IEND") break;
    offset += length + 12;
  }
  if (!header || !compressed.length) throw new Error("the PNG file is damaged or incomplete");

  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, color, , , interlace] = header.subarray(8);
  if (!width || !height || !DEPTHS[color]?.includes(depth) || interlace > 1 || (color === 3 && !palette)) throw new Error("the PNG file is damaged");
  if (width > MAX_SIDE || height > MAX_SIDE) throw new Error(`the logo is ${width}×${height}; use at most ${MAX_SIDE}×${MAX_SIDE} pixels`);

  const bits = CHANNELS[color] * depth;
  const step = Math.max(1, bits >> 3);
  const passes = (interlace ? PASSES : [[0, 0, 1, 1]])
    .map(([x, y, across, down]) => ({ x, y, across, down, columns: Math.ceil((width - x) / across), rows: Math.ceil((height - y) / down) }))
    .filter((pass) => pass.columns > 0 && pass.rows > 0);
  const expected = passes.reduce((total, pass) => total + (Math.ceil(pass.columns * bits / 8) + 1) * pass.rows, 0);
  let raw;
  // The cap stops a small file from unpacking into gigabytes.
  try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected + 1024 }); } catch { throw new Error("the PNG file is damaged"); }
  if (raw.length < expected) throw new Error("the PNG file is damaged or incomplete");

  const data = Buffer.alloc(width * height * 4);
  const scale = depth < 8 ? 255 / (2 ** depth - 1) : 1;
  let position = 0;
  for (const pass of passes) {
    const stride = Math.ceil(pass.columns * bits / 8);
    let previous = Buffer.alloc(stride);
    for (let row = 0; row < pass.rows; row += 1) {
      const filter = raw[position];
      const line = raw.subarray(position + 1, position + 1 + stride);
      position += stride + 1;
      if (filter > 4) throw new Error("the PNG file is damaged");
      if (filter) {
        for (let index = 0; index < stride; index += 1) {
          const left = index >= step ? line[index - step] : 0;
          const up = previous[index];
          const corner = index >= step ? previous[index - step] : 0;
          line[index] += filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
        }
      }
      previous = line;

      // Sample `n` of a row as stored; 16-bit values keep their high byte.
      const sample = (n) => (depth === 8 ? line[n] : depth === 16 ? line[n * 2]
        : (line[(n * depth) >> 3] >> (8 - depth - ((n * depth) & 7))) & (2 ** depth - 1));
      const exact = (n) => (depth === 16 ? line.readUInt16BE(n * 2) : sample(n));
      for (let column = 0; column < pass.columns; column += 1) {
        const target = ((pass.y + row * pass.down) * width + pass.x + column * pass.across) * 4;
        const n = column * CHANNELS[color];
        if (color === 3) {
          const entry = sample(n);
          data[target] = palette[entry * 3];
          data[target + 1] = palette[entry * 3 + 1];
          data[target + 2] = palette[entry * 3 + 2];
          data[target + 3] = transparency?.[entry] ?? 255;
        } else if (color === 0 || color === 4) {
          data.fill(Math.round(sample(n) * scale), target, target + 3);
          data[target + 3] = color === 4 ? sample(n + 1) : transparency?.length >= 2 && exact(n) === transparency.readUInt16BE(0) ? 0 : 255;
        } else {
          for (let channel = 0; channel < 3; channel += 1) data[target + channel] = sample(n + channel);
          data[target + 3] = color === 6 ? sample(n + 3)
            : transparency?.length >= 6 && [0, 1, 2].every((channel) => exact(n + channel) === transparency.readUInt16BE(channel * 2)) ? 0 : 255;
        }
      }
    }
  }
  return { width, height, data };
}

/** Which source pixels, and how much of each, make up one resized pixel. */
function weights(from, to) {
  const ratio = from / to;
  return Array.from({ length: to }, (_, index) => {
    const parts = [];
    if (ratio >= 1) {
      const start = index * ratio;
      const end = Math.min(from, start + ratio);
      for (let pixel = Math.floor(start); pixel < end; pixel += 1) {
        const share = (Math.min(end, pixel + 1) - Math.max(start, pixel)) / (end - start);
        if (share > 0) parts.push([pixel, share]);
      }
    } else {
      const center = Math.max(0, Math.min(from - 1, (index + 0.5) * ratio - 0.5));
      const pixel = Math.floor(center);
      parts.push([pixel, 1 - (center - pixel)]);
      if (pixel + 1 < from) parts.push([pixel + 1, center - pixel]);
    }
    return parts;
  });
}

/** Resize, weighting colour by opacity so clear pixels leave no dark edge. */
function resize(image, width, height) {
  if (image.width === width && image.height === height) return image;
  const across = weights(image.width, width);
  const down = weights(image.height, height);
  const rows = new Float32Array(width * image.height * 4);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const target = (y * width + x) * 4;
      for (const [pixel, share] of across[x]) {
        const source = (y * image.width + pixel) * 4;
        const alpha = image.data[source + 3] * share;
        rows[target] += image.data[source] * alpha;
        rows[target + 1] += image.data[source + 1] * alpha;
        rows[target + 2] += image.data[source + 2] * alpha;
        rows[target + 3] += alpha;
      }
    }
  }
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const total = [0, 0, 0, 0];
      for (const [pixel, share] of down[y]) {
        const source = (pixel * width + x) * 4;
        for (let channel = 0; channel < 4; channel += 1) total[channel] += rows[source + channel] * share;
      }
      const target = (y * width + x) * 4;
      if (total[3] > 0) for (let channel = 0; channel < 3; channel += 1) data[target + channel] = Math.min(255, Math.round(total[channel] / total[3]));
      data[target + 3] = Math.min(255, Math.round(total[3]));
    }
  }
  return { width, height, data };
}

function fit(image, width, height) {
  const ratio = Math.min(width / image.width, height / image.height);
  return resize(image, Math.max(1, Math.round(image.width * ratio)), Math.max(1, Math.round(image.height * ratio)));
}

/** The logo centred on a canvas; without a background the rest stays clear. */
function compose(image, width, height, share, background, tag) {
  const picture = fit(image, width * share, height * share);
  const left = Math.round((width - picture.width) / 2);
  const top = Math.round((height - picture.height) / 2);
  return encodePng(width, height, (x, y) => {
    const inside = x >= left && x < left + picture.width && y >= top && y < top + picture.height;
    const source = inside ? ((y - top) * picture.width + x - left) * 4 : -1;
    const alpha = inside ? picture.data[source + 3] : 0;
    if (!background) return inside ? [picture.data[source], picture.data[source + 1], picture.data[source + 2], alpha] : [0, 0, 0, 0];
    const mix = (channel) => (alpha ? Math.round((picture.data[source + channel] * alpha + background[channel] * (255 - alpha)) / 255) : background[channel]);
    return [mix(0), mix(1), mix(2), 255];
  }, { tag });
}

/**
 * A background the logo can be seen on. Solid artwork continues its own edge
 * colour; clear artwork gets white, or a dark tone when the logo is light.
 */
function chooseBackground({ width, height, data }) {
  const corners = [0, width - 1, (height - 1) * width, height * width - 1].map((pixel) => data.subarray(pixel * 4, pixel * 4 + 4));
  if (corners.every((corner) => corner[3] > 250)) {
    return { color: [0, 1, 2].map((channel) => Math.round(corners.reduce((sum, corner) => sum + corner[channel], 0) / 4)), solid: true };
  }
  let light = 0;
  let visible = 0;
  for (let index = 0; index < data.length; index += 4) {
    light += (data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114) * data[index + 3];
    visible += data[index + 3];
  }
  if (!visible) throw new Error("the logo is completely transparent");
  return { color: light / visible > 190 ? NIGHT : WHITE, solid: false };
}

function parseColor(value) {
  if (!value) return null;
  const match = String(value).match(/^#?([0-9a-f]{6})$/i);
  if (!match) throw new Error(`the logo background must be a colour such as #ffffff, not ${value}`);
  return [0, 2, 4].map((index) => Number.parseInt(match[1].slice(index, index + 2), 16));
}

/** Wrap a PNG in the .ico container that /favicon.ico is expected to be. */
function ico(png, size) {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = size;
  header[7] = size;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, png]);
}

/** Everything drawn from one logo file. Pictures are made when first used. */
export function createLogo(file, { background } = {}) {
  const decoded = decodePng(file);
  const chosen = chooseBackground(decoded);
  const color = parseColor(background) ?? chosen.color;
  const image = Math.max(decoded.width, decoded.height) > WORKING_SIDE ? fit(decoded, WORKING_SIDE, WORKING_SIDE) : decoded;
  const square = decoded.width === decoded.height;
  const cache = new Map();
  const once = (name, make) => {
    if (!cache.has(name)) cache.set(name, make());
    return cache.get(name);
  };
  const version = createHash("sha256").update(file).update(color.join()).digest("hex").slice(0, 10);
  const draw = (width, height, share, fill) => compose(image, width, height, share, fill, version);
  const logo = {
    width: decoded.width,
    height: decoded.height,
    version,
    background: `#${color.map((value) => value.toString(16).padStart(2, "0")).join("")}`,
    icon: (size) => once(`icon-${size}`, () => draw(size, size, 1, null)),
    // iOS paints clear areas black, and rounds the corners itself.
    opaque: (size) => once(`opaque-${size}`, () => draw(size, size, chosen.solid && square ? 1 : 0.8, color)),
    // Android may crop to a circle of 80%; a square of 56% always fits in it.
    maskable: (size) => once(`maskable-${size}`, () => draw(size, size, 0.56, color)),
    splash: (size) => once(`splash-${size}`, () => draw(size, size, 0.3, color)),
    social: () => once("social", () => draw(1200, 630, 0.6, color)),
    favicon: () => once("favicon", () => ico(logo.icon(48), 48))
  };
  return logo;
}

/** File name under /public/icons → picture. */
export function logoIcon(logo, name) {
  const pictures = {
    "icon-192.png": () => logo.icon(192),
    "icon-512.png": () => logo.icon(512),
    "icon-maskable-512.png": () => logo.maskable(512),
    "apple-touch-icon.png": () => logo.opaque(180),
    "social.png": () => logo.social()
  };
  return Object.hasOwn(pictures, name) ? pictures[name]() : null;
}

/** Where the logo is: the setting, SITE_LOGO, or public/logo.png if present. */
export function logoPath(setting, publicRoot = "public") {
  if (setting === false) return null;
  const root = resolve(publicRoot);
  const chosen = setting || process.env.SITE_LOGO;
  if (!chosen) return existsSync(resolve(root, DEFAULT_LOGO)) ? resolve(root, DEFAULT_LOGO) : null;
  // "/public/logo.png" is how a view writes it; on disk that is public/.
  const address = String(chosen).replaceAll("\\", "/").match(/^\/public\/(.+)$/);
  return address ? resolve(root, address[1]) : resolve(chosen);
}

export const logoBackground = (setting) => setting || process.env.SITE_LOGO_BACKGROUND || undefined;

/**
 * The server's logo. The file is checked again after a few seconds, so a new
 * logo appears without a restart, and a bad file never takes the site down.
 */
export class LogoSource {
  constructor({ file, background, publicRoot, recheck = 5000 }) {
    Object.assign(this, { setting: file, background, publicRoot, recheck, stamp: undefined, checked: -Infinity, value: null });
  }

  get current() {
    if (performance.now() - this.checked < this.recheck) return this.value;
    this.checked = performance.now();
    const path = logoPath(this.setting, this.publicRoot);
    const info = path ? statSync(path, { throwIfNoEntry: false }) : null;
    const stamp = path ? `${path}:${info?.mtimeMs}:${info?.size}` : null;
    if (stamp === this.stamp) return this.value;
    this.stamp = stamp;
    try {
      if (path && !info?.isFile()) throw new Error("the file does not exist");
      this.value = path ? createLogo(readFileSync(path), { background: logoBackground(this.background) }) : null;
    } catch (error) {
      // Keep the last good logo; an upload may still be in progress.
      console.error(`[Noderyx] Could not use the logo ${path}: ${error.message}`);
    }
    return this.value;
  }
}

/** The logo for an app build. Here a bad file stops the build. */
export async function buildLogo({ logo, logoBackground: background, public: publicRoot = "public" } = {}) {
  const path = logoPath(logo, publicRoot);
  if (!path) return null;
  try {
    return createLogo(await readFile(path), { background: logoBackground(background) });
  } catch (error) {
    throw new Error(`Could not use the logo ${relative(process.cwd(), path).split(sep).join("/")}: ${error.code === "ENOENT" ? "the file does not exist" : error.message}`);
  }
}

/** Whether two PNG files show the same picture, however they were packed. */
function samePicture(left, right) {
  try { return decodePng(left).data.equals(decodePng(right).data); } catch { return false; }
}

/**
 * Write generated artwork, but never over a picture the project supplied.
 * Returns "written", "current", or "kept".
 */
export async function writeArtwork(target, logo, draw, drawDefault) {
  if (existsSync(target)) {
    const file = await readFile(target);
    const tag = drawnByNoderyx(file);
    if (tag === (logo?.version ?? "default")) return "current";
    // Before 1.0 the default artwork carried no tag; recognise it by its looks.
    if (!tag && !(logo && samePicture(file, drawDefault()))) return "kept";
  }
  await writeFile(target, draw());
  return "written";
}

const DEFAULTS = {
  icon: noderyxIcon,
  opaque: noderyxIcon,
  maskable: (size) => noderyxIcon(size, { maskable: true }),
  splash: noderyxSplash
};

/**
 * Write a set of app pictures: `{ "icon.png": ["opaque", 1024] }`. Returns the
 * names that now show the logo, or the default when there is none.
 */
export async function writeAppArtwork(directory, logo, pictures, log = () => {}) {
  const ours = [];
  for (const [name, [kind, size]] of Object.entries(pictures)) {
    const drawDefault = () => DEFAULTS[kind](size);
    const result = await writeArtwork(join(directory, name), logo, logo ? () => logo[kind](size) : drawDefault, drawDefault);
    if (result !== "kept") ours.push(name);
    else if (logo) log(`Kept your own ${name}. Delete it to use the logo instead.`);
  }
  return ours;
}

/** Origin and path of the public site, or null when it is not set up. */
function siteAddress(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href.replace(/\/+$/, "") : null;
  } catch { return null; }
}

/**
 * Tell browsers, social networks, and search engines about the logo. Tags the
 * page already has are left alone.
 */
export function injectLogo(html, { logo, iconPath, siteName, siteUrl, home = false, nonce = "" }) {
  if (!logo || !/<\/head>/i.test(html)) return html;
  const address = siteAddress(siteUrl);
  const picture = (name) => `${iconPath}/${name}?v=${logo.version}`;
  const has = (pattern) => pattern.test(html);
  const tags = [];
  if (!has(/<link[^>]+rel="(?:shortcut )?icon"/i)) tags.push(`<link rel="icon" href="${picture("icon-192.png")}" sizes="192x192" type="image/png">`);
  if (!has(/<link[^>]+rel="apple-touch-icon/i)) tags.push(`<link rel="apple-touch-icon" href="${picture("apple-touch-icon.png")}">`);
  // Social networks and search engines only accept complete addresses.
  if (address) {
    if (!has(/<meta[^>]+property="og:image"/i)) {
      tags.push(
        `<meta property="og:image" content="${escapeHtml(address + picture("social.png"))}">`,
        '<meta property="og:image:width" content="1200">',
        '<meta property="og:image:height" content="630">',
        `<meta property="og:image:alt" content="${escapeHtml(siteName)}">`
      );
      if (!has(/<meta[^>]+name="twitter:card"/i)) tags.push('<meta name="twitter:card" content="summary_large_image">');
    }
    if (home && !has(/"@type"\s*:\s*"Organization"/)) {
      const organization = { "@context": "https://schema.org", "@type": "Organization", name: siteName, url: address, logo: address + picture("icon-512.png") };
      tags.push(`<script type="application/ld+json"${nonce ? ` nonce="${nonce}"` : ""}>${JSON.stringify(organization).replaceAll("<", "\\u003c")}</script>`);
    }
  }
  return html.replace(/<\/head>/i, () => `${tags.join("")}</head>`);
}
