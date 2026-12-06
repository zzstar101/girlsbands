// Production web server: built client assets, the shared redirect table and SSR. Api-owned paths are
// proxied to the api process, so one port serves the whole site; a reverse proxy in front may also send
// them to the api directly.
//
// In-process SSR and public proxy caching stays fail-closed unless an active SSE invalidation lease
// (`GET /api/internal/cache-epoch`) is connected to the api process. Any database write to a public
// table advances the epoch in <1ms and clears both caches immediately so withdrawals never linger.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequestHandler } from "react-router";
import { isApiOwned, resolveRedirect } from "@girlsbands/contracts/http-policy";
import { API_BASE_URL } from "./app/lib/api.server.ts";

const PORT = Number(process.env.WEB_PORT || 3000);
const HOST = process.env.WEB_HOST || "127.0.0.1";
const API = new URL(API_BASE_URL);
/** Only a trusted reverse proxy may supply the visitor address used for API rate limits. */
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
const CLIENT_DIR = path.resolve(import.meta.dirname, "build/client");
/** Browsers keep a page at most this long, so a withdrawal reaches them within minutes. */
const BROWSER_MAX_SECONDS = 300;

const MAX_STATIC_BYTES = 16 * 1024 * 1024;
const MAX_STATIC_INLINE = 512 * 1024;
const MAX_SSR_BYTES = 48 * 1024 * 1024;
const MAX_PROXY_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 1_000;
const MAX_ITEM_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_TTL_MS = 60_000;
const LEASE_STALE_MS = 35_000;

const JST_OFFSET_MS = 9 * 3600 * 1000;
const BJT_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86_400_000;

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

// A file URL, not a path: on Windows import() reads "C:\\..." as a URL with the scheme "c:".
const build = await import(pathToFileURL(path.resolve(import.meta.dirname, "build/server/index.js")).href);
const ssr = createRequestHandler(build, "production");

class BadRequest extends Error {}

// ---------------------------------------------------------------------------------------------------
// Bounded LRU helper & single-flight coalescing

interface ByteLru<V extends { bytes: Uint8Array<ArrayBuffer> }> {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  delete(key: string): void;
  clear(): void;
}

function createByteLru<V extends { bytes: Uint8Array<ArrayBuffer> }>(maxBytes: number, maxEntries: number): ByteLru<V> {
  const map = new Map<string, V>();
  let totalBytes = 0;
  return {
    get(key) {
      const value = map.get(key);
      if (value === undefined) return undefined;
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      if (value.bytes.byteLength > MAX_ITEM_BYTES) return;
      const prev = map.get(key);
      if (prev) {
        totalBytes -= prev.bytes.byteLength;
        map.delete(key);
      }
      while (map.size >= maxEntries || totalBytes + value.bytes.byteLength > maxBytes) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = map.get(oldestKey)!;
        map.delete(oldestKey);
        totalBytes -= oldest.bytes.byteLength;
      }
      map.set(key, value);
      totalBytes += value.bytes.byteLength;
    },
    delete(key) {
      const prev = map.get(key);
      if (!prev) return;
      totalBytes -= prev.bytes.byteLength;
      map.delete(key);
    },
    clear() {
      map.clear();
      totalBytes = 0;
    },
  };
}

function msUntilNextMidnight(nowMs: number, offsetMs: number): number {
  const local = nowMs + offsetMs;
  return DAY_MS - (((local % DAY_MS) + DAY_MS) % DAY_MS);
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  const target = strip(etag);
  return header.split(",").some((t) => t.trim() === "*" || strip(t) === target);
}

// ---------------------------------------------------------------------------------------------------
// Fail-closed epoch lease from the api process

interface CachedSsr {
  epoch: number;
  bytes: Uint8Array<ArrayBuffer>;
  baseHeaders: Array<[string, string]>;
  advertisedExpiresSec: number;
  evictAtMs: number;
}

interface CachedProxy {
  epoch: number;
  bytes: Uint8Array<ArrayBuffer>;
  headers: Array<[string, string]>;
  etag: string | null;
  evictAtMs: number;
}

const ssrCache = createByteLru<CachedSsr>(MAX_SSR_BYTES, MAX_CACHE_ENTRIES);
const proxyCache = createByteLru<CachedProxy>(MAX_PROXY_BYTES, MAX_CACHE_ENTRIES);
const ssrInflight = new Map<string, Promise<CachedSsr | null>>();
const proxyInflight = new Map<string, Promise<CachedProxy | null>>();

