// Image fetch, resize and cache, shared by the signed image proxy and the vision analysis: a (mode, url)
// is fetched once through the egress route and both get the same file. The cache is files under
// <dataDir>/imgcache, or objects in an S3-compatible store when IMAGE_STORE_* is configured.
// The source bytes are kept there too: once an image has been fetched, any later rendition is made
// from the kept copy, so a source (an X mirror, a site) going away no longer breaks its pictures.
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { config, credential } from "../config.ts";
import { guardedFetch, type GuardedResponse } from "../lib/http-fetch.ts";
import { unwrapNitterPicture } from "../lib/image-url.ts";
import { getObject, headObject, putObject, type S3Target } from "../lib/s3.ts";
import { IMAGE_WIDTHS } from "./renditions.ts";

const CACHE_DIR = path.join(config.dataDir, "imgcache");
const OBJECT_PREFIX = "imgcache";
const ORIGINAL_TTL_MS = 60_000;
const ORIGINAL_MAX_BYTES = 32 * 1024 * 1024;
const ORIGINAL_MAX_ENTRIES = 32;
const recentOriginals = new Map<string, { value: GuardedResponse; until: number }>();
let originalBytes = 0;

// Hot prepared renditions (covers, avatars) in RAM so repeated /api/img-proxy requests avoid disk/S3 I/O.
// Only final (non-pendingAnimation) renditions are kept; convertAnimated evicts its key on replacement.
const RENDITION_MEM_MAX_BYTES = 32 * 1024 * 1024;
const RENDITION_MEM_MAX_ENTRIES = 256;
const RENDITION_MEM_MAX_ITEM = 2 * 1024 * 1024;
const renditionMem = new Map<string, PreparedImage>();
let renditionMemBytes = 0;

function readRenditionMem(key: string): PreparedImage | undefined {
  const hit = renditionMem.get(key);
  if (!hit) return undefined;
  renditionMem.delete(key);
  renditionMem.set(key, hit);
  return hit;
}

function writeRenditionMem(key: string, img: PreparedImage): void {
  if (img.pendingAnimation || img.body.length > RENDITION_MEM_MAX_ITEM) return;
  const prev = renditionMem.get(key);
  if (prev) {
    renditionMemBytes -= prev.body.length;
    renditionMem.delete(key);
  }
  while (renditionMem.size >= RENDITION_MEM_MAX_ENTRIES || renditionMemBytes + img.body.length > RENDITION_MEM_MAX_BYTES) {
    const oldest = renditionMem.keys().next().value;
    if (oldest === undefined) break;
    renditionMemBytes -= renditionMem.get(oldest)!.body.length;
    renditionMem.delete(oldest);
  }
  renditionMem.set(key, img);
  renditionMemBytes += img.body.length;
}

function evictRenditionMem(key: string): void {
  const prev = renditionMem.get(key);
  if (!prev) return;
  renditionMemBytes -= prev.body.length;
  renditionMem.delete(key);
}
export interface PreparedImage {
  body: Buffer;
  type: string;
  /** A GIF awaiting background conversion must not hide its replacement behind a multi-day cache. */
  pendingAnimation?: boolean;
}
const inflight = new Map<string, Promise<PreparedImage>>();
const originals = new Map<string, Promise<GuardedResponse>>();
const failures = new Map<string, { until: number; error: unknown }>();

// Responsive candidates and a later lightbox can request the same source in successive turns.
// Keep at most 32 MiB / 32 originals for one minute as well as sharing in-flight downloads.
function pruneOriginals(now: number): void {
  for (const [url, entry] of recentOriginals) {
    if (entry.until <= now) {
      originalBytes -= entry.value.body.length;
      recentOriginals.delete(url);
    }
  }
}

