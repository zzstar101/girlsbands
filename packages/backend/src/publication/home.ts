// Homepage figures use the same public scope and date reader as the feed and calendar.
import type { DeadlineView, HomeResponse } from "@girlsbands/contracts/site";
import { ENTITIES, FRANCHISES } from "@girlsbands/industry/taxonomy";
import { beijingDate } from "@girlsbands/contracts/time";
import { sql } from "../db.ts";
import { deadlineRange, jstDate, addDays } from "./deadlines.ts";
import { entityTags, hasItemPage } from "./rules.ts";
import { listedCondition } from "./scope.ts";

const BAND_IDS = Object.entries(ENTITIES).filter(([, e]) => e.kind === "band").map(([id]) => id);
const BAND_SET = new Set(BAND_IDS);
const TRACK_KEYS = ["live", "ticket", "release", "notice", "game"] as const;
const TRACK_SET = new Set<string>(TRACK_KEYS);
const FRANCHISE_META = FRANCHISES.map((id) => {
  const tags = entityTags(id);
  return { id, tagSet: new Set(tags), memberSet: new Set(tags.map((t) => t.slice(7))) };
});

export async function loadHome(now = new Date()): Promise<HomeResponse> {
  const today = beijingDate(now);
  const from = jstDate(now);
  const to = addDays(from, 30);
  const [rows, sources, dates] = await Promise.all([
    sql<{ id: string; title: string; tags: string[]; category: string | null; timeline_at: Date; visibility: string; source_mode: string }[]>`
      SELECT p.article_id AS id, p.title, p.tags, p.category, p.timeline_at, p.visibility, s.participation_mode AS source_mode
      FROM publications p JOIN sources s ON s.id = p.source_id
      WHERE ${listedCondition(now)} AND s.participation_mode = 'editorial'
        AND p.timeline_at >= ${new Date(now.getTime() - 7 * 86_400_000)} AND p.timeline_at <= ${now}
      ORDER BY p.timeline_at DESC, p.article_id`,
    sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sources WHERE enabled`,
    deadlineRange(now, { from, to }),
  ]);

  const bandWeek: Record<string, number> = Object.fromEntries(BAND_IDS.map((id) => [id, 0]));
  const trackCounts: Record<string, number> = Object.fromEntries(TRACK_KEYS.map((k) => [k, 0]));
  const projectState = new Map(FRANCHISE_META.map((f) => [f.id, { latest: null as { id: string; title: string } | null, today: 0, deadlines: 0 }]));
  let todayCount = 0;

  for (const r of rows) {
    if (!hasItemPage({ visibility: r.visibility, sourceMode: r.source_mode })) continue;
    const isToday = beijingDate(r.timeline_at) === today;
    if (isToday) todayCount += 1;
    if (r.category && TRACK_SET.has(r.category)) trackCounts[r.category] = (trackCounts[r.category] ?? 0) + 1;
    const seenBands = new Set<string>();
    for (const tag of r.tags) {
      if (tag.startsWith("entity:")) {
        const id = tag.slice(7);
        if (BAND_SET.has(id) && !seenBands.has(id)) {
          seenBands.add(id);
          bandWeek[id] = (bandWeek[id] ?? 0) + 1;
        }
      }
    }
    for (const f of FRANCHISE_META) {
      if (r.tags.some((t) => f.tagSet.has(t))) {
        const st = projectState.get(f.id)!;
        if (!st.latest) st.latest = { id: r.id, title: r.title };
        if (isToday) st.today += 1;
      }
    }
  }

  // Timed dates already passed today must not keep a live countdown on the homepage.
  // Bare dates remain day-level facts, never invented 23:59 deadlines.
  const nowMs = now.getTime();
  const weekEnd = addDays(from, (7 - new Date(`${from}T00:00:00Z`).getUTCDay()) % 7);
  const bandMonthDeadlines: Record<string, number> = Object.fromEntries(BAND_IDS.map((id) => [id, 0]));
  const dayBuckets = new Map<string, DeadlineView[]>();
  let soonCount = 0;
  let weekDeadlines = 0;
  let upcomingTotal = 0;

  for (const d of dates) {
    if (d.at.length !== 10 && Date.parse(`${d.at}:00+09:00`) < nowMs) continue;
    upcomingTotal += 1;
    let bucket = dayBuckets.get(d.day);
    if (!bucket) dayBuckets.set(d.day, (bucket = []));
    bucket.push(d);
    if (d.kind === "lottery_end" || d.kind === "stream_end") {
      if (d.soon) soonCount += 1;
      if (d.day <= weekEnd) weekDeadlines += 1;
      const seenSub = new Set<string>();
      for (const s of d.subjects) {
        if (BAND_SET.has(s) && !seenSub.has(s)) {
          seenSub.add(s);
          bandMonthDeadlines[s] = (bandMonthDeadlines[s] ?? 0) + 1;
        }
      }
      for (const f of FRANCHISE_META) {
        if (d.subjects.some((s) => f.memberSet.has(s))) projectState.get(f.id)!.deadlines += 1;
      }
    }
  }

  return {
    computedAt: now.toISOString(),
    today,
    stats: {
      today: todayCount,
      soon: soonCount,
      weekDeadlines,
      monthDates: upcomingTotal,
      bands: BAND_IDS.length,
      sources: sources[0]?.n ?? 0,
    },
    bandWeek,
    trackCounts,
    bandMonthDeadlines,
    projects: Object.fromEntries(projectState),
    deadlines: {
      computedAt: now.toISOString(),
      from,
      to,
      total: upcomingTotal,
      days: [...dayBuckets.entries()].map(([date, items]) => ({ date, items })),
    },
  };
}