let cacheLeaseActive = false;
let currentEpoch = 0;
let lastLeaseActivityMs = 0;
let stopping = false;
let epochAbort: AbortController | null = null;

function invalidateLease() {
  cacheLeaseActive = false;
  ssrCache.clear();
  proxyCache.clear();
}

function applyEpoch(nextEpoch: number) {
  if (!Number.isFinite(nextEpoch) || nextEpoch <= 0) return;
  if (!cacheLeaseActive || nextEpoch !== currentEpoch) {
    currentEpoch = nextEpoch;
    ssrCache.clear();
    proxyCache.clear();
    cacheLeaseActive = true;
  }
  lastLeaseActivityMs = Date.now();
}

async function runEpochLoop() {
  let backoffMs = 200;
  while (!stopping) {
    const controller = new AbortController();
    epochAbort = controller;
    try {
      const res = await fetch(`${API.origin}/api/internal/cache-epoch`, {
        headers: { accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        invalidateLease();
        await Bun.sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 5_000);
        continue;
      }
      backoffMs = 200;
      lastLeaseActivityMs = Date.now();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!stopping) {
        const { done, value } = await reader.read();
        if (done) break;
        lastLeaseActivityMs = Date.now();
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trimEnd();
          buf = buf.slice(nl + 1);
          if (line.startsWith("data:")) {
            try {
              const payload = JSON.parse(line.slice(5).trim()) as { epoch?: number };
              if (typeof payload.epoch === "number") applyEpoch(payload.epoch);
            } catch {}
          }
          nl = buf.indexOf("\n");
        }
      }
    } catch {
      // Fall through to fail-closed and reconnect.
    } finally {
      if (epochAbort === controller) epochAbort = null;
    }
    invalidateLease();
    if (!stopping) {
      await Bun.sleep(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 5_000);
    }
  }
}

const leaseWatchdog = setInterval(() => {
  if (cacheLeaseActive && Date.now() - lastLeaseActivityMs > LEASE_STALE_MS) {
    invalidateLease();
    epochAbort?.abort();
  }
}, 5_000);
leaseWatchdog.unref?.();
void runEpochLoop();

// ---------------------------------------------------------------------------------------------------
// Static build asset cache (build/client is immutable for the lifetime of this server process)

interface StaticMeta {
  file: string;
  size: number;
  headers: Record<string, string>;
  bytes: Uint8Array<ArrayBuffer> | null;
}

const staticMetaCache = new Map<string, StaticMeta | null>();
let staticInlineBytes = 0;

/** Hashed build assets are immutable; anything else from the client build gets a short cache. */
async function serveStatic(pathname: string, req: Request): Promise<Response | null> {
  if (pathname.includes("..") || pathname.endsWith("/")) return null;
  let cached = staticMetaCache.get(pathname);
  if (cached === undefined) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new BadRequest("malformed percent-encoding");
    }
    const file = path.join(CLIENT_DIR, decoded);
    if (!file.startsWith(CLIENT_DIR)) return null;
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) {
      if (staticMetaCache.size < 512) staticMetaCache.set(pathname, null);
      return null;
    }
    const immutable = pathname.startsWith("/assets/") || (pathname.startsWith("/fonts/") && (pathname.endsWith(".woff2") || pathname.endsWith(".ttf")));
    const headers: Record<string, string> = {
      "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "Content-Length": String(info.size),
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      // The asset host may be another origin; one answer for every caller needs no Vary.
      "Access-Control-Allow-Origin": "*",
    };
    let bytes: Uint8Array<ArrayBuffer> | null = null;
    if (info.size <= MAX_STATIC_INLINE && staticInlineBytes + info.size <= MAX_STATIC_BYTES) {
      const buf = await readFile(file);
      bytes = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
      staticInlineBytes += bytes.byteLength;
    }
    cached = { file, size: info.size, headers, bytes };
    if (staticMetaCache.size < 2_048) staticMetaCache.set(pathname, cached);
  }
  if (cached === null) return null;
  if (req.method === "HEAD") return new Response(null, { headers: cached.headers });
  if (cached.bytes) return new Response(cached.bytes, { headers: cached.headers });
  const asset = Bun.file(cached.file);
  // Bun applies Range to files (even file streams); the original server always returned the full file.
  const body = req.headers.has("Range") ? await asset.arrayBuffer() : asset;
  return new Response(body, { headers: cached.headers });
}

/** Connection options belong to each transport, never to the next proxy hop. */
function proxyHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of (headers.get("connection") ?? "").split(",")) {
    if (name.trim()) headers.delete(name.trim());
  }
  for (const name of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) headers.delete(name);
  return headers;
}