function rememberOriginal(url: string, value: GuardedResponse): void {
  const now = Date.now();
  pruneOriginals(now);
  if (value.body.length > ORIGINAL_MAX_BYTES) return;
  while (recentOriginals.size >= ORIGINAL_MAX_ENTRIES || originalBytes + value.body.length > ORIGINAL_MAX_BYTES) {
    const first = recentOriginals.keys().next().value!;
    originalBytes -= recentOriginals.get(first)!.value.body.length;
    recentOriginals.delete(first);
  }
  recentOriginals.set(url, { value, until: now + ORIGINAL_TTL_MS });
  originalBytes += value.body.length;
}
function original(url: string): Promise<GuardedResponse> {
  pruneOriginals(Date.now());
  const recent = recentOriginals.get(url);
  if (recent) {
    recentOriginals.delete(url);
    recentOriginals.set(url, recent);
    return Promise.resolve(recent.value);
  }
  const failed = failures.get(url);
  if (failed && failed.until > Date.now()) return Promise.reject(failed.error);
  failures.delete(url);
  let job = originals.get(url);
  if (!job) {
    job = loadOriginal(url).then((res) => {
      rememberOriginal(url, res);
      return res;
    }).catch((error: unknown) => {
      // A failed original is not refetched for a minute; this also coalesces failures across signed modes.
      failures.set(url, { until: Date.now() + 60_000, error });
      if (failures.size > 512) failures.delete(failures.keys().next().value!);
      throw error;
    }).finally(() => originals.delete(url));
    originals.set(url, job);
  }
  return job;
}

/** Image hosts that answer a crawler user agent with 403 (allcpp's CDN); they get a plain browser one with their own site as referer. */
const BROWSER_ONLY_HOSTS: Array<{ suffix: string; referer: string }> = [{ suffix: "allcpp.cn", referer: "https://www.allcpp.cn/" }];
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function imageHeaders(url: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "image/avif,image/webp,image/*,*/*;q=0.8" };
  let host = "";
  try { host = new URL(url).hostname; } catch { return headers; }
  const rule = BROWSER_ONLY_HOSTS.find((r) => host === r.suffix || host.endsWith(`.${r.suffix}`));
  return rule ? { ...headers, "user-agent": BROWSER_UA, referer: rule.referer } : headers;
}

async function fetchOriginal(requested: string): Promise<GuardedResponse> {
  // 镜像的 /pic/ 代理直接去 X 的图床取：镜像挂了图也不跟着挂（已签名的旧地址不用改）。
  const url = unwrapNitterPicture(requested) ?? requested;
  const res = await guardedFetch(url, { timeoutMs: 20_000, maxBytes: 15 * 1024 * 1024, headers: imageHeaders(url) });
  if (res.status !== 200) throw new Error(`upstream ${res.status}`);
  return res;
}

/** Where an original is kept: by its real address, so a mirror's /pic/ URL and the pbs.twimg.com one share it. */
function originalKey(url: string): string {
  return cacheKey(unwrapNitterPicture(url) ?? url, "original");
}

/** Only pictures are kept: a 200 that is an HTML block page must not become the image for good. */
async function isPicture(body: Buffer, type: string): Promise<boolean> {
  if (/^image\//i.test(type)) return true;
  if (decodeIco(body)) return true;
  return sharp(body, { limitInputPixels: false }).metadata().then((meta) => !!meta.format, () => false);
}

/** The kept original when there is one; otherwise fetched from the source and kept (best effort). */
async function loadOriginal(url: string): Promise<GuardedResponse> {
  const cache = imageCache();
  const key = originalKey(url);
  const kept = await cache.read(key).catch(() => null);
  if (kept) {
    return { status: 200, url, headers: new Headers({ "content-type": kept.type }), body: kept.body, text: () => kept.body.toString("utf8") };
  }
  const res = await fetchOriginal(url);
  const type = res.headers.get("content-type") ?? "";
  if (await isPicture(res.body, type)) {
    await cache.write(key, { body: res.body, type: type || "application/octet-stream" })
      .catch((error: unknown) => console.warn(`[images] keeping original failed: ${error instanceof Error ? error.message : error}`));
  }
  return res;
}

/**
 * Keeps an image's source bytes in the cache now (publish-time preparation and the backfill), so its
 * renditions never depend on the source again. "kept" when it was already there.
 */
export async function keepOriginal(url: string): Promise<"kept" | "stored"> {
  const cache = imageCache();
  const key = originalKey(url);
  if (await cache.has(key)) return "kept";
  await original(url);
  if (!(await cache.has(key))) throw new Error(`not kept: ${url} did not answer with a picture`);
  return "stored";
}

/** Whether this rendition is already in the cache (a cheap check, without reading it). */
export function hasRendition(url: string, mode: string): Promise<boolean> {
  return imageCache().has(cacheKey(url, mode));
}

/**
 * The largest picture in a Windows icon (favicon.ico), as something sharp reads: PNG entries as they
 * are, 32- and 24-bit bitmap entries as raw RGBA. Other depths are skipped.
 */
export function decodeIco(buf: Buffer): Buffer | { raw: Buffer; width: number; height: number } | null {
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null;
  const entries = Array.from({ length: buf.readUInt16LE(4) }, (_, i) => 6 + i * 16)
    .filter((at) => at + 16 <= buf.length)
    .map((at) => ({ size: buf[at] || 256, bytes: buf.readUInt32LE(at + 8), offset: buf.readUInt32LE(at + 12) }))
    .filter((e) => e.offset + e.bytes <= buf.length)
    .sort((a, b) => b.size - a.size);
  for (const e of entries) {
    const data = buf.subarray(e.offset, e.offset + e.bytes);
    if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return Buffer.from(data);
    if (data.length < 40) continue;
    const width = data.readInt32LE(4);
    const height = Math.abs(data.readInt32LE(8)) / 2;
    const bits = data.readUInt16LE(14);
    if ((bits !== 32 && bits !== 24) || width <= 0 || height <= 0) continue;
    const stride = Math.ceil((width * bits) / 32) * 4;
    const pixels = data.subarray(data.readUInt32LE(0));
    if (pixels.length < stride * height) continue;
    const raw = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      const row = pixels.subarray((height - 1 - y) * stride);
      for (let x = 0; x < width; x++) {
        const p = x * (bits / 8);
        const o = (y * width + x) * 4;
        raw[o] = row[p + 2]!;
        raw[o + 1] = row[p + 1]!;
        raw[o + 2] = row[p]!;
        raw[o + 3] = bits === 32 ? row[p + 3]! : 255;
      }
    }
    return { raw, width, height };
  }
  return null;
}

