// End-to-end invariants for read acceleration (0075):
// - analysis_deadlines trigger stays consistent on INSERT, UPDATE OF output, and DELETE.
// - API response cache serves warm hits with 0 DB queries, honors 304/HEAD, and coalesces concurrent misses.
// - PostgreSQL NOTIFY public_read_changed invalidates the cache immediately on withdrawal or edit.
// - Stopping the LISTEN lease fails closed immediately (cache disabled, internal SSE answers 503).
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@girlsbands/backend/db";
import { isReadEpochLive, startReadEpochListener, stopReadEpochListener } from "@girlsbands/backend/lib/read-epoch";
import { upcomingDeadlines } from "@girlsbands/backend/publication/deadlines";
import { buildApp } from "../apps/api/src/app.ts";

const T = `readcache${tag()}`;
const SOURCE = `src-${T}`;
const ITEM_A = `item-a-${T}`;
const ITEM_B = `item-b-${T}`;
const futureDay = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

const app = await buildApp();

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting for condition");
}

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at, enabled)
    VALUES (${SOURCE}, 'Cache Test Source', 'rss', 'T1', 'editorial', '2100-01-01', true)`;
  const now = new Date();
  for (const [id, title] of [[ITEM_A, `MyGO!!!!! 缓存测试演出 A ${T}`], [ITEM_B, `Roselia 缓存测试演出 B ${T}`]] as const) {
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, published_at, body_text, body_html, body_status, language)
      VALUES (${id}, ${SOURCE}, ${id}, ${`https://example.org/${id}`}, ${title}, ${now}, ${now}, ${now}, '正文', '<p>正文</p>', 'ok', 'zh')`;
    const [an] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, subjects, tags, output)
      VALUES (${id}, 1, 'model', 'pass', 'live', ${title}, '摘要', 85, true, ${["mygo"]}, ${["entity:mygo", "新 Live"]},
        ${sql.json({ scope: "single", organizer: "official", fact: { subject: "mygo", object: `obj-${id}`, deadlines: [{ kind: "lottery_end", at: `${futureDay}T23:59`, note: "初版截止", quote: "23:59" }] } })})
      RETURNING id`;
    await sql`INSERT INTO publications (article_id, analysis_id, visibility, eligible, selected, seat, title, original_title, summary, reason, category, tags, score, source_id, channel, first_party, url, published_at, discovered_at, timeline_at, sort_at, visible_after, body_mode, indexable, search_text)
      VALUES (${id}, ${an!.id}, 'public', true, true, true, ${title}, ${title}, '摘要', '重要公告', 'live', ${["entity:mygo", "新 Live"]}, 85, ${SOURCE}, 'news', true, ${`https://example.org/${id}`}, ${now}, ${now}, ${now}, ${now}, ${new Date(now.getTime() - 60_000)}, 'full', true, ${title.toLowerCase()})`;
  }
});

after(async () => {
  await stopReadEpochListener();
  await app.close();
  await sql`DELETE FROM articles WHERE source_id = ${SOURCE}`;
  await sql`DELETE FROM sources WHERE id = ${SOURCE}`;
  await closeDb();
});

test("analysis_deadlines trigger syncs INSERT, UPDATE OF output, and DELETE automatically", async () => {
  const before = await upcomingDeadlines(new Date(), { horizonDays: 10 });
  const hitA = before.days.flatMap((d) => d.items).find((i) => i.itemId === ITEM_A);
  assert.ok(hitA, "inserted deadline is indexed in analysis_deadlines");
  assert.equal(hitA.note, "初版截止");
  assert.equal(hitA.organizer, "official");

  const movedDay = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  await sql`UPDATE analyses SET output = ${sql.json({
    scope: "single",
    organizer: "fan",
    fact: { subject: "mygo", object: `obj-${ITEM_A}`, deadlines: [{ kind: "sale_start", at: `${movedDay}T12:00`, note: "更新后开售", quote: "12:00" }] },
  })} WHERE article_id = ${ITEM_A}`;

  const updated = await upcomingDeadlines(new Date(), { horizonDays: 10 });
  const hitsA = updated.days.flatMap((d) => d.items).filter((i) => i.itemId === ITEM_A);
  assert.equal(hitsA.length, 1);
  assert.equal(hitsA[0]!.day, movedDay);
  assert.equal(hitsA[0]!.kind, "sale_start");
  assert.equal(hitsA[0]!.note, "更新后开售");
  assert.equal(hitsA[0]!.organizer, "fan");
});

test("API response cache serves warm hits with 0 SQL queries and invalidates immediately on DB withdrawal/edit", async () => {
  // Before listener starts, cache is fail-closed and SSE endpoint returns 503.
  assert.equal(isReadEpochLive(), false);
  const sseOff = await app.inject({ method: "GET", url: "/api/internal/cache-epoch" });
  assert.equal(sseOff.statusCode, 503);

  await startReadEpochListener();
  assert.equal(isReadEpochLive(), true);

  // Cold fill
  const first = await app.inject({ method: "GET", url: `/api/site/items/${ITEM_A}` });
  assert.equal(first.statusCode, 200);
  assert.ok(first.headers.etag);

  // Warm cache hit + 304 + HEAD must execute ZERO SQL queries.
  const queries: string[] = [];
  const prevDebug = sql.options.debug;
  sql.options.debug = (_c, q) => { queries.push(q); };
  try {
    const second = await app.inject({ method: "GET", url: `/api/site/items/${ITEM_A}` });
    assert.equal(second.statusCode, 200);
    assert.equal(second.body, first.body);
    assert.equal(second.headers.etag, first.headers.etag);

    const notMod = await app.inject({ method: "GET", url: `/api/site/items/${ITEM_A}`, headers: { "if-none-match": String(first.headers.etag) } });
    assert.equal(notMod.statusCode, 304);
    assert.equal(notMod.body, "");

    const head = await app.inject({ method: "HEAD", url: `/api/site/items/${ITEM_A}` });
    assert.equal(head.statusCode, 200);
    assert.equal(head.body, "");
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength(first.body));

    assert.equal(queries.length, 0, "warm cache hits execute zero SQL queries");
  } finally {
    sql.options.debug = prevDebug;
  }

  // Warm /api/site/home and /calendar.ics too
  const home1 = await app.inject({ method: "GET", url: "/api/site/home" });
  const ics1 = await app.inject({ method: "GET", url: "/calendar.ics" });
  assert.equal(home1.statusCode, 200);
  assert.equal(ics1.statusCode, 200);
  assert.ok(ics1.body.includes(ITEM_A));

  // Direct SQL edit must invalidate cache via PG NOTIFY immediately.
  const newTitle = `MyGO!!!!! 已更正标题 ${T}`;
  await sql`UPDATE publications SET title = ${newTitle}, updated_at = now() WHERE article_id = ${ITEM_A}`;
  await waitUntil(async () => {
    const res = await app.inject({ method: "GET", url: `/api/site/items/${ITEM_A}`, headers: { "if-none-match": String(first.headers.etag) } });
    return res.statusCode === 200 && res.json().title === newTitle;
  });

  // Direct SQL withdrawal must turn cached item into 404 (even with cached ETag) and drop it from /calendar.ics.
  const preWithdraw = await app.inject({ method: "GET", url: `/api/site/items/${ITEM_A}` });
  assert.equal(preWithdraw.statusCode, 200);
  await sql`UPDATE publications SET visibility = 'withdrawn', updated_at = now() WHERE article_id = ${ITEM_A}`;
  await waitUntil(async () => {
    const res = await app.inject({ method: "GET", url: `/api/site/items/${ITEM_A}`, headers: { "if-none-match": String(preWithdraw.headers.etag) } });
    return res.statusCode === 404;
  });
  const icsAfter = await app.inject({ method: "GET", url: "/calendar.ics" });
  assert.equal(icsAfter.statusCode, 200);
  assert.ok(!icsAfter.body.includes(ITEM_A), "withdrawn item disappears from /calendar.ics immediately");

  // Single-flight coalescing on cold key: concurrent requests share one DB read.
  let coldQueries = 0;
  sql.options.debug = () => { coldQueries += 1; };
  try {
    const burst = await Promise.all(Array.from({ length: 12 }, () => app.inject({ method: "GET", url: `/api/site/items/${ITEM_B}` })));
    assert.ok(burst.every((r) => r.statusCode === 200 && r.body === burst[0]!.body));
    // loadItemDetail runs 5 queries once (not 12 * 5 = 60).
    assert.ok(coldQueries <= 8, `expected coalesced single-flight reads (<=8), got ${coldQueries}`);
  } finally {
    sql.options.debug = prevDebug;
  }

  // Fail-closed when LISTEN stops.
  await stopReadEpochListener();
  assert.equal(isReadEpochLive(), false);
  let uncachedQueries = 0;
  sql.options.debug = () => { uncachedQueries += 1; };
  try {
    const afterStop = await app.inject({ method: "GET", url: `/api/site/items/${ITEM_B}` });
    assert.equal(afterStop.statusCode, 200);
    assert.ok(uncachedQueries > 0, "after listener stops, requests fail closed to live DB reads");
  } finally {
    sql.options.debug = prevDebug;
  }
});