/** The one writer of page cache headers, after all loaders and the final status are known. */
function pageCache(response: Response, publicRead: boolean): Response {
  const headers = new Headers(response.headers);
  const cc = headers.get("Cache-Control") ?? "";
  if (!publicRead || response.status !== 200 || headers.has("Set-Cookie") || !cc || /(?:private|no-store)/i.test(cc)) {
    headers.delete("Expires");
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Accel-Expires", "0");
  } else {
    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const sharedSeconds = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1] ?? 0);
    const expires = headers.get("X-Accel-Expires") ?? `@${nowSeconds + sharedSeconds}`;
    // A sibling loader may have delayed this response after the selected loader set its TTL.
    const seconds = /(?:^|,)\s*no-cache(?:,|$)/i.test(cc) || expires === "0" ? 0
      : Math.max(0, Math.min(sharedSeconds, Number(expires.slice(1)) - nowSeconds));
    headers.set("Date", now.toUTCString());
    headers.set("X-Accel-Expires", seconds > 0 ? expires : "0");
    // Browser prefetch reuse must never outlive the shared-cache deadline, even on an error.
    headers.set("Cache-Control", seconds > 0
      ? `public, max-age=${Math.min(seconds, BROWSER_MAX_SECONDS)}, s-maxage=${seconds}, must-revalidate`
      : "no-cache");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function isProxyCacheablePath(pathname: string): boolean {
  if (
    pathname.startsWith("/api/admin") ||
    pathname.startsWith("/api/auth") ||
    pathname.startsWith("/api/internal") ||
    pathname.startsWith("/api/ingest") ||
    pathname.startsWith("/api/mcp") ||
    pathname === "/api/health" ||
    pathname.startsWith("/api/img-proxy") ||
    pathname.startsWith("/og/") ||
    pathname.startsWith("/api/site/feedback") ||
    pathname.startsWith("/api/site/subscribe") ||
    pathname.startsWith("/api/site/groups/") ||
    pathname === "/api/site/items/availability" ||
    pathname.endsWith("/followups")
  ) {
    return false;
  }
  return true;
}

function parseProxyEvictMs(headers: Headers, nowMs: number): number | null {
  const cc = headers.get("cache-control");
  if (!cc) return null;
  if (!/(?:^|,)\s*public(?:\s*,|$)/i.test(cc)) return null;
  if (/(?:^|,)\s*(?:private|no-store|no-cache)(?:\s*,|$)/i.test(cc)) return null;
  const sMax = cc.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1];
  const max = cc.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1];
  const ttlSec = Number(sMax ?? max ?? 0);
  if (!Number.isFinite(ttlSec) || ttlSec <= 0) return null;
  let evictAt = nowMs + Math.min(ttlSec * 1000, MAX_LOCAL_TTL_MS);
  const accel = headers.get("x-accel-expires");
  if (accel?.startsWith("@")) {
    const absSec = Number(accel.slice(1));
    if (!Number.isFinite(absSec)) return null;
    evictAt = Math.min(evictAt, (absSec - 1) * 1000);
  }
  const nextMidnight = Math.min(msUntilNextMidnight(nowMs, JST_OFFSET_MS), msUntilNextMidnight(nowMs, BJT_OFFSET_MS));
  evictAt = Math.min(evictAt, nowMs + nextMidnight);
  return evictAt > nowMs + 500 ? evictAt : null;
}

