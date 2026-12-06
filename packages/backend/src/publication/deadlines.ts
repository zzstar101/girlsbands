// The deadline radar: the dated events a report's own text states, read back out of the structure step
// (`analyses.output.fact.deadlines`, written by editorial/analyze.ts). Nothing new is inferred here — an
// entry only exists when the original wording it quotes was found verbatim in that report.
//
// `at` is the wall clock the announcement itself gives, and `timezone` says which clock that is: a
// Japanese source states Japan time, a mainland one Beijing time (sources/timezone.ts), and a show abroad
// its own place's time where the announcement says so (「現地時間」, see `datedZone`). The day buckets
// are the announcement's own calendar rather than the Beijing one the rest of the site uses, because a
// deadline that closes at 23:59 local is a thing the reader must act on that day, and converting it to
// another calendar would move it to the day before.
//
// Scope: the listed set (public, pool eligible, released) rather than the selected set. A lottery closing
// is something the reader cannot miss even when the announcement that carried it was not worth pushing as
// news; the reports that did clear the bar carry `selected` and sort first within their day.
import type { ActionCenterResponse, DeadlineKind, DeadlinesResponse, DeadlineView, Timezone } from "@girlsbands/contracts/site";
import { DEADLINE_KINDS, TICKET_ROUND_KINDS, type TicketRoundKind } from "@girlsbands/contracts/site";
import { timezoneDate } from "@girlsbands/contracts/time";
import { sql } from "../db.ts";
import { deadlineInstant, isTimezone, splitDeadlineAt, statedTimezone, timezoneOf } from "../sources/timezone.ts";
import { entityIds, entityTags, organizerColumn, organizerOf, publicSourceName, hasItemPage } from "./rules.ts";
import { evidenceCondition, listedCondition } from "./scope.ts";
import { roundNote, roundSlotKind, type RoundSlot } from "./tickets.ts";

const JST_OFFSET_MS = 9 * 3600 * 1000;
const DAY_MS = 86_400_000;
const SOON_MS = 2 * DAY_MS;
/** Still ahead, and within two days. */
export const isSoon = (msAhead: number) => msAhead > 0 && msAhead <= SOON_MS;
/** The most rows one window reads; the calendar's year and the radar's month both fit inside it. */
const MAX_LIMIT = 2_000;
const KINDS: ReadonlySet<string> = new Set<string>(DEADLINE_KINDS);
const ROUND_KINDS: ReadonlySet<string> = new Set<string>(TICKET_ROUND_KINDS);
const SLOTS: ReadonlySet<string> = new Set<string>(["applyStart", "applyEnd", "resultOn", "paymentDueOn"]);
/** Dates that close a window: miss one and the ticket, the stream or the payment is gone. */
const CLOSING_KINDS: ReadonlySet<string> = new Set<string>(["lottery_end", "sale_end", "stream_end", "payment_deadline"]);
/** Dates that open one: sales, releases and pre-orders, the things a reader puts on a calendar. */
const OPENING_KINDS: ReadonlySet<string> = new Set<string>(["sale_start", "release_start", "merch_start"]);
/** The action center is a glance, not the radar: it looks at the near days only. */
const ACTION_DAYS = 14;

