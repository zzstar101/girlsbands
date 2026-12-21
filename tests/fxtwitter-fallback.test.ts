// FxTwitter v2 timeline fallback: triggered only when SocialData /twitter/search returns 5xx and
// FXTWITTER_FALLBACK_ENABLED=true. Keeps SocialData's lastTweetId watermark untouched because
// reposted_by carries the original post's id/time, and keeps the shard on a gentle 60-minute cadence.
import { Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { config } from "@girlsbands/backend/config";
import { closeDb, sql } from "@girlsbands/backend/db";
import { stopBoss } from "@girlsbands/backend/jobs/queue";
import { fxV2StatusToCandidate, keepFxStatus, type FxV2Status } from "@girlsbands/backend/providers/fxtwitter";
import { collectSource, collectXShard } from "@girlsbands/backend/sources/collect";

const T = tag();
const HANDLES = [`fa${T}`, `fb${T}`, `fc${T}`];
const IDS = HANDLES.map((h) => `test-fx-${h}`);
const BASE = BigInt(Date.now()) * 1000n;
const WATERMARK = BASE + 100n;
const OLD_OK = new Date("2026-12-19T07:00:00.000Z");

let sdStatus = 500;
const fxHits: string[] = [];
const fxReplies = new Map<string, Reply>();

const socialdata = await stub(() => new Reply(sdStatus, { status: "error", message: sdStatus === 500 ? "Failed to fetch data from Twitter" : "refused" }));
const fxtwitter = await stub((_hit, req) => {
  const path = new URL(req.url, "http://stub").pathname;
  fxHits.push(path);
  const match = /^\/2\/profile\/([^/]+)\/statuses$/.exec(path);
  const handle = match ? decodeURIComponent(match[1]!) : "";
  const custom = fxReplies.get(handle);
  if (custom) return custom;
  const offset = BigInt(Math.max(0, HANDLES.indexOf(handle))) * 10n;
  const nowSec = Math.floor(Date.now() / 1000);
  const results: FxV2Status[] = [
    {
      type: "status",
      id: String(BASE + 201n + offset),
      text: `Original from ${handle} ${T}`,
      lang: "ja",
      created_timestamp: nowSec - 60,
      likes: 12,
      reposts: 3,
      author: { screen_name: handle, name: `Display ${handle}`, avatar_url: "https://pbs.twimg.com/a_normal.jpg" },
      media: { all: [{ type: "photo", url: "https://pbs.twimg.com/media/test.jpg?name=orig", width: 1200, height: 800 }] },
    },
    {
      type: "status",
      id: String(BASE + 202n + offset),
      text: `Retweeted post ${handle} ${T}`,
      lang: "ja",
      created_timestamp: nowSec - 3600,
      author: { screen_name: `orig_${handle}`, name: "Orig Author", avatar_url: "https://pbs.twimg.com/b_normal.jpg" },
      reposted_by: { screen_name: handle, name: `Display ${handle}`, avatar_url: "https://pbs.twimg.com/a_normal.jpg" },
    },
    {
      type: "status",
      id: String(BASE + 203n + offset),
      text: `Reply to someone else ${handle} ${T}`,
      lang: "ja",
      created_timestamp: nowSec - 30,
      author: { screen_name: handle, name: `Display ${handle}` },
      replying_to: { screen_name: "someone_else", status: "999" },
    },
  ];
  return { code: 200, results, cursor: { top: null, bottom: null } };
});

process.env.SOCIALDATA_BASE_URL = socialdata.url;
process.env.SOCIALDATA_API_KEY = "test-key";
process.env.FXTWITTER_BASE_URL = fxtwitter.url;
config.allowPrivateNetworkFetch = true;

const sourceRow = async (id: string) => (await sql<{ health: string; fail_count: number; last_ok_at: Date | null; last_error: string | null; cursor: { lastTweetId: string }; next_mins: number }[]>`
  SELECT health, fail_count, last_ok_at, last_error, cursor,
         round(extract(epoch FROM next_fetch_at - now()) / 60)::int AS next_mins
  FROM sources WHERE id = ${id}`)[0]!;

before(async () => {
  await sql`UPDATE budgets SET per_minute = 1000, per_hour = 10000, per_day = 100000 WHERE service = 'socialdata'`;
  for (const [i, id] of IDS.entries()) {
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, cursor, last_ok_at, next_fetch_at)
              VALUES (${id}, ${HANDLES[i]!}, 'x_search',
                      ${sql.json({ query: `from:${HANDLES[i]!} -filter:replies`, searchType: "Latest", publisherRole: "organization" })},
                      'T1_5', 'editorial',
                      ${sql.json({ initializedAt: OLD_OK.toISOString(), lastTweetId: String(WATERMARK) })},
                      ${OLD_OK}, '2100-01-01')`;
  }
});

after(async () => {
  delete process.env.FXTWITTER_FALLBACK_ENABLED;
  await socialdata.close();
  await fxtwitter.close();
  await stopBoss();
  await closeDb();
});

test("fxtwitter v2 parser maps originals, retweets, quotes, media, facets and reply rules", () => {
  const status: FxV2Status = {
    type: "status",
    id: "2134967202235420911",
    text: "Check https://t.co/abc",
    raw_text: {
      text: "Check https://t.co/abc https://t.co/media",
      facets: [
        { type: "url", original: "https://t.co/abc", replacement: "https://example.com/news" },
        { type: "media", original: "https://t.co/media" },
      ],
    },
    created_timestamp: 1797850821,
    lang: "ja",
    author: { screen_name: "orig_band", name: "Orig Band", avatar_url: "https://pbs.twimg.com/o_normal.jpg" },
    reposted_by: { screen_name: "my_band", name: "My Band", avatar_url: "https://pbs.twimg.com/m_normal.jpg" },
    media: {
      all: [
        { type: "photo", url: "https://pbs.twimg.com/p.jpg?name=orig", width: 1000, height: 600 },
        { type: "video", thumbnail_url: "https://pbs.twimg.com/v.jpg" },
      ],
    },
    quote: {
      type: "status",
      id: "123456",
      text: "Quoted line",
      author: { screen_name: "q_user", name: "Q User", avatar_url: "https://pbs.twimg.com/q_normal.jpg" },
    },
  };
  const c = fxV2StatusToCandidate(status)!;
  assert.equal(c.identityKey, "x:2134967202235420911");
  assert.equal(c.url, "https://x.com/orig_band/status/2134967202235420911");
  assert.equal(c.xPost?.text, "Check https://example.com/news");
  assert.equal(c.xPost?.avatarUrl, "https://pbs.twimg.com/o_bigger.jpg");
  assert.deepEqual(c.xPost?.retweetedBy, { handle: "my_band", authorName: "My Band" });
  assert.equal(c.xPost?.quoted?.handle, "q_user");
  assert.deepEqual(c.media, [
    { kind: "image", url: "https://pbs.twimg.com/p.jpg?name=orig", width: 1000, height: 600 },
    { kind: "video", url: "https://x.com/orig_band/status/2134967202235420911", poster: "https://pbs.twimg.com/v.jpg" },
  ]);
  assert.match(c.bodyText ?? "", /【引用 @q_user】Quoted line/);

  // Tombstone quotes are ignored cleanly.
  const withTombstone = fxV2StatusToCandidate({ ...status, quote: { type: "tombstone" } })!;
  assert.equal(withTombstone.xPost?.quoted, null);

  // Reply filtering matches SocialData query semantics.
  const selfReply: FxV2Status = {
    type: "status", id: "555", author: { screen_name: "my_band" }, replying_to: { screen_name: "my_band", status: "554" },
  };
  const otherReply: FxV2Status = {
    type: "status", id: "556", author: { screen_name: "my_band" }, replying_to: { screen_name: "someone", status: "100" },
  };
  assert.equal(keepFxStatus(selfReply, "my_band", true), true);
  assert.equal(keepFxStatus(selfReply, "my_band", false), false);
  assert.equal(keepFxStatus(otherReply, "my_band", true), false);
});

test("fallback stays off unless FXTWITTER_FALLBACK_ENABLED=true and never triggers on 401/402", async () => {
  fxHits.length = 0;
  sdStatus = 500;
  process.env.FXTWITTER_FALLBACK_ENABLED = "false";
  assert.equal((await collectXShard(`editorial:off-${T}`, IDS)).status, "failed");
  assert.equal(fxHits.length, 0, "valve off never hits fxtwitter");

  process.env.FXTWITTER_FALLBACK_ENABLED = "true";
  sdStatus = 402;
  assert.equal((await collectXShard(`editorial:402-${T}`, IDS)).status, "failed");
  assert.equal(fxHits.length, 0, "billing refusal never hits fxtwitter");
});

test("shard falls back to fxtwitter on SocialData 500 without advancing lastTweetId or last_ok_at", async () => {
  await sql`UPDATE sources SET fail_count = 0, health = 'ok', last_ok_at = ${OLD_OK},
            cursor = ${sql.json({ initializedAt: OLD_OK.toISOString(), lastTweetId: String(WATERMARK) })}
            WHERE id IN ${sql(IDS)}`;
  await sql`DELETE FROM articles WHERE source_id IN ${sql(IDS)}`;
  fxHits.length = 0;
  fxReplies.clear();
  sdStatus = 500;
  process.env.FXTWITTER_FALLBACK_ENABLED = "true";

  // One account fails on fxtwitter too; the other two still ingest.
  fxReplies.set(HANDLES[2]!, new Reply(500, { code: 500, results: [] }));
  const res = await collectXShard(`editorial:fx-${T}`, IDS);
  assert.equal(res.status, "ok");
  assert.equal(res.found, 4, "2 accounts x (1 original + 1 retweet); reply excluded");
  assert.equal(res.created, 4);
  assert.deepEqual(fxHits.sort(), HANDLES.map((h) => `/2/profile/${h}/statuses`).sort());

  for (const id of IDS) {
    const s = await sourceRow(id);
    assert.equal(s.cursor.lastTweetId, String(WATERMARK), "SocialData watermark stays put");
    assert.equal(s.last_ok_at?.toISOString(), OLD_OK.toISOString(), "SocialData last_ok_at stays honest");
    assert.equal(s.health, "degraded", "still degraded while SocialData fails");
    assert.equal(s.fail_count, 1);
    assert.equal(s.next_mins, 60, "gentle 60-minute retry cadence");
  }
  const runs = await sql<{ source_id: string; status: string; found_count: number; detail: { fallback?: string; fxOk?: number; fxFailed?: number } }[]>`
    SELECT DISTINCT ON (source_id) source_id, status, found_count, detail
    FROM fetch_runs WHERE source_id IN ${sql(IDS)} ORDER BY source_id, id DESC`;
  const byId = new Map(runs.map((r) => [r.source_id, r]));
  assert.equal(byId.get(IDS[0]!)!.status, "ok");
  assert.equal(byId.get(IDS[0]!)!.found_count, 2);
  assert.equal(byId.get(IDS[0]!)!.detail.fallback, "fxtwitter");
  assert.equal(byId.get(IDS[0]!)!.detail.fxOk, 2);
  assert.equal(byId.get(IDS[0]!)!.detail.fxFailed, 1);
  assert.equal(byId.get(IDS[2]!)!.status, "failed");

  // Deduplication keeps total unchanged when repeated.
  const second = await collectXShard(`editorial:fx2-${T}`, IDS);
  assert.equal(second.status, "ok");
  assert.equal(second.created, 0);

  // Total fxtwitter outage falls back to normal failed backoff.
  for (const h of HANDLES) fxReplies.set(h, new Reply(404, { code: 404, results: [] }));
  const totalFail = await collectXShard(`editorial:fx-down-${T}`, IDS);
  assert.equal(totalFail.status, "failed");
  assert.match(totalFail.error ?? "", /fxtwitter fallback failed/);
  assert.ok((await sourceRow(IDS[0]!)).next_mins >= 90, "total outage uses normal backoff");

  // Single-source manual run also falls back on SocialData 500.
  fxReplies.clear();
  const single = await collectSource(IDS[0]!, { force: true });
  assert.equal(single.status, "ok");
  assert.equal(single.found, 2);
  assert.equal((await sourceRow(IDS[0]!)).cursor.lastTweetId, String(WATERMARK));
});