function respondCachedProxy(req: Request, entry: CachedProxy): Response {
  const headers = new Headers(entry.headers);
  if (entry.etag && etagMatches(req.headers.get("if-none-match"), entry.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(req.method === "HEAD" ? null : entry.bytes, { status: 200, headers });
}

function respondCachedSsr(req: Request, entry: CachedSsr): Response | null {
  const now = new Date();
  const nowMs = now.getTime();
  if (nowMs >= entry.evictAtMs) return null;
  const nowSec = Math.floor(nowMs / 1000);
  const remaining = entry.advertisedExpiresSec - nowSec;
  if (remaining <= 0) return null;
  const headers = new Headers(entry.baseHeaders);
  headers.set("Date", now.toUTCString());
  headers.set("X-Accel-Expires", `@${entry.advertisedExpiresSec}`);
  headers.set(
    "Cache-Control",
    `public, max-age=${Math.min(remaining, BROWSER_MAX_SECONDS)}, s-maxage=${remaining}, must-revalidate`,
  );
  headers.set("Content-Length", String(entry.bytes.byteLength));
  return new Response(req.method === "HEAD" ? null : entry.bytes, { status: 200, headers });
}

async function handleProxy(req: Request, pathname: string, search: string, clientAddress: string): Promise<Response> {
  if (pathname.startsWith("/api/internal/")) {
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }

  const canCache = cacheLeaseActive && (req.method === "GET" || req.method === "HEAD") && !req.headers.has("authorization") && isProxyCacheablePath(pathname);
  const cacheKey = `${pathname}${search}`;

  if (canCache) {
    const nowMs = Date.now();
    const epoch = currentEpoch;
    const hit = proxyCache.get(cacheKey);
    if (hit) {
      if (hit.epoch === epoch && nowMs < hit.evictAtMs) return respondCachedProxy(req, hit);
      proxyCache.delete(cacheKey);
    }
    const inflightKey = `${epoch}:${cacheKey}`;
    const existing = proxyInflight.get(inflightKey);
    if (existing) {
      const shared = await existing;
      if (shared && cacheLeaseActive && currentEpoch === shared.epoch && Date.now() < shared.evictAtMs) {
        return respondCachedProxy(req, shared);
      }
    }
  }

  // Both headers carry only the trusted proxy's last entry, or this connection's address.
  const forwarded = (req.headers.get("x-forwarded-for") ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  const client = TRUST_PROXY && forwarded.length ? forwarded[forwarded.length - 1]! : clientAddress;
  const headers = proxyHeaders(req.headers);
  headers.set("x-forwarded-for", client);
  headers.set("x-real-ip", client);

  if (canCache && req.method === "GET") {
    const startedEpoch = currentEpoch;
    const inflightKey = `${startedEpoch}:${cacheKey}`;
    // Strip conditional headers on the cache-fill fetch so the cached entry carries full bytes.
    headers.delete("if-none-match");
    headers.delete("if-modified-since");
    let directResponse: Response | null = null;
    let job!: Promise<CachedProxy | null>;
    job = (async (): Promise<CachedProxy | null> => {
      try {
        const upstream = await fetch(`${API.origin}${pathname}${search}`, {
          method: "GET", headers, redirect: "manual", signal: req.signal, decompress: false,
        });
        const respHeaders = proxyHeaders(upstream.headers);
        const nowMs = Date.now();
        const evictAtMs = upstream.status === 200 && !respHeaders.has("set-cookie") && !respHeaders.has("content-encoding")
          ? parseProxyEvictMs(respHeaders, nowMs)
          : null;
        if (evictAtMs !== null) {
          const bytes = new Uint8Array(await upstream.arrayBuffer());
          respHeaders.set("content-length", String(bytes.byteLength));
          const headerList: Array<[string, string]> = [];
          respHeaders.forEach((v, k) => headerList.push([k, v]));
          const entry: CachedProxy = {
            epoch: startedEpoch,
            bytes,
            headers: headerList,
            etag: respHeaders.get("etag"),
            evictAtMs,
          };
          if (cacheLeaseActive && currentEpoch === startedEpoch && bytes.byteLength <= MAX_ITEM_BYTES) {
            proxyCache.set(cacheKey, entry);
          }
          directResponse = respondCachedProxy(req, entry);
          return entry;
        }
        directResponse = new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: respHeaders });
        return null;
      } catch {
        directResponse = new Response("api unavailable", { status: 502 });
        return null;
      } finally {
        if (proxyInflight.get(inflightKey) === job) proxyInflight.delete(inflightKey);
      }
    })();
    proxyInflight.set(inflightKey, job);
    await job;
    return directResponse!;
  }

  try {
    const upstream = await fetch(`${API.origin}${pathname}${search}`, {
      method: req.method, headers, body: req.body, redirect: "manual", signal: req.signal,
      // Keep the upstream bytes and Content-Encoding together rather than silently decompressing.
      decompress: false,
    });
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: proxyHeaders(upstream.headers) });
  } catch {
    return new Response("api unavailable", { status: 502 });
  }
}

