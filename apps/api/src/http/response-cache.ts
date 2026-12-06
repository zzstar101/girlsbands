// Epoch-backed, byte-bounded LRU + single-flight HTTP response cache for public read endpoints.
// Active only while the PostgreSQL LISTEN lease (`isReadEpochLive()`) is healthy; any write to a
// public-data table bumps the epoch in <1ms and clears the cache so withdrawals and edits apply at once.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getReadEpoch, isReadEpochLive, onReadEpochChange } from "@girlsbands/backend/lib/read-epoch";
import { etagMatches } from "./respond.ts";

const MAX_BYTES = 32 * 1024 * 1024; // 32 MiB hard ceiling
const MAX_ENTRIES = 1_000;
const MAX_ITEM_BYTES = 2 * 1024 * 1024;
const MAX_TTL_MS = 60_000;

const JST_OFFSET_MS = 9 * 3600 * 1000;
const BJT_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86_400_000;

const CACHEABLE_PREFIXES = [
  "/api/site/home",
  "/api/site/meta",
  "/api/site/timeline",
  "/api/site/pool",
  "/api/site/seiyuu",
  "/api/site/items/",
  "/api/site/contact",
  "/api/site/stats",
  "/api/site/changelog",
  "/api/site/topics",
  "/api/site/members",
  "/api/site/calendar/",
  "/api/site/lives",
  "/api/site/releases/",
  "/api/site/hot",
  "/api/site/deadlines",
  "/api/site/actions",
  "/api/site/stories/",
  "/api/site/reports/",
  "/api/v1/",
  "/feed.xml",
  "/feed/",
  "/calendar.ics",
  "/calendar/",
  "/sitemap.xml",
  "/llms.txt",
  "/robots.txt",
  "/openapi-v1.json",
  "/manifest.webmanifest",
] as const;

const UNCACHEABLE_EXACT_OR_SUFFIX = [
  "/api/site/items/availability",
  "/api/site/pv",
  "/api/site/feedback",
  "/api/site/subscribe",
] as const;

const REPLAY_HEADERS = [
  "content-type",
  "cache-control",
  "etag",
  "vary",
  "x-accel-expires",
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
  "x-robots-tag",
  "content-disposition",
] as const;

interface CachedEntry {
  epoch: number;
  expiresAt: number;
  bytes: Buffer;
  etag: string | null;
  headers: Array<[string, string]>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function msUntilNextMidnight(nowMs: number, offsetMs: number): number {
  const local = nowMs + offsetMs;
  const rem = DAY_MS - (((local % DAY_MS) + DAY_MS) % DAY_MS);
  return rem;
}

function isCacheablePath(pathname: string): boolean {
  if (
    pathname.startsWith("/api/admin") ||
    pathname.startsWith("/api/auth") ||
    pathname.startsWith("/api/internal") ||
    pathname.startsWith("/api/ingest") ||
    pathname.startsWith("/api/mcp") ||
    pathname === "/api/health" ||
    pathname.startsWith("/api/img-proxy") ||
    pathname.startsWith("/og/") ||
    pathname.startsWith("/api/site/groups/") ||
    pathname.endsWith("/followups")
  ) {
    return false;
  }
  for (const denied of UNCACHEABLE_EXACT_OR_SUFFIX) {
    if (pathname === denied || pathname.startsWith(`${denied}/`)) return false;
  }
  for (const prefix of CACHEABLE_PREFIXES) {
    if (pathname === prefix || (prefix.endsWith("/") && pathname.startsWith(prefix))) return true;
    // Allow exact prefix + "/" for directory-style routes like /api/site/topics/:slug
    if (!prefix.endsWith("/") && pathname.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function parseCacheExpiry(cacheControl: string | undefined, accelExpires: string | undefined, nowMs: number): number | null {
  if (!cacheControl) return null;
  if (!/(?:^|,)\s*public(?:\s*,|$)/i.test(cacheControl)) return null;
  if (/(?:^|,)\s*(?:private|no-store|no-cache)(?:\s*,|$)/i.test(cacheControl)) return null;
  const sMax = cacheControl.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1];
  const max = cacheControl.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1];
  const ttlSec = Number(sMax ?? max ?? 0);
  if (!Number.isFinite(ttlSec) || ttlSec <= 0) return null;
  let expiresAt = nowMs + Math.min(ttlSec * 1000, MAX_TTL_MS);
  if (accelExpires?.startsWith("@")) {
    const absSec = Number(accelExpires.slice(1));
    if (!Number.isFinite(absSec)) return null;
    // Evict 1s before the advertised deadline so a cached X-Accel-Expires is never already expired.
    expiresAt = Math.min(expiresAt, (absSec - 1) * 1000);
  }
  // Never serve yesterday's JST or Beijing day buckets across midnight.
  const nextMidnight = Math.min(msUntilNextMidnight(nowMs, JST_OFFSET_MS), msUntilNextMidnight(nowMs, BJT_OFFSET_MS));
  expiresAt = Math.min(expiresAt, nowMs + nextMidnight);
  return expiresAt > nowMs + 500 ? expiresAt : null;
}

const CACHE_HIT = Symbol("responseCacheHit");
const CACHE_LEADER = Symbol("responseCacheLeader");

interface LeaderState {
  key: string;
  epoch: number;
  deferred: Deferred<CachedEntry | null>;
}

type DecoratedRequest = FastifyRequest & {
  [CACHE_HIT]?: boolean;
  [CACHE_LEADER]?: LeaderState | null;
};

function sendCached(req: DecoratedRequest, reply: FastifyReply, entry: CachedEntry) {
  req[CACHE_HIT] = true;
  for (const [k, v] of entry.headers) reply.header(k, v);
  if (entry.etag && etagMatches(req.headers["if-none-match"], entry.etag)) {
    return reply.code(304).send();
  }
  // For HEAD, Fastify computes Content-Length from the buffer and suppresses the body on the wire.
  return reply.code(200).send(entry.bytes);
}

export function registerResponseCache(app: FastifyInstance): void {
  const entries = new Map<string, CachedEntry>();
  const inflight = new Map<string, Deferred<CachedEntry | null>>();
  let totalBytes = 0;

  const clearAll = () => {
    entries.clear();
    totalBytes = 0;
  };

  const unsubscribe = onReadEpochChange(() => {
    clearAll();
  });

  app.addHook("onClose", async () => {
    unsubscribe();
    clearAll();
    for (const d of inflight.values()) d.resolve(null);
    inflight.clear();
  });

  const get = (key: string, nowMs: number, epoch: number): CachedEntry | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.epoch !== epoch || nowMs >= entry.expiresAt) {
      entries.delete(key);
      totalBytes -= entry.bytes.length;
      return null;
    }
    // Refresh LRU order.
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  };

