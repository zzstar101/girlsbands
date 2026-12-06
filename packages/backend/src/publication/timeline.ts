// Selected news timeline: one card per fact, or per standalone article. Only duplicate reports
// fold together. Each fact stays at its first appearance; other news in its story never moves it.
import type { ChangeKind, GroupInfo, TimelineCard, TimelineFilters, TimelineResponse } from "@girlsbands/contracts/site";
import { isLoudChange } from "@girlsbands/contracts/site";
import { attachFeedDatesForIds } from "./feed-dates.ts";
import { beijingDate, beijingMidnight } from "@girlsbands/contracts/time";
import { sql } from "../db.ts";
import { cachedByKey } from "../lib/cache.ts";
import { pickRepresentative, REPRESENTATIVE_COLUMNS, type RepresentativeRow } from "./representative.ts";
import { decodeCursor, encodeCursor, InvalidCursorError, queryBinding } from "../lib/cursor.ts";
import {
  ITEM_COLUMNS, ITEM_FROM, categoryCondition, channelCondition, subjectCondition, subjectKey, tagCondition, toFeedItemSummary,
  type ItemRow,
} from "./items.ts";
import { evidenceCondition, listedCondition, ownFactEvidenceCondition, selectedCondition } from "./scope.ts";

export interface TimelineQuery extends TimelineFilters {
  cursor?: string | null;
  limit?: number;
  now?: Date;
}

/** 时间线角标只提醒最近 7 天内的变化：更早的变化读者在事件页上看得见，不值得天天挂个 ⚠️。 */
const CHANGE_BADGE_MS = 7 * 86_400_000;

interface GroupRow {
  gk: string;
  anchor_at: Date;
}

function filterSql(q: TimelineQuery) {
  return sql`${channelCondition(q.channel)} ${categoryCondition(q.category)} ${tagCondition(q.tag)} ${subjectCondition(q.subjects)}`;
}

// The cursor belongs to one filter set: a page opened under 只看关注 must not resume as the unfiltered
// feed (or as somebody else's subjects), so the binding carries them too — and with it the cache key.
function binding(q: TimelineQuery): string {
  return queryBinding({ c: q.channel, k: q.category, t: q.tag, s: subjectKey(q.subjects) });
}

/**
 * Public pool reports linked to the given facts, under the same
 * filters (non-selected included): the sets "另有 N 家信源报道" expands and the group counts come from.
 */
async function groupPool(q: TimelineQuery, now: Date, factIds: number[]) {
  if (!factIds.length) return [];
  return sql<{ fact_id: number; article_id: string; source_id: string }[]>`
    SELECT DISTINCT f.id AS fact_id, p.article_id, p.source_id
    FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
    WHERE f.id IN ${sql(factIds)}
      AND ${evidenceCondition()} AND ${listedCondition(now)} ${filterSql(q)}`;
}

/**
 * The selected set grouped into cards (fact or standalone item) with their anchor times, newest
 * first. Every timeline page and its day counts read this list; it is kept for five seconds per
 * filter scope (a newly selected report appears at most that much later).
 */
const groupedAnchors = cachedByKey(binding, (q: TimelineQuery) => queryGroupedAnchors(q, new Date()), { freshMs: 5000, maxStaleMs: 5000, maxKeys: 50 });

async function queryGroupedAnchors(q: TimelineQuery, now: Date) {
  const rows = (
    await sql<{ gk: string; anchor_at: Date }[]>`
      WITH base AS (
        SELECT p.sort_at, CASE WHEN p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()}
          THEN 'f' || p.fact_id::text ELSE 'a' || p.article_id END AS gk
        FROM publications p
        WHERE ${selectedCondition(now)} ${filterSql(q)}
      )
      SELECT gk, min(sort_at) AS anchor_at FROM base GROUP BY gk ORDER BY anchor_at DESC, gk COLLATE "C" DESC`
  ).map((r) => ({ gk: r.gk, anchor: r.anchor_at.getTime() }));
  return rows;
}

const UNFILTERED_QUERY: TimelineQuery = { channel: "all", category: null, tag: null, subjects: [] };

/** First index whose anchor is strictly below `bound` (in descending-anchor array). */
function firstBelow(grouped: readonly { anchor: number }[], bound: number): number {
  let lo = 0, hi = grouped.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (grouped[mid]!.anchor >= bound) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Counts requested Beijing days over anchors already sorted newest first. */
export function countTimelineDays(grouped: readonly { anchor: number }[], days: ReadonlySet<string>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const day of days) {
    const start = beijingMidnight(day).getTime();
    const count = firstBelow(grouped, start) - firstBelow(grouped, start + 86_400_000);
    if (count) counts[day] = count;
  }
  return counts;
}