async function handle(req: Request, clientAddress: string): Promise<Response> {
  const url = new URL(req.url);
  const { pathname, search } = url;
  const decision = resolveRedirect(pathname, search);
  if (decision) {
    const headers = new Headers(decision.headers);
    if (decision.location) headers.set("Location", decision.location);
    return new Response(decision.location ? null : decision.status === 410 ? "Gone" : "Not found", { status: decision.status, headers });
  }

  if (isApiOwned(pathname)) {
    return handleProxy(req, pathname, search, clientAddress);
  }

  if ((req.method === "GET" || req.method === "HEAD") && pathname.includes(".")) {
    const asset = await serveStatic(pathname, req);
    if (asset) return asset;
  }
  const pagePath = decodeURIComponent(pathname).replace(/\.data$/, "");
  const publicRead = (req.method === "GET" || req.method === "HEAD") && !/^\/admin(?:\/|$)/i.test(pagePath);
  // Public navigation returns all matched loaders, so `_routes` never changes a cached answer.
  if (publicRead && pathname.endsWith(".data")) {
    url.searchParams.delete("_routes");
    req = new Request(url, req);
  }

  if (!cacheLeaseActive || !publicRead) {
    return pageCache(await ssr(req), publicRead);
  }

  const cacheKey = `${url.pathname}${url.search}`;
  const epoch = currentEpoch;
  const hit = ssrCache.get(cacheKey);
  if (hit) {
    if (hit.epoch === epoch) {
      const answered = respondCachedSsr(req, hit);
      if (answered) return answered;
    }
    ssrCache.delete(cacheKey);
  }

  const inflightKey = `${epoch}:${cacheKey}`;
  const existing = ssrInflight.get(inflightKey);
  if (existing) {
    const shared = await existing;
    if (shared && cacheLeaseActive && currentEpoch === shared.epoch) {
      const answered = respondCachedSsr(req, shared);
      if (answered) return answered;
    }
  }

  if (req.method !== "GET") {
    return pageCache(await ssr(req), publicRead);
  }

  let directResponse: Response | null = null;
  let job!: Promise<CachedSsr | null>;
  job = (async (): Promise<CachedSsr | null> => {
    try {
      const rendered = pageCache(await ssr(req), publicRead);
      const cc = rendered.headers.get("Cache-Control") ?? "";
      const accel = rendered.headers.get("X-Accel-Expires") ?? "";
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      const advertisedExpiresSec = accel.startsWith("@") ? Number(accel.slice(1)) : 0;
      if (
        rendered.status === 200 &&
        !rendered.headers.has("Set-Cookie") &&
        cc.startsWith("public,") &&
        Number.isFinite(advertisedExpiresSec) &&
        advertisedExpiresSec > nowSec
      ) {
        const bytes = new Uint8Array(await rendered.arrayBuffer());
        const baseHeaders: Array<[string, string]> = [];
        rendered.headers.forEach((v, k) => {
          const lower = k.toLowerCase();
          if (lower !== "date" && lower !== "cache-control" && lower !== "x-accel-expires" && lower !== "content-length") {
            baseHeaders.push([k, v]);
          }
        });
        const nextMidnight = Math.min(msUntilNextMidnight(nowMs, JST_OFFSET_MS), msUntilNextMidnight(nowMs, BJT_OFFSET_MS));
        const evictAtMs = Math.min(advertisedExpiresSec * 1000, nowMs + MAX_LOCAL_TTL_MS, nowMs + nextMidnight);
        const entry: CachedSsr = {
          epoch,
          bytes,
          baseHeaders,
          advertisedExpiresSec,
          evictAtMs,
        };
        if (cacheLeaseActive && currentEpoch === epoch && bytes.byteLength <= MAX_ITEM_BYTES && evictAtMs > nowMs + 500) {
          ssrCache.set(cacheKey, entry);
        }
        const outHeaders = new Headers(rendered.headers);
        outHeaders.set("Content-Length", String(bytes.byteLength));
        directResponse = new Response(bytes, { status: 200, headers: outHeaders });
        return entry;
      }
      directResponse = rendered;
      return null;
    } finally {
      if (ssrInflight.get(inflightKey) === job) ssrInflight.delete(inflightKey);
    }
  })();
  ssrInflight.set(inflightKey, job);
  await job;
  return directResponse!;
}

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  idleTimeout: 65,
  async fetch(req, server) {
    try {
      return await handle(req, server.requestIP(req)?.address ?? "");
    } catch (error) {
      const bad = error instanceof BadRequest || error instanceof URIError;
      if (!bad) console.error(JSON.stringify({ level: "error", msg: "web request failed", path: new URL(req.url).pathname.slice(0, 200), error: String(error).slice(0, 500) }));
      return new Response(bad ? "Bad request" : "Internal error", { status: bad ? 400 : 500, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
  },
});

process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({ level: "error", msg: "unhandled rejection", error: String(reason).slice(0, 500) }));
});
console.log(JSON.stringify({ level: "info", msg: "web started", port: server.port, pid: process.pid }));
const shutdown = () => {
  stopping = true;
  clearInterval(leaseWatchdog);
  epochAbort?.abort();
  void server.stop().then(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