  const put = (key: string, entry: CachedEntry) => {
    if (entry.bytes.length > MAX_ITEM_BYTES) return;
    const prev = entries.get(key);
    if (prev) {
      totalBytes -= prev.bytes.length;
      entries.delete(key);
    }
    while (entries.size >= MAX_ENTRIES || totalBytes + entry.bytes.length > MAX_BYTES) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = entries.get(oldestKey)!;
      entries.delete(oldestKey);
      totalBytes -= oldest.bytes.length;
    }
    entries.set(key, entry);
    totalBytes += entry.bytes.length;
  };

  const settleLeader = (req: DecoratedRequest, entry: CachedEntry | null) => {
    const leader = req[CACHE_LEADER];
    if (!leader) return;
    req[CACHE_LEADER] = null;
    if (inflight.get(leader.key) === leader.deferred) inflight.delete(leader.key);
    leader.deferred.resolve(entry);
  };

  app.addHook("onRequest", async (rawReq, reply) => {
    if (!isReadEpochLive()) return;
    if (rawReq.method !== "GET" && rawReq.method !== "HEAD") return;
    if (rawReq.headers.authorization) return;
    const rawUrl = rawReq.raw.url ?? "/";
    const qi = rawUrl.indexOf("?");
    const pathname = qi >= 0 ? rawUrl.slice(0, qi) : rawUrl;
    if (!isCacheablePath(pathname)) return;

    const req = rawReq as DecoratedRequest;
    const nowMs = Date.now();
    const epoch = getReadEpoch();
    const hit = get(rawUrl, nowMs, epoch);
    if (hit) return sendCached(req, reply, hit);

    // Coalesce concurrent cold misses for the same URL & epoch.
    const inflightKey = `${epoch}:${rawUrl}`;
    const existing = inflight.get(inflightKey);
    if (existing) {
      const shared = await existing.promise;
      if (shared && isReadEpochLive() && getReadEpoch() === shared.epoch && Date.now() < shared.expiresAt) {
        return sendCached(req, reply, shared);
      }
      return;
    }

    // Only GET populates the cache (HEAD carries no body to cache).
    if (rawReq.method === "GET") {
      const deferred = makeDeferred<CachedEntry | null>();
      inflight.set(inflightKey, deferred);
      req[CACHE_LEADER] = { key: inflightKey, epoch, deferred };
    }
  });

  app.addHook("onSend", async (rawReq, reply, payload) => {
    const req = rawReq as DecoratedRequest;
    if (req[CACHE_HIT]) return payload;
    const leader = req[CACHE_LEADER];
    if (!leader) return payload;

    try {
      if (reply.statusCode !== 200 || !isReadEpochLive() || getReadEpoch() !== leader.epoch) {
        settleLeader(req, null);
        return payload;
      }
      if (reply.getHeader("set-cookie") || reply.getHeader("content-encoding")) {
        settleLeader(req, null);
        return payload;
      }
      const cc = reply.getHeader("cache-control");
      const accel = reply.getHeader("x-accel-expires");
      const nowMs = Date.now();
      const expiresAt = parseCacheExpiry(
        typeof cc === "string" ? cc : undefined,
        typeof accel === "string" ? accel : undefined,
        nowMs,
      );
      if (expiresAt === null) {
        settleLeader(req, null);
        return payload;
      }
      let bytes: Buffer | null = null;
      if (typeof payload === "string") bytes = Buffer.from(payload, "utf8");
      else if (Buffer.isBuffer(payload)) bytes = payload;
      else if (payload instanceof Uint8Array) bytes = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
      if (!bytes || bytes.length > MAX_ITEM_BYTES) {
        settleLeader(req, null);
        return payload;
      }

      const headers: Array<[string, string]> = [];
      let etag: string | null = null;
      for (const name of REPLAY_HEADERS) {
        const val = reply.getHeader(name);
        if (typeof val === "string") {
          headers.push([name, val]);
          if (name === "etag") etag = val;
        }
      }
      const entry: CachedEntry = { epoch: leader.epoch, expiresAt, bytes, etag, headers };
      const rawUrl = rawReq.raw.url ?? "/";
      if (isReadEpochLive() && getReadEpoch() === leader.epoch) {
        put(rawUrl, entry);
        settleLeader(req, entry);
      } else {
        settleLeader(req, null);
      }
      return bytes;
    } catch {
      settleLeader(req, null);
      return payload;
    }
  });

  app.addHook("onError", async (rawReq) => {
    settleLeader(rawReq as DecoratedRequest, null);
  });

  app.addHook("onResponse", async (rawReq) => {
    settleLeader(rawReq as DecoratedRequest, null);
  });
}
