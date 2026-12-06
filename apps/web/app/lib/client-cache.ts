// In-memory client-side route loader cache with in-flight coalescing.
// Makes back/forward navigation, tab switching, and intent-prefetched clicks instant (~0 ms)
// without sacrificing freshness: short TTLs (30–60s), cleared on pull-to-refresh / explicit
// revalidation / returning to a tab hidden for >30s. Never caches errors or redirects.
import { useEffect } from "react";
import { useLocation } from "react-router";

const MAX_ENTRIES = 80;
const STALE_HIDE_MS = 30_000;

interface Entry {
  value: unknown;
  expiresAt: number;
}

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
let rootLoadedAt = 0;
let hiddenAt = 0;
let visibilityBound = false;

function bindVisibility(): void {
  if (visibilityBound || typeof document === "undefined") return;
  visibilityBound = true;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      hiddenAt = Date.now();
    } else if (hiddenAt > 0 && Date.now() - hiddenAt > STALE_HIDE_MS) {
      clearClientCache();
      hiddenAt = 0;
    }
  });
}

export function routeCacheKey(requestOrPath: Request | string): string {
  if (typeof requestOrPath === "string") return requestOrPath;
  const u = new URL(requestOrPath.url);
  return `${u.pathname}${u.search}`;
}

export function peekClientCache<T>(requestOrPath: Request | string, now = Date.now()): T | undefined {
  bindVisibility();
  const key = routeCacheKey(requestOrPath);
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  // LRU bump
  cache.delete(key);
  cache.set(key, entry);
  return entry.value as T;
}

export function seedClientCache(key: string, value: unknown, ttlMs = 30_000, now = Date.now()): void {
  bindVisibility();
  cache.delete(key);
  while (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: now + ttlMs });
}

export function loadClientCache<T>(requestOrPath: Request | string, loader: () => Promise<T>, ttlMs = 30_000): Promise<T> {
  bindVisibility();
  const key = routeCacheKey(requestOrPath);
  const hit = peekClientCache<T>(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;
  const job = Promise.resolve()
    .then(loader)
    .then((value) => {
      seedClientCache(key, value, ttlMs);
      return value;
    })
    .finally(() => {
      if (inflight.get(key) === job) inflight.delete(key);
    });
  inflight.set(key, job);
  return job;
}

export function clearClientCache(): void {
  cache.clear();
  inflight.clear();
  rootLoadedAt = 0;
}

export function markRootFresh(now = Date.now()): void {
  bindVisibility();
  rootLoadedAt = now;
}

export function isRootFresh(ttlMs = 60_000, now = Date.now()): boolean {
  return rootLoadedAt > 0 && now - rootLoadedAt < ttlMs;
}

/** Seeds the SSR-hydrated route payload into the client cache so returning to this page is instant. */
export function useSeedRouteCache(data: unknown, ttlMs = 30_000): void {
  const { pathname, search } = useLocation();
  useEffect(() => {
    if (data === undefined) return;
    seedClientCache(`${pathname}${search}`, data, ttlMs);
  }, [pathname, search, data, ttlMs]);
}

/** For unit tests only. */
export function _clientCacheSize(): number {
  return cache.size;
}
