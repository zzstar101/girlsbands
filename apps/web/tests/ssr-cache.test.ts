// Run after `bun run --filter @girlsbands/web build`. Tests fail-closed SSE epoch-synced SSR & proxy caching.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

let web: ChildProcess;
let origin: string;
let logs = "";
let epoch = 1;
let sseEnabled = true;
let itemTitle = "Initial Live Title";
let itemGone = false;
let v1Count = 0;
let itemCount = 0;
let aboutCount = 0;
const sseClients = new Set<ServerResponse>();

function pushEpoch(next: number) {
  epoch = next;
  for (const res of sseClients) {
    if (!res.writableEnded) res.write(`data: {"epoch":${epoch}}\n\n`);
  }
}

function dropSse() {
  for (const res of sseClients) {
    if (!res.writableEnded) res.end();
  }
  sseClients.clear();
}

const api = createServer((req, res) => {
  const url = new URL(req.url!, "http://api.local");
  if (url.pathname === "/api/internal/cache-epoch") {
    if (!sseEnabled) {
      res.writeHead(503, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      return res.end("inactive");
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(`data: {"epoch":${epoch}}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/api/site/meta") {
    return res.end(JSON.stringify({ changelogVersion: "2026-10-01T00:00" }));
  }
  if (url.pathname === "/api/site/home") {
    return res.end(JSON.stringify({
      computedAt: "2026-10-01T00:00:00.000Z", today: "2026-10-01",
      stats: { today: 1, soon: 0, weekDeadlines: 0, monthDates: 0, bands: 18, sources: 10 },
      bandWeek: {}, trackCounts: {}, bandMonthDeadlines: {}, projects: {},
      deadlines: { computedAt: "2026-10-01T00:00:00.000Z", from: "2026-10-01", to: "2026-10-31", total: 0, days: [] },
    }));
  }
  if (url.pathname === "/api/site/contact") {
    aboutCount += 1;
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300");
    return res.end(JSON.stringify({ wechatQr: "/qr.png", feishuQr: "/qr.png" }));
  }
  if (url.pathname === "/api/site/stats") {
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300");
    return res.end(JSON.stringify({ sources: 10, sourceKinds: { rss: 10 }, day: { collected: 5, selected: 2 }, week: { collected: 20, selected: 8 } }));
  }
  if (url.pathname === "/api/site/items/demo-1") {
    itemCount += 1;
    if (itemGone) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ code: "not_found" }));
    }
    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=60");
    return res.end(JSON.stringify({
      id: "demo-1", title: itemTitle, originalTitle: itemTitle, summary: "摘要", reason: null,
      source: { name: "Test Source" }, links: { original: "https://example.org/demo-1" },
      publishedAt: "2026-10-01T00:00:00.000Z", discoveredAt: "2026-10-01T00:00:00.000Z", timelineAt: "2026-10-01T00:00:00.000Z",
      category: "live", tags: [], subjects: [], organizer: null, score: 85, selected: true, channel: "news", story: null,
      datesFrom: "2026-10-01", dates: [], x: null, readingMode: "full", author: null, cover: null,
      body: { zh: "<p>body</p>", original: null, zhKind: "original", complete: true }, outline: [], relatedStories: [], topics: [],
      indexable: true, markdownAvailable: true, group: null, hasTranslation: false, bodyLanguage: "zh",
    }));
  }
  if (url.pathname === "/api/v1/items") {
    v1Count += 1;
    res.setHeader("Cache-Control", "public, max-age=60, s-maxage=60");
    res.setHeader("ETag", `W/"v1-ep-${epoch}"`);
    return res.end(JSON.stringify({ schemaVersion: 1, items: [{ id: "demo-1", title: itemTitle }] }));
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ code: "not_found" }));
});

before(async () => {
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  web = spawn(process.execPath, [fileURLToPath(new URL("../server.ts", import.meta.url))], {
    env: { ...process.env, WEB_PORT: "0", TRUST_PROXY: "false", API_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`web did not start: ${logs}`)), 15_000);
    web.on("exit", () => { clearTimeout(timeout); reject(new Error(`web exited: ${logs}`)); });
    web.stderr!.on("data", (chunk) => { logs += String(chunk); });
    web.stdout!.on("data", (chunk) => {
      logs += String(chunk);
      const match = logs.match(/"msg":"web started","port":(\d+)/);
      if (match) {
        origin = `http://127.0.0.1:${match[1]}`;
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  // Wait for SSE lease to connect.
  const deadline = Date.now() + 3_000;
  while (sseClients.size === 0 && Date.now() < deadline) await Bun.sleep(20);
  assert.ok(sseClients.size > 0, "web connected to /api/internal/cache-epoch");
  await Bun.sleep(50);
});

after(async () => {
  dropSse();
  if (web && web.exitCode === null) {
    web.kill("SIGTERM");
    await once(web, "exit");
  }
  api.closeAllConnections();
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

test("internal epoch stream is never proxied publicly", async () => {
  const res = await fetch(`${origin}/api/internal/cache-epoch`);
  assert.equal(res.status, 404);
  await res.text();
});

test("SSR and public proxy caches coalesce, serve warm hits, invalidate on SSE epoch bump, and fail closed on disconnect", async () => {
  // 1. Concurrent cold burst on SSR page hits upstream once.
  itemCount = 0;
  const burst = await Promise.all(Array.from({ length: 8 }, () => fetch(`${origin}/items/demo-1`).then(async (r) => ({ status: r.status, text: await r.text(), cc: r.headers.get("Cache-Control") }))));
  assert.ok(burst.every((b) => b.status === 200 && b.text.includes("Initial Live Title")));
  assert.match(burst[0]!.cc!, /^public, max-age=\d+, s-maxage=\d+, must-revalidate$/);
  assert.equal(itemCount, 1, "8 concurrent SSR requests coalesced to 1 upstream read");

  // 2. Subsequent SSR GET and HEAD stay cached.
  const head = await fetch(`${origin}/items/demo-1`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(itemCount, 1);

  // 3. Public API proxy caches GET and answers 304 on matching ETag.
  v1Count = 0;
  const p1 = await fetch(`${origin}/api/v1/items`);
  assert.equal(p1.status, 200);
  const etag = p1.headers.get("ETag")!;
  await p1.text();
  const p2 = await fetch(`${origin}/api/v1/items`);
  assert.equal(p2.status, 200);
  await p2.text();
  const p304 = await fetch(`${origin}/api/v1/items`, { headers: { "If-None-Match": etag } });
  assert.equal(p304.status, 304);
  assert.equal(v1Count, 1, "proxy cache served repeat GET and 304 without calling upstream");

  // 4. Epoch bump invalidates BOTH SSR and proxy caches immediately.
  itemTitle = "Updated Live Title";
  pushEpoch(2);
  await Bun.sleep(50);

  const afterEdit = await fetch(`${origin}/items/demo-1`);
  assert.equal(afterEdit.status, 200);
  assert.ok((await afterEdit.text()).includes("Updated Live Title"));
  assert.equal(itemCount, 2);

  const v1After = await fetch(`${origin}/api/v1/items`);
  assert.ok((await v1After.text()).includes("Updated Live Title"));
  assert.equal(v1Count, 2);

  // 5. Withdrawal + epoch bump turns cached SSR page into 404 immediately.
  itemGone = true;
  pushEpoch(3);
  await Bun.sleep(50);

  const gone = await fetch(`${origin}/items/demo-1`);
  assert.equal(gone.status, 404);
  assert.equal(gone.headers.get("Cache-Control"), "private, no-store");
  await gone.text();

  // 6. Dropping the SSE lease fails closed: SSR stops caching until reconnected.
  aboutCount = 0;
  await fetch(`${origin}/about`).then((r) => r.text());
  assert.equal(aboutCount, 1);
  sseEnabled = false;
  dropSse();
  await Bun.sleep(80);
  await fetch(`${origin}/about`).then((r) => r.text());
  await fetch(`${origin}/about`).then((r) => r.text());
  assert.equal(aboutCount, 3, "with SSE lease dropped, every request bypasses SSR cache (fail-closed)");
});