/** The cached rendition of an image for a mode, fetched and resized on first use. */
export function produceImage(url: string, mode: string): Promise<PreparedImage> {
  const key = `${mode}|${url}`;
  let job = inflight.get(key);
  if (!job) {
    job = produce(url, mode).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

/** The cache key of one (source, mode) rendition: the same hash names the disk file and the object. */
function cacheKey(url: string, mode: string): string {
  return createHash("sha256").update(`${mode}|${url}`).digest("hex");
}

function cachePath(key: string): string {
  return path.join(CACHE_DIR, key.slice(0, 2), key);
}

interface StoredImage {
  body: Buffer;
  type: string;
}

/** One prepared rendition's bytes, wherever the cache keeps them. */
interface ImageCache {
  read(key: string): Promise<StoredImage | null>;
  has(key: string): Promise<boolean>;
  write(key: string, image: StoredImage): Promise<void>;
  /** Replaces body and type in one step, so a reader never sees the new bytes with the old type. */
  replace(key: string, image: StoredImage): Promise<void>;
  prepared(key: string): Promise<boolean>;
  markPrepared(key: string): Promise<void>;
}

const diskCache: ImageCache = {
  async read(key) {
    const file = cachePath(key);
    const [body, type] = await Promise.all([readFile(file).catch(() => null), readFile(`${file}.type`, "utf8").catch(() => null)]);
    return body && type ? { body, type } : null;
  },
  has: (key) => access(`${cachePath(key)}.type`).then(() => true, () => false),
  async write(key, image) {
    const file = cachePath(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, image.body);
    await writeFile(`${file}.type`, image.type);
  },
  async replace(key, image) {
    // A deploy can briefly overlap worker processes; neither may rename the other's temp files.
    const file = cachePath(key);
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, image.body);
    await writeFile(`${tmp}.type`, image.type);
    await rename(tmp, file);
    await rename(`${tmp}.type`, `${file}.type`);
  },
  prepared: (key) => readFile(`${cachePath(key)}.prepared`).then(() => true, () => false),
  markPrepared: (key) => writeFile(`${cachePath(key)}.prepared`, "original"),
};

/** The same cache as objects: the hashed keys under imgcache/, the type as the object's Content-Type. */
function objectCache(store: S3Target): ImageCache {
  const objectKey = (key: string) => `${OBJECT_PREFIX}/${key.slice(0, 2)}/${key}`;
  return {
    read: (key) => getObject(store, objectKey(key)),
    has: (key) => headObject(store, objectKey(key)),
    write: (key, image) => putObject(store, objectKey(key), image.body, image.type),
    // A single PUT is atomic, so replacing a GIF with its prepared WebP needs no temp key.
    replace: (key, image) => putObject(store, objectKey(key), image.body, image.type),
    // The marker is the object-store twin of the disk cache's <key>.prepared file.
    prepared: (key) => headObject(store, `${objectKey(key)}.prepared`),
    markPrepared: (key) => putObject(store, `${objectKey(key)}.prepared`, Buffer.from("original"), "text/plain"),
  };
}

/** The object store when every IMAGE_STORE_* variable is set; development and tests keep the disk. */
function objectStore(): S3Target | null {
  const get = (k: string) => process.env[k] || credential("integrations", k) || null;
  const accessKey = get("IMAGE_STORE_ACCESS_KEY_ID");
  const secretKey = get("IMAGE_STORE_SECRET_ACCESS_KEY");
  const bucket = get("IMAGE_STORE_BUCKET");
  const endpoint = get("IMAGE_STORE_ENDPOINT");
  if (!accessKey || !secretKey || !bucket || !endpoint) return null;
  return { accessKey, secretKey, bucket, endpoint, region: get("IMAGE_STORE_REGION") ?? "auto" };
}

function imageCache(): ImageCache {
  const store = objectStore();
  return store ? objectCache(store) : diskCache;
}

async function cachedImage(cache: ImageCache, key: string, body: Buffer, type: string): Promise<PreparedImage> {
  if (type !== "image/gif") return { body, type };
  if (await cache.prepared(key)) return { body, type };
  const meta = await sharp(body, { animated: true, limitInputPixels: false }).metadata();
  const pixels = (meta.width ?? 0) * (meta.pageHeight ?? 0) * (meta.pages ?? 1);
  // Unsupported large animations are kept as-is; shortening their cache would only add traffic.
  return { body, type, ...(pixels > 0 && pixels <= ANIMATION_MAX_PIXELS ? { pendingAnimation: true } : {}) };
}

async function produce(url: string, mode: string): Promise<PreparedImage> {
  const key = cacheKey(url, mode);
  const mem = readRenditionMem(key);
  if (mem) return mem;
  const cache = imageCache();
  const cached = await cache.read(key);
  if (cached) {
    const result = await cachedImage(cache, key, cached.body, cached.type);
    writeRenditionMem(key, result);
    return result;
  }
  const res = await original(url);
  const image = await resizeImage(res.body, res.headers.get("content-type") ?? "", mode);
  await cache.write(key, image);
  const result = await cachedImage(cache, key, image.body, image.type);
  writeRenditionMem(key, result);
  return result;
}

/** Most frames × pixels an animation may have to be re-encoded (all frames are decoded at once). */
const ANIMATION_MAX_PIXELS = 200_000_000;

/**
 * Replaces a cached animated rendition (GIF passed through on the request path) with an animated
 * WebP at the rendition's width, keeping every frame, its timing and the loop count, when that is
 * clearly smaller. Background work only (media.prepare): decoding all frames is too heavy for a
 * request. Returns the bytes saved (0 when nothing changed).
 */
export async function convertAnimated(url: string, mode: string): Promise<number> {
  const key = cacheKey(url, mode);
  const cache = imageCache();
  const cached = await cache.read(key);
  if (!cached || cached.type !== "image/gif") return 0;
  if (await cache.prepared(key)) return 0;
  const body = cached.body;
  const meta = await sharp(body, { animated: true, limitInputPixels: false }).metadata();
  const frames = meta.pages ?? 1;
  if (!meta.width || !meta.pageHeight || meta.width * meta.pageHeight * frames > ANIMATION_MAX_PIXELS) return 0;
  const width = IMAGE_WIDTHS[mode as keyof typeof IMAGE_WIDTHS] ?? 1600;
  const webp = await sharp(body, { animated: true, limitInputPixels: ANIMATION_MAX_PIXELS })
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: 80, effort: 4, loop: meta.loop ?? 0, ...(meta.delay ? { delay: meta.delay } : {}) })
    .toBuffer().catch(() => null);
  if (!webp || webp.length > body.length * 0.85) {
    // Preparation finished, but this GIF cannot be converted or the original is smaller.
    // Keep it normally cached instead of repeatedly queueing the same immutable source.
    await cache.markPrepared(key);
    evictRenditionMem(key);
    return 0;
  }
  await cache.replace(key, { body: webp, type: "image/webp" });
  evictRenditionMem(key);
  return body.length - webp.length;
}