/** `YYYY-MM-DD` of the instant on the Japan calendar. */
export function jstDate(instant: Date): string {
  return new Date(instant.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * What one dated row can prove about being the same thing as another: the model's own identity first
 * (the story, then the fact), then — for the rows the grouping step never reached — the object the
 * announcement wrote down itself, and last the subjects plus the announcement's own clock. A row with
 * none of those keeps its own identity, so it is listed once per item rather than merged with a
 * neighbour it cannot prove.
 */
function rowIdentity(r: Row, subjects: string[], timezone: string): string {
  if (r.story_id !== null) return `s${r.story_id}`;
  if (r.fact_id !== null) return `f${r.fact_id}`;
  const object = normalizedObject(r.object);
  if (object) return `o${object}`;
  if (subjects.length) return `t${[...subjects].sort().join(",")}@${timezone}`;
  return `a${r.item_id}`;
}

/**
 * The object text without what only differs by how a post was written: case, whitespace, punctuation,
 * quotes and brackets — ASCII and full-width — go, letters, digits and CJK stay. 「Girl's UP!!! vol.421」
 * and 「Girls UP!!! VOL.421」 are the same event; 「10/22 渋谷eggman 公演」 and 「10/23 …」 are not.
 */
function normalizedObject(text: string | null): string {
  return (text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * 情报变更（W14）落在雷达上的那句话：取消的演出不该再挂着等人抢票；延期或改期的演出只按最新一次
 * 公告的日期算，否则旧公告里的原定日期会跟新日期一起列出来。两个窗口查询（按天、按月份）共用这组
 * CTE 与下面两个条件，免得两边各写一份慢慢走散。
 */
function changeWindow(now: Date, scope?: { storyId?: number; itemIds?: string[] }) {
  const storyScope = scope?.storyId !== undefined
    ? sql`AND sd.story_id = ${scope.storyId}`
    : scope?.itemIds
      ? sql`AND sd.story_id IN (SELECT p0.story_id FROM publications p0 WHERE p0.article_id = ANY(${scope.itemIds}::text[]) AND p0.story_id IS NOT NULL)`
      : sql``;
  return sql`changed AS (
      SELECT DISTINCT ON (sd.story_id) sd.story_id, sd.change_kinds
      FROM story_digests sd
      WHERE sd.change_kinds && ARRAY['cancelled', 'postponed', 'time']
        ${storyScope}
      ORDER BY sd.story_id, sd.version DESC
    ), retired AS (
      SELECT story_id FROM changed WHERE 'cancelled' = ANY(change_kinds)
    ), restated AS (
      SELECT story_id FROM changed
      WHERE NOT ('cancelled' = ANY(change_kinds)) AND change_kinds && ARRAY['postponed', 'time']
    ), newest AS (
      SELECT DISTINCT ON (f.story_id) f.story_id, p.article_id
      FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id JOIN publications p ON p.article_id = fa.article_id
      WHERE f.story_id IN (SELECT story_id FROM restated) AND ${evidenceCondition()} AND ${listedCondition(now)}
      ORDER BY f.story_id, coalesce(p.published_at, p.discovered_at) DESC, p.article_id
    )`;
}

/** 取消掉的演出：公告与轮次两支都要整条去掉。 */
function notRetired() {
  return sql`AND NOT EXISTS (SELECT 1 FROM retired r WHERE r.story_id = p.story_id)`;
}

/** 延期 / 改期过的演出：公告那一支只留最新一次公告，轮次那一支本来就是按演出重算的。 */
function latestOnly() {
  return sql`AND (p.story_id IS NULL OR NOT EXISTS (SELECT 1 FROM restated r WHERE r.story_id = p.story_id)
      OR EXISTS (SELECT 1 FROM newest n WHERE n.story_id = p.story_id AND n.article_id = p.article_id))`;
}

/** A JST day shifted by whole days — month arithmetic for the calendar and the export. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

interface Row {
  item_id: string;
  /** 同一件事（故事、其次事实）的几篇报道只列一次：这两列是合并的依据。 */
  story_id: number | null;
  fact_id: number | null;
  title: string;
  url: string;
  category: string | null;
  tags: string[];
  selected: boolean;
  published_at: Date | null;
  source_name: string;
  source_mode: string;
  source_config: Record<string, unknown> | null;
  kind: string | null;
  at: string | null;
  note: string | null;
  /** 公告自己写下的「这是什么」（`analyses.output.fact.object`）：没有事实身份的行靠它认同一件事。 */
  object: string | null;
  /** 轮次那一支的列（公告那一支全是 null）：哪一种受理、是四个日期槽位里的哪一个。 */
  round_kind: string | null;
  round_slot: string | null;
  round_timezone: string | null;
  platform: string | null;
  /** 谁办的这场活动，`official` / `fan` / null；来源身份与抽取判定已经在 SQL 里合成一列。 */
  organizer: string | null;
  /** 公告那一支：抽出这个日期的原句，与它挂着的演出（没挂就是 null）的钟和日子。 */
  quote: string | null;
  live_zone: string | null;
  live_starts_on: string | null;
  live_ends_on: string | null;
}

/**
 * 公告那一支的一个日期按哪个钟读，null 就是来源那一地的钟。演出当天（开演日到最后一天）按演出所在地
 * 的钟 —— 香港公演的开演时刻是香港的钟；别的日期（抽选、发售）只有原句写明「現地時間」或点名了钟
 * 才换（sources/timezone.ts 的 `statedTimezone`），没写就不猜。
 */
function datedZone(r: Row, day: string): Timezone | null {
  const live = isTimezone(r.live_zone) ? r.live_zone : null;
  if (live && r.kind === "event" && r.live_starts_on !== null && day >= r.live_starts_on && day <= (r.live_ends_on ?? r.live_starts_on)) {
    return live;
  }
  return statedTimezone(`${r.quote ?? ""}\n${r.note ?? ""}`, live);
}

/**
 * The dated rows inside a JST window, bucketed by day, oldest first. `at` sorts as text because the
 * stored format is zero-padded ISO — `2026-10-04` < `2026-10-04T10:00` < `2026-10-05`. `storyId`
 * narrows it to one event's own reports; `subject` to one entity and everything in its series.
 *
 * Two sources of dates, unioned: what each report's own text states, and the ticket rounds of the
 * shows it is about (ticket_rounds, written by lives/tickets.ts). A show that has rounds keeps its
 * ticket dates from there and its report's own ticket-ish entries are dropped, so the same closing
 * day cannot appear twice.
 */
async function deadlineWindow(
  now: Date,
  opts: { from: string; to: string; limit: number; storyId?: number; subject?: string; itemIds?: string[] },
): Promise<{ days: Array<{ date: string; items: DeadlineView[] }>; total: number }> {
  if (opts.itemIds?.length === 0) return { days: [], total: 0 };
  const toExclusive = addDays(opts.to, 1);
  const itemFilter = opts.itemIds ? sql`AND p.article_id = ANY(${opts.itemIds}::text[])` : sql``;
  const storyFilter = opts.storyId === undefined ? sql`` : sql`AND p.story_id = ${opts.storyId}`;
  const subjectFilter = opts.subject === undefined ? sql`` : sql`AND p.tags && ${entityTags(opts.subject)}::text[]`;
  // 公告日期直接走带索引的 analysis_deadlines（0075），不再扫描全表 analyses 并逐行解包 JSONB；
  // 票务轮次去重拆成 live_event_id / first_article_id 两条 NOT EXISTS，确保两侧都能命中索引。
  const rows = await sql<Row[]>`
    WITH ${changeWindow(now, { storyId: opts.storyId, itemIds: opts.itemIds })}, dated AS (
      SELECT p.article_id AS item_id, p.title, p.url, p.category, p.tags, p.selected, p.published_at, p.story_id, p.fact_id,
             s.name AS source_name, s.participation_mode AS source_mode, s.config AS source_config,
             ad.kind AS kind, ad.at AS at, ad.note AS note, ad.fact_object AS object,
             NULL::text AS round_kind, NULL::text AS round_slot, NULL::text AS round_timezone, NULL::text AS platform,
             ad.quote AS quote, le.timezone AS live_zone,
             le.starts_on::text AS live_starts_on, le.ends_on::text AS live_ends_on,
             CASE WHEN s.config->'_girlsbands'->>'fanPlatform' = 'true' THEN 'fan' ELSE ad.organizer END AS organizer,
             ad.ordinal AS sort_ord
      FROM analysis_deadlines ad
      JOIN publications p ON p.analysis_id = ad.analysis_id
      JOIN sources s ON s.id = p.source_id
      LEFT JOIN facts f ON f.id = p.fact_id
      LEFT JOIN live_events le ON le.id = f.live_event_id
      WHERE ${listedCondition(now)}
        ${itemFilter}
        ${storyFilter}
        ${subjectFilter}
        AND ad.at >= ${opts.from} AND ad.at < ${toExclusive}
        ${notRetired()}
        ${latestOnly()}
        -- 这一天已经由轮次接管时不再重复列出：报告自己写出的票务日期与 ticket_rounds 说的是同一天。
        AND NOT (
          ad.kind IN ('lottery_start', 'lottery_end', 'sale_start', 'sale_end', 'result', 'payment_deadline')
          AND (
            (f.live_event_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM ticket_rounds tr
              WHERE tr.live_event_id = f.live_event_id
                AND substring(ad.at FROM 1 FOR 10) IN (
                  substring(tr.apply_start_at FROM 1 FOR 10), substring(tr.apply_end_at FROM 1 FOR 10),
                  substring(tr.result_on FROM 1 FOR 10), substring(tr.payment_due_on FROM 1 FOR 10)
                )
            ))
            OR EXISTS (
              SELECT 1 FROM ticket_rounds tr
              WHERE tr.first_article_id = p.article_id
                AND substring(ad.at FROM 1 FOR 10) IN (
                  substring(tr.apply_start_at FROM 1 FOR 10), substring(tr.apply_end_at FROM 1 FOR 10),
                  substring(tr.result_on FROM 1 FOR 10), substring(tr.payment_due_on FROM 1 FOR 10)
                )
            )
          )
        )
      UNION ALL
      SELECT p.article_id AS item_id, p.title, p.url, p.category, p.tags, p.selected, p.published_at, p.story_id, p.fact_id,
             s.name AS source_name, s.participation_mode AS source_mode, s.config AS source_config,
             NULL::text AS kind, e.slot_at AS at, NULL::text AS note, an.output->'fact'->>'object' AS object,
             tr.kind AS round_kind, e.slot AS round_slot, tr.timezone AS round_timezone, tr.platform AS platform,
             NULL::text AS quote, NULL::text AS live_zone, NULL::text AS live_starts_on, NULL::text AS live_ends_on,
             ${organizerColumn()} AS organizer,
             0 AS sort_ord
      FROM ticket_rounds tr
      JOIN publications p ON p.article_id = tr.first_article_id
      JOIN sources s ON s.id = p.source_id
      LEFT JOIN analyses an ON an.id = p.analysis_id
      CROSS JOIN LATERAL (VALUES
        ('applyStart', tr.apply_start_at), ('applyEnd', tr.apply_end_at),
        ('resultOn', tr.result_on), ('paymentDueOn', tr.payment_due_on)
      ) AS e(slot, slot_at)
      WHERE ${listedCondition(now)}
        ${itemFilter}
        ${storyFilter}
        ${subjectFilter}
        ${notRetired()}
        AND e.slot_at IS NOT NULL
        AND e.slot_at >= ${opts.from} AND e.slot_at < ${toExclusive}
    )
    SELECT * FROM dated ORDER BY at, selected DESC, published_at NULLS LAST, item_id, sort_ord LIMIT ${opts.limit}`;

  const days = new Map<string, DeadlineView[]>();
  let total = 0;
  // 同一件事、同一种节点、同一天只列一条（站主 2026-10-07）：几家都报了同一场开售，读者只需要看到一次。
  // 认「同一件事」的顺序是 rowIdentity：事实或故事优先，其次是公告自己写的对象（2026-10 补齐的那些条目没进
  // 归组，只有文字可认），再退到「主体集 + 公告自己的钟」。三样都没有的行按条目各列一条——宁可多一条，
  // 也不把两场不同的演出并成一场。行已按「精选在前、发得早的在前」排好，先到的那条留下。
  const seen = new Set<string>();
  for (const r of rows) {
    if (!hasItemPage({ visibility: "public", sourceMode: r.source_mode })) continue;
    const at = r.at;
    // A malformed or time-less row never reaches a reader: the extraction only emits both, and this
    // is the last gate before the page prints a date someone might plan around.
    const split = at === null ? null : splitDeadlineAt(at);
    if (!at || !split) continue;
    const timezone = isTimezone(r.round_timezone) ? r.round_timezone : (datedZone(r, split.day) ?? timezoneOf(r.source_config));
    const roundKind = r.round_kind !== null && ROUND_KINDS.has(r.round_kind) ? (r.round_kind as TicketRoundKind) : null;
    const slot = SLOTS.has(r.round_slot ?? "") ? (r.round_slot as RoundSlot) : null;
    const day = split.day;
    const view: DeadlineView = {
      at,
      day,
      localTime: split.localTime,
      timezone,
      kind: roundKind && slot ? roundSlotKind(roundKind, slot) : KINDS.has(r.kind ?? "") ? (r.kind as DeadlineKind) : "other",
      note: roundKind ? roundNote(roundKind, r.platform) : r.note?.trim() || null,
      itemId: r.item_id,
      title: r.title,
      url: r.url,
      category: (r.category as DeadlineView["category"]) ?? null,
      subjects: entityIds(r.tags ?? []),
      organizer: organizerOf(r.organizer),
      source: { name: publicSourceName(r.source_name) },
      publishedAt: r.published_at ? r.published_at.toISOString() : null,
      selected: r.selected,
      // 已经过去的时刻还留在今天的格子里，但不再算「48 小时内」。
      soon: isSoon(deadlineInstant(day, split.localTime, timezone) - now.getTime()),
    };
    const event = rowIdentity(r, view.subjects, timezone);
    const key = `${event}|${view.kind}|${day}`;
    if (seen.has(key)) continue;
    seen.add(key);
    total += 1;
    const bucket = days.get(day);
    if (bucket) bucket.push(view);
    else days.set(day, [view]);
  }
  return { days: [...days.entries()].map(([date, items]) => ({ date, items })), total };
}

/**
 * Everything due in the next `horizonDays` JST days, bucketed by day, oldest first. `storyId` narrows
 * it to one event's own reports, which is what its page shows; `subject` to one band or project (and
 * its series), which is what its calendar shows.
 */
export async function upcomingDeadlines(
  now = new Date(),
  opts: { horizonDays?: number; limit?: number; storyId?: number; subject?: string; kinds?: readonly DeadlineKind[] } = {},
): Promise<DeadlinesResponse> {
  const horizonDays = Math.min(Math.max(Math.trunc(opts.horizonDays ?? 30), 1), 730);
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 400), 1), MAX_LIMIT);
  const from = jstDate(now);
  const to = addDays(from, horizonDays);
  const { days, total } = await deadlineWindow(now, { from, to, limit, storyId: opts.storyId, subject: opts.subject });
  if (opts.kinds === undefined) return { computedAt: now.toISOString(), from, to, days, total };
  const wanted = new Set<string>(opts.kinds);
  const kept = days
    .map((d) => ({ date: d.date, items: d.items.filter((i) => wanted.has(i.kind)) }))
    .filter((d) => d.items.length > 0);
  return {
    computedAt: now.toISOString(),
    from,
    to,
    days: kept,
    total: kept.reduce((n, d) => n + d.items.length, 0),
  };
}

