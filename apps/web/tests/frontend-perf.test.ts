import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PROJECT_CAST } from "@girlsbands/industry/glossary-members";
import { ENTITIES } from "@girlsbands/industry/taxonomy";
import {
  _clientCacheSize,
  clearClientCache,
  isRootFresh,
  loadClientCache,
  markRootFresh,
  peekClientCache,
  seedClientCache,
} from "../app/lib/client-cache.ts";

const WEB_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

test("client route cache coalesces inflight requests, serves warm hits, respects TTL, and never caches errors", async () => {
  clearClientCache();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return { n: calls };
  };

  // Two concurrent loads share one upstream promise (hover prefetch + click).
  const [a, b] = await Promise.all([
    loadClientCache("/topics/mygo", loader, 5_000),
    loadClientCache("/topics/mygo", loader, 5_000),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, { n: 1 });
  assert.deepEqual(b, { n: 1 });

  // Warm hit avoids calling loader again.
  const c = await loadClientCache("/topics/mygo", loader, 5_000);
  assert.equal(calls, 1);
  assert.deepEqual(c, { n: 1 });

  // Expired entry re-fetches.
  seedClientCache("/expired", { old: true }, -1);
  assert.equal(peekClientCache("/expired"), undefined);

  // Errors are never cached.
  let failCalls = 0;
  await assert.rejects(
    loadClientCache("/broken", async () => {
      failCalls += 1;
      throw new Error("boom");
    }, 5_000),
    /boom/,
  );
  assert.equal(peekClientCache("/broken"), undefined);
  await assert.rejects(
    loadClientCache("/broken", async () => {
      failCalls += 1;
      throw new Error("boom");
    }, 5_000),
    /boom/,
  );
  assert.equal(failCalls, 2);

  // LRU cap evicts oldest entries past 80.
  clearClientCache();
  for (let i = 0; i < 95; i++) seedClientCache(`/p/${i}`, i, 60_000);
  assert.equal(_clientCacheSize(), 80);
  assert.equal(peekClientCache("/p/0"), undefined);
  assert.equal(peekClientCache("/p/94"), 94);

  // Root freshness resets on clearClientCache.
  markRootFresh(1000);
  assert.equal(isRootFresh(60_000, 30_000), true);
  assert.equal(isRootFresh(60_000, 70_000), false);
  clearClientCache();
  assert.equal(isRootFresh(60_000, 30_000), false);
});

test("网站每个主体与企划关联组合都有独立的矢量字标", async () => {
  const dir = path.join(WEB_ROOT, "build/client/assets");
  const files = await readdir(dir);
  for (const id of [...Object.keys(ENTITIES), ...PROJECT_CAST.map((cast) => cast.group)]) {
    const file = files.find((name) => name.startsWith(`${id}-`) && name.endsWith(".svg"));
    assert.ok(file, `缺少 ${id} 的 SVG 字标`);
    const svg = await readFile(path.join(dir, file), "utf8");
    assert.match(svg, /<path\b/);
    assert.doesNotMatch(svg, /<image\b|data:image\//i);
  }
});

test("display font ships as a compact WOFF2 subset", async () => {
  const woff2 = await stat(path.join(WEB_ROOT, "public/fonts/Anton-Regular.woff2"));
  const ttf = await stat(path.join(WEB_ROOT, "public/fonts/Anton-Regular.ttf"));
  assert.ok(woff2.size > 5_000 && woff2.size < 30_000, `expected compact WOFF2 font, got ${woff2.size} bytes`);
  assert.ok(woff2.size * 5 < ttf.size, `expected WOFF2 (${woff2.size}) to be >5x smaller than TTF (${ttf.size})`);
});