/** Deterministic output for a signed rendition: the request's Accept header never changes the bytes. */
export async function resizeImage(body: Buffer, upstreamType: string, mode: string): Promise<{ body: Buffer; type: string }> {
  const ico = decodeIco(body);
  const suppliedType = upstreamType.split(";")[0]!.trim().toLowerCase();
  // Google Storage serves some real WebP images as generic binary. Decode their metadata before
  // accepting them; a missing MIME type must not turn HTML/error pages into successful images.
  const binary = suppliedType === "application/octet-stream" || suppliedType === "binary/octet-stream" || suppliedType === "";
  if (!suppliedType.startsWith("image/") && !ico && !binary) throw new Error("upstream is not an image");
  let type = ico ? "image/png" : suppliedType;
  if (/icon$/.test(type) && !ico) throw new Error("unreadable icon");
  const avatar = mode === "avatar" || mode.startsWith("avatar-");
  const width = IMAGE_WIDTHS[mode as keyof typeof IMAGE_WIDTHS] ?? 1600;
  const raw = ico && !Buffer.isBuffer(ico) ? { raw: { width: ico.width, height: ico.height, channels: 4 as const } } : {};
  const input = ico && !Buffer.isBuffer(ico) ? ico.raw : ico ?? body;
  const meta = await sharp(input, { ...raw, failOn: "none" }).metadata();
  if (binary && !ico) {
    if (!meta.mediaType?.startsWith("image/")) throw new Error("upstream is not an image");
    type = meta.mediaType;
  }
  // A large animation can be hundreds of frames: do not silently replace it with a still or decode
  // all its frames on an HTTP request. Keep frame timing, loop count and transparency unchanged.
  if ((meta.pages ?? 1) > 1 || type === "image/gif") return { body, type };
  // Small vectors are already compact and remain sharp at every zoom level. Rasterize oversized
  // SVGs (often screenshots embedded as base64) and avatars at their actual display rendition.
  if (type === "image/svg+xml" && !avatar && body.length <= 128 * 1024) return { body, type };
  const density = type === "image/svg+xml" && meta.width ? Math.max(72, Math.min(300, Math.ceil(width / meta.width * 72))) : 72;
  // Still PNG and WebP are the everyday path (screenshots, band photos, announcement art): Bun.Image
  // decodes them, applies EXIF orientation first and fits inside the width with the same lanczos3
  // kernel sharp uses, and its WebP output is the closest of the two (bytes and pixels compared in
  // bench/image-bench.ts). Everything else stays on sharp because Bun cannot do it: rasterise SVG,
  // crop an avatar's square, decode raw icon entries, or keep a JPEG's mozjpeg size.
  if (!ico && !avatar && (type === "image/png" || type === "image/webp")) {
    return { body: await bunWebp(input, width, type === "image/webp" ? 82 : 88), type: "image/webp" };
  }
  let image = sharp(input, { ...raw, failOn: "none", density }).rotate();
  image = avatar ? image.resize(width, width, { fit: "cover" }) : image.resize({ width, withoutEnlargement: true });
  // Screenshots and transparent PNGs benefit most from modern encoding. Already lossy JPEGs
  // measured larger at WebP 88, so retain their established encoder/quality instead of growing them.
  if (ico || type === "image/png" || type === "image/svg+xml") {
    return { body: await image.webp({ quality: 88, alphaQuality: 100, smartSubsample: true, effort: 4 }).toBuffer(), type: "image/webp" };
  }
  if (type === "image/webp") return { body: await image.webp({ quality: 82 }).toBuffer(), type };
  return { body: await image.jpeg({ quality: 82, mozjpeg: true }).toBuffer(), type: "image/jpeg" };
}

/** One still PNG or WebP rendition through Bun.Image: orientation, inside fit, then WebP. */
async function bunWebp(input: Buffer, width: number, quality: number): Promise<Buffer> {
  return new Bun.Image(input).resize(width, undefined, { fit: "inside", withoutEnlargement: true }).webp({ quality }).buffer();
}