export async function loadTimeline(q: TimelineQuery): Promise<Omit<TimelineResponse, "hot">> {
  const now = q.now ?? new Date();
  const limit = Math.min(Math.max(q.limit ?? 20, 1), 40);
  const bind = binding(q);
  let after: { a: number; g: string } | null = null;
  if (q.cursor) {
    const c = decodeCursor<{ a: number; g: string; b: string }>("tl2", q.cursor);
    if (c.b !== bind || typeof c.a !== "number" || typeof c.g !== "string") throw new InvalidCursorError("cursor does not match this query");
    after = { a: c.a, g: c.g };
  }

  // A given clock (tests, replays) reads afresh.
  const grouped = q.now ? await queryGroupedAnchors(q, now) : await groupedAnchors(q);
  const start = after ? grouped.findIndex((g) => g.anchor < after!.a || (g.anchor === after!.a && g.gk < after!.g)) : 0;
  const groups: GroupRow[] = (start < 0 ? [] : grouped.slice(start, start + limit + 1)).map((g) => ({ gk: g.gk, anchor_at: new Date(g.anchor) }));

  const page = groups.slice(0, limit);
  const hasMore = groups.length > limit;

  const factIds = page.filter((g) => g.gk.startsWith("f")).map((g) => Number(g.gk.slice(1)));

  // Read only ranking fields for the whole group; bodies, media and translations are hydrated for this page's representatives.
  // 变更角标顺着事实找到所属事件的最新 story_digests，一并在同一批 Promise.all 里取回，省掉两趟串行查询。
  type Member = RepresentativeRow & Pick<ItemRow, "id"> & { fact_id: number };
  type FactInfo = {
    id: number;
    public_id: string;
    story_id: number | null;
    story_public_id: string | null;
    change_kinds: string[] | null;
    digest_created_at: Date | null;
  };
  const isUnfiltered = q.channel === "all" && !q.category && !q.tag && !(q.subjects?.length);
  const [members, pool, factRows, unfilteredGrouped] = await Promise.all([
    factIds.length
      ? sql<Member[]>`
        SELECT p.fact_id, p.article_id AS id, p.body_mode, p.score, p.timeline_at, ${REPRESENTATIVE_COLUMNS}
        FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
        WHERE p.fact_id = ANY(${factIds}::bigint[])
          AND ${selectedCondition(now)} AND ${ownFactEvidenceCondition()} ${filterSql(q)}`
      : Promise.resolve([] as Member[]),
    groupPool(q, now, factIds),
    factIds.length
      ? sql<FactInfo[]>`
        SELECT f.id, f.public_id, f.story_id, st.public_id AS story_public_id,
               sd.change_kinds, sd.created_at AS digest_created_at
        FROM facts f
        LEFT JOIN stories st ON st.id = f.story_id
        LEFT JOIN LATERAL (
          SELECT change_kinds, created_at FROM story_digests
          WHERE story_id = f.story_id ORDER BY version DESC LIMIT 1
        ) sd ON f.story_id IS NOT NULL
        WHERE f.id = ANY(${factIds}::bigint[])`
      : Promise.resolve([] as FactInfo[]),
    isUnfiltered
      ? Promise.resolve(grouped)
      : (q.now ? queryGroupedAnchors(UNFILTERED_QUERY, now) : groupedAnchors(UNFILTERED_QUERY)),
  ]);
  const factInfo = new Map<number, FactInfo>(factRows.map((f) => [Number(f.id), f]));
  const membersByFact = new Map<number, Member[]>();
  for (const m of members) {
    const k = Number(m.fact_id);
    let list = membersByFact.get(k);
    if (!list) membersByFact.set(k, (list = []));
    list.push(m);
  }
  const poolByFact = new Map<number, Array<{ fact_id: number; article_id: string; source_id: string }>>();
  for (const r of pool) {
    const k = Number(r.fact_id);
    let list = poolByFact.get(k);
    if (!list) poolByFact.set(k, (list = []));
    list.push(r);
  }

  // 情报变更（W14）：只给最近 7 天内有醒目变化的事件挂角标 —— 角标是提醒，不是日志。
  const badgeFor = (factId: number): TimelineCard["change"] => {
    const info = factInfo.get(factId);
    if (!info || info.story_id === null || !info.story_public_id || !info.digest_created_at) return undefined;
    if (now.getTime() - info.digest_created_at.getTime() > CHANGE_BADGE_MS) return undefined;
    const kinds = (info.change_kinds ?? []).filter((kind): kind is ChangeKind => isLoudChange(kind as ChangeKind));
    if (kinds.length === 0) return undefined;
    return { kinds, at: info.digest_created_at.toISOString(), storyPublicId: info.story_public_id };
  };

  const planned: Array<{ key: string; anchorAt: string; id: string; group: GroupInfo | null; change?: TimelineCard["change"] }> = [];
  for (const g of page) {
    if (g.gk.startsWith("a")) {
      planned.push({ key: g.gk, anchorAt: g.anchor_at.toISOString(), id: g.gk.slice(1), group: null });
      continue;
    }
    const factId = Number(g.gk.slice(1));
    const candidates = membersByFact.get(factId);
    if (!candidates?.length) continue;
    const rep = pickRepresentative(candidates);
    const reports = poolByFact.get(factId) ?? [];
    const repSource = reports.find((r) => r.article_id === rep.id)?.source_id;
    const otherSources = new Set<string>();
    const allArticles = new Set<string>();
    for (const r of reports) {
      allArticles.add(r.article_id);
      if (r.source_id !== repSource) otherSources.add(r.source_id);
    }
    const group: GroupInfo = {
      factId: factInfo.get(factId)?.public_id ?? String(factId),
      additionalSourceCount: otherSources.size,
      reportCount: allArticles.size,
    };
    const showGroup = group.reportCount > 1;
    planned.push({ key: g.gk, anchorAt: g.anchor_at.toISOString(), id: rep.id, group: showGroup ? group : null, change: badgeFor(factId) });
  }

  // Day header counts for the days on this page, over the full grouped set.
  const days = new Set(page.map((g) => beijingDate(g.anchor_at)));
  const dayCounts = countTimelineDays(grouped, days);

  // Rank the full day's representatives, not just this cursor page. A filter may hide the
  // day's headliner but never awards a second one to a lower scoring report.
  // Reuse the unfiltered grouped anchors via binary search so only the rows from these 1-3 days are read.
  const dayFactIds: number[] = [];
  const dayArticleIds: string[] = [];
  const dayByGk = new Map<string, string>();
  for (const day of days) {
    const start = beijingMidnight(day).getTime();
    const lo = firstBelow(unfilteredGrouped, start + 86_400_000);
    const hi = firstBelow(unfilteredGrouped, start);
    for (let i = lo; i < hi; i++) {
      const entry = unfilteredGrouped[i]!;
      dayByGk.set(entry.gk, day);
      if (entry.gk.startsWith("f")) dayFactIds.push(Number(entry.gk.slice(1)));
      else dayArticleIds.push(entry.gk.slice(1));
    }
  }

  type HeadlineMember = RepresentativeRow & { id: string; fact_id: number | null; own_fact: boolean };
  const plannedIds = planned.map((p) => p.id);
  // Recheck scope when hydrating: a withdrawal may commit after the narrow representative read.
  const [hydratedRows, prefetchedDates, headlineCandidates] = await Promise.all([
    plannedIds.length
      ? sql<ItemRow[]>`
          SELECT ${ITEM_COLUMNS} ${ITEM_FROM} WHERE p.article_id IN ${sql(plannedIds)}
            AND ${selectedCondition(now)} ${filterSql(q)}`
      : Promise.resolve([] as ItemRow[]),
    plannedIds.length ? attachFeedDatesForIds(plannedIds, now) : Promise.resolve(null),
    dayFactIds.length || dayArticleIds.length
      ? sql<HeadlineMember[]>`
          SELECT p.article_id AS id, p.fact_id,
                 (p.fact_id IS NOT NULL AND ${ownFactEvidenceCondition()}) AS own_fact,
                 p.body_mode, p.score, p.timeline_at, ${REPRESENTATIVE_COLUMNS}
          FROM publications p JOIN sources s ON s.id = p.source_id LEFT JOIN facts f ON f.id = p.fact_id
          WHERE ${selectedCondition(now)} AND (
            ${dayFactIds.length ? sql`p.fact_id = ANY(${dayFactIds}::bigint[])` : sql`FALSE`}
            OR ${dayArticleIds.length ? sql`p.article_id = ANY(${dayArticleIds}::text[])` : sql`FALSE`}
          )`
      : Promise.resolve([] as HeadlineMember[]),
  ]);

  const rows = new Map(hydratedRows.map((row) => [row.id, row]));
  const cards: TimelineCard[] = planned.flatMap(({ id, key, anchorAt, group, change }) => {
    const row = rows.get(id);
    if (!row) return [];
    const item = toFeedItemSummary(row);
    if (prefetchedDates) {
      item.dates = prefetchedDates.byItem.get(item.id) ?? [];
      item.datesFrom = prefetchedDates.from;
    }
    return [{ key, anchorAt, item, group, ...(change ? { change } : {}) }];
  });

  if (days.size) {
    const byGroup = new Map<string, HeadlineMember[]>();
    for (const row of headlineCandidates) {
      const gk = row.own_fact && row.fact_id !== null ? `f${row.fact_id}` : `a${row.id}`;
      if (!dayByGk.has(gk)) continue;
      let list = byGroup.get(gk);
      if (!list) byGroup.set(gk, (list = []));
      list.push(row);
    }
    const best = new Map<string, HeadlineMember>();
    for (const [gk, list] of byGroup) {
      const rep = pickRepresentative(list);
      if (rep.score === null) continue;
      const day = dayByGk.get(gk)!;
      const prev = best.get(day);
      if (!prev || rep.score > prev.score! || (rep.score === prev.score && rep.id < prev.id)) best.set(day, rep);
    }
    for (const card of cards) card.headliner = best.get(beijingDate(card.anchorAt))?.id === card.item.id;
  }

  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor("tl2", { a: last.anchor_at.getTime(), g: last.gk, b: bind }) : null;
  return { filters: { channel: q.channel, category: q.category, tag: q.tag, subjects: [...(q.subjects ?? [])] }, cards, nextCursor, dayCounts };
}