/**
 * The radar's own rows, split by what the reader can still do about them — the home page's answer to
 * 「现在该做什么」. Every row is one of `upcomingDeadlines`' rows for the same window, so the two can never
 * disagree; each row lands in exactly one bucket, and nothing is inferred from a date the source did not
 * state. `liveToday` and `dueToday` are the days of the announcement's own clock, not the Beijing one.
 */
export async function actionCenter(
  now = new Date(),
  opts: { horizonDays?: number; subject?: string } = {},
): Promise<ActionCenterResponse> {
  const horizonDays = Math.min(Math.max(Math.trunc(opts.horizonDays ?? ACTION_DAYS), 1), 730);
  const from = jstDate(now);
  const to = addDays(from, horizonDays);
  const { days, total } = await deadlineWindow(now, { from, to, limit: 400, subject: opts.subject });
  const out: ActionCenterResponse = {
    computedAt: now.toISOString(),
    from,
    to,
    dueToday: [],
    onSale: [],
    liveToday: [],
    upcoming: [],
    total,
  };
  const todayByZone = new Map<Timezone, string>();
  const localToday = (tz: Timezone) => {
    let d = todayByZone.get(tz);
    if (!d) todayByZone.set(tz, (d = timezoneDate(tz, now)));
    return d;
  };
  for (const day of days) {
    for (const item of day.items) {
      const today = localToday(item.timezone);
      if (item.day === today && item.kind === "event") out.liveToday.push(item);
      else if (item.day === today && CLOSING_KINDS.has(item.kind)) out.dueToday.push(item);
      else if (OPENING_KINDS.has(item.kind)) out.onSale.push(item);
      else out.upcoming.push(item);
    }
  }
  return out;
}

/**
 * The dates of one window as a flat, oldest-first list — a calendar month, or the year the .ics export
 * covers. Same rows as the radar, so the two can never disagree about a date.
 */
export async function deadlineRange(
  now: Date,
  opts: { from: string; to: string; limit?: number; subject?: string; itemIds?: string[] },
): Promise<DeadlineView[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? MAX_LIMIT), 1), MAX_LIMIT);
  const { days } = await deadlineWindow(now, { from: opts.from, to: opts.to, limit, subject: opts.subject, itemIds: opts.itemIds });
  return days.flatMap((d) => d.items);
}

/** The JST months that have a date in the window, oldest first — the calendar's month strip. */
export async function deadlineMonths(now: Date, opts: { from: string; to: string; subject?: string }): Promise<string[]> {
  const toExclusive = addDays(opts.to, 1);
  const subjectFilter = opts.subject === undefined ? sql`` : sql`AND p.tags && ${entityTags(opts.subject)}::text[]`;
  const rows = await sql<{ month: string }[]>`
    WITH ${changeWindow(now)}, months AS (
      SELECT substring(ad.at FROM 1 FOR 7) AS month
      FROM analysis_deadlines ad
      JOIN publications p ON p.analysis_id = ad.analysis_id
      LEFT JOIN facts f ON f.id = p.fact_id
      WHERE ${listedCondition(now)}
        ${subjectFilter}
        AND ad.at >= ${opts.from} AND ad.at < ${toExclusive}
        ${notRetired()}
        ${latestOnly()}
        -- 这一天已经由轮次接管时不再重复列出：报告自己写出的票务日期与 ticket_rounds 说的是同一天。
        AND NOT (
          ad.kind IN ('lottery_start', 'lottery_end', 'sale_start', 'sale_end', 'result', 'payment_deadline')
          AND (
            (f.live_event_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM ticket_rounds tr
              WHERE tr.live_event_id = f.live_event_id
                AND substring(ad.at FROM 1 FOR 10) IN (
                  substring(tr.apply_start_at FROM 1 FOR 10), substring(tr.apply_end_at FROM 1 FOR 10),
                  substring(tr.result_on FROM 1 FOR 10), substring(tr.payment_due_on FROM 1 FOR 10)
                )
            ))
            OR EXISTS (
              SELECT 1 FROM ticket_rounds tr
              WHERE tr.first_article_id = p.article_id
                AND substring(ad.at FROM 1 FOR 10) IN (
                  substring(tr.apply_start_at FROM 1 FOR 10), substring(tr.apply_end_at FROM 1 FOR 10),
                  substring(tr.result_on FROM 1 FOR 10), substring(tr.payment_due_on FROM 1 FOR 10)
                )
            )
          )
        )
      UNION ALL
      SELECT substring(e.slot_at FROM 1 FOR 7) AS month
      FROM ticket_rounds tr
      JOIN publications p ON p.article_id = tr.first_article_id
      CROSS JOIN LATERAL (VALUES
        (tr.apply_start_at), (tr.apply_end_at), (tr.result_on), (tr.payment_due_on)
      ) AS e(slot_at)
      WHERE ${listedCondition(now)}
        ${subjectFilter}
        ${notRetired()}
        AND e.slot_at IS NOT NULL
        AND e.slot_at >= ${opts.from} AND e.slot_at < ${toExclusive}
    )
    SELECT DISTINCT month FROM months WHERE month ~ '^\\d{4}-\\d{2}' ORDER BY month`;
  return rows.map((r) => r.month);
}
