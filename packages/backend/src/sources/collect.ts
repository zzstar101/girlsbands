// Collection run for one source: fetch listing → filter → store material → enqueue processing.
// A failed fetch never advances the success cursor; the source's health reflects consecutive failures.
import { sql, type Db } from "../db.ts";
import { identityKeyFor, upsertMaterial } from "../content/materials.ts";
import { identityKeyForUrl } from "../lib/url.ts";
import { enqueue, QUEUES, shutdownSignal } from "../jobs/queue.ts";
import { queueProcessing } from "../jobs/content.ts";
import { BudgetExceededError, completeReceipt, ProviderRejectedError } from "../providers/receipts.ts";
import { fetchFxTimeline, FX_ACCOUNT_GAP_MS, fxV2ProfilesOf, fxV2StatusToCandidate, keepFxStatus } from "../providers/fxtwitter.ts";
import { fetchRss, type XFeedOwner } from "./rss.ts";
import { allowed, fetchDetail, fetchWebList, type DetailNeed } from "./web-list.ts";
import { unsupportedConfig } from "./config-keys.ts";
import { fetchJsonList } from "./json-list.ts";
import { detailUrl, fetchTicketDetail, withDetail, type DetailAdapter } from "./detail-adapters.ts";
import { enrichXProfiles, recordXProfiles, xProfileSeeds } from "./x-profiles.ts";
import { fetchXSearch, planXShards, readXSearch, shardHandle, shardQuery, selfThreadHandle, SHARDABLE_SQL, tweetToCandidate, xProfilesOf, type XBacklog } from "./x.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";

export interface CollectResult {
  sourceId: string;
  status: "ok" | "failed" | "skipped";
  found: number;
  created: number;
  revised: number;
  error?: string;
}

export function noiseFiltered(c: Candidate, source: SourceRow): boolean {
  const f = source.config.ingestNoiseFilter;
  const cats: string[] = c.categories ?? [];
  if (source.config.denyCategories?.some((d: string) => cats.includes(d))) return true;
  if (source.config.allowCategories?.length && !source.config.allowCategories.some((a: string) => cats.includes(a))) return true;
  if (!f) return false;
  // Case-insensitive: the exemption "agent" keeps "Agent" (words in the lists are lower case).
  const has = (text: string, words: string[] | undefined) => (words ?? []).some((k) => text.includes(k.toLowerCase()));
  const title = c.title.toLowerCase();
  const hay = `${title}\n${(c.excerpt ?? "").toLowerCase()}`;
  if (has(hay, f.keepIfMatches)) return false;
  return has(title, f.dropMarkersTitleOnly) || has(hay, f.dropMarkers);
}

/**
 * Applies the mirror-domain rewrite. Mirrors disagree about the scheme: nitter.meowing.monster hands
 * out `http://` links while the source is configured with `https://` (kareem.one is the other way
 * round), and a strict prefix match then silently no-ops — the mirror URL ends up in the reader-facing
 * original link and in the article's identity key. So compare without the leading scheme.
 */
export function rewriteUrl(c: Candidate, source: SourceRow): Candidate {
  const rw = source.config.itemUrlPrefixRewrite;
  if (!rw?.from || !rw?.to) return c;
  if (c.url.startsWith(rw.from)) return { ...c, url: rw.to + c.url.slice(rw.from.length) };
  const bare = (u: string) => u.replace(/^https?:\/\//i, "");
  const prefix = bare(rw.from);
  const rest = bare(c.url);
  if (prefix && rest.startsWith(prefix)) return { ...c, url: rw.to + rest.slice(prefix.length) };
  return c;
}

async function loadSource(id: string): Promise<SourceRow | null> {
  const [s] = await sql<SourceRow[]>`
    SELECT id, name, kind, config, tier, participation_mode, first_party, interval_minutes, enabled, cursor, fail_count
    FROM sources WHERE id = ${id}`;
  return s ?? null;
}

async function storedTitles(identities: string[]): Promise<Map<string, string>> {
  if (identities.length === 0) return new Map();
  // One array parameter: a long listing would exceed the query's parameter limit.
  const rows = await sql<{ identity_key: string; title: string }[]>`SELECT identity_key, title FROM articles WHERE identity_key = ANY(${identities}::text[])`;
  return new Map(rows.map((r) => [r.identity_key, r.title]));
}

const DAY_MS = 86_400_000;
/** A listing title that is no headline: a label that swallowed its summary, or a call to action. */
const needsTitle = (title: string) => title.length > 100 || /^(read more|learn more|continue reading|more|阅读全文|阅读更多|查看详情|了解更多)$/i.test(title.trim());

async function store(sourceId: string, candidates: Candidate[], backfill: string | null): Promise<{ created: number; revised: number }> {
  let created = 0;
  let revised = 0;
  for (const c of candidates) {
    const material = { ...c, sourceId, via: "fetch" as const, backfill };
    const res = await upsertMaterial(material);
    if (res.created) created += 1;
    if (res.revised) revised += 1;
    // Extraction first when the source wants full text and none came with the listing, else analysis.
    if (res.created || res.revised || res.processingNeeded) await queueProcessing(res.articleId);
  }
  return { created, revised };
}

/**
 * The end of a fetch run, on the run and on its source. Success marks the source healthy and due again
 * one interval later. A failure counts toward "failing" (5 in a row) and waits longer after each one,
 * up to six hours; a full budget is not the source's failure: it waits 15 minutes and counts nothing.
 */
async function recordFetch(db: Db, sourceId: string, runId: number, run: { found: number; created: number; detail: object | null } & ({ cursor: Record<string, unknown> } | { error: string; budget: boolean; runStatus?: "ok" | "failed"; nextFetchMinutes?: number })): Promise<void> {
  const detail = run.detail ? db.json(run.detail as never) : null;
  if ("cursor" in run) {
    await db`
      UPDATE sources SET last_fetch_at = now(), last_ok_at = now(), fail_count = 0, last_error = NULL,
        health = 'ok', cursor = ${db.json(run.cursor as never)}, updated_at = now(),
        next_fetch_at = now() + make_interval(mins => interval_minutes)
      WHERE id = ${sourceId}`;
    await db`UPDATE fetch_runs SET status = 'ok', finished_at = now(), found_count = ${run.found}, new_count = ${run.created}, detail = ${detail} WHERE id = ${runId}`;
    return;
  }
  const nextMinutes = run.nextFetchMinutes ?? null;
  await db`
    UPDATE sources SET last_fetch_at = now(),
      fail_count = CASE WHEN ${run.budget} THEN fail_count ELSE fail_count + 1 END,
      last_error = ${run.error},
      health = CASE WHEN ${run.budget} THEN health WHEN fail_count + 1 >= 5 THEN 'failing' ELSE 'degraded' END,
      next_fetch_at = now() + make_interval(mins => CASE
        WHEN ${nextMinutes !== null} THEN ${nextMinutes ?? 60}
        WHEN ${run.budget} THEN 15
        ELSE LEAST(interval_minutes * (fail_count + 2), 360)
      END),
      updated_at = now()
    WHERE id = ${sourceId}`;
  await db`UPDATE fetch_runs SET status = ${run.runStatus ?? "failed"}, finished_at = now(), found_count = ${run.found}, new_count = ${run.created},
              error = ${run.error}, detail = ${detail} WHERE id = ${runId}`;
}

/** Fallback valve: off unless explicitly set to "true". Only triggers on SocialData 5xx outages. */
const fxFallbackEnabled = () => process.env.FXTWITTER_FALLBACK_ENABLED === "true";
const FX_FALLBACK_MINUTES = 60;
const isSearchOutage = (error: unknown) =>
  fxFallbackEnabled() && error instanceof ProviderRejectedError && error.status !== null && error.status >= 500;

/** Reads one plain account via FxTwitter v2; never changes SocialData's lastTweetId cursor. */
async function fetchAccountViaFxTwitter(source: SourceRow, handle: string): Promise<{ candidates: Candidate[]; found: number; created: number; revised: number }> {
  const statuses = await fetchFxTimeline(handle);
  try { await recordXProfiles(fxV2ProfilesOf(statuses)); } catch { /* display data only */ }
  const allowSelfThread = !!selfThreadHandle(source);
  const candidates = statuses
    .filter((s) => keepFxStatus(s, handle, allowSelfThread))
    .map(fxV2StatusToCandidate)
    .filter((c): c is Candidate => c !== null)
    .filter((c) => allowed(c.url, source))
    .map((c) => rewriteUrl(c, source))
    .filter((c) => !noiseFiltered(c, source));
  const { created, revised } = await store(source.id, candidates, null);
  return { candidates, found: candidates.length, created, revised };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A listing that came back with nothing: a quiet keyword, not a broken source. */
const isEmptyListing = (error: unknown) => error instanceof FetchError && /^no items (matched|mapped)\b/.test(error.message);

/**
 * The candidates of a listing source. `config.urls` fans one source out over several searches — a CPP
 * tag, a Bilibili keyword, a Showstart search — because those APIs take exactly one query per request
 * and offer no paging. A URL that returns nothing is skipped (a quiet keyword is normal), the URLs are
 * read in turn so a fan-out does not arrive as a burst, and a run where *no* URL returned anything
 * still fails: a listing that changed shape must not pass for a listing with nothing to say.
 */
async function fetchListing(source: SourceRow): Promise<{ candidates: Candidate[]; detail: Record<string, unknown> | null }> {
  const readListing = source.kind === "web_list" ? fetchWebList : fetchJsonList;
  const urls: string[] = Array.isArray(source.config.urls) ? source.config.urls.map((u: unknown) => String(u)) : [];
  if (urls.length === 0) return { candidates: await readListing(source), detail: null };
  const found: Array<{ url: string; count: number }> = [];
  const candidates: Candidate[] = [];
  for (const url of urls) {
    // The clone carries this URL as `url`: detail rules, the Jina check and fragment identity read it.
    const one = { ...source, config: { ...source.config, url } };
    try {
      const got = await readListing(one);
      found.push({ url, count: got.length });
      candidates.push(...got);
    } catch (error) {
      if (!isEmptyListing(error)) throw error;
      found.push({ url, count: 0 });
    }
  }
  if (!found.some((f) => f.count > 0)) throw new FetchError(`no items matched (${urls.length} urls)`);
  return { candidates, detail: { urls: found } };
}

export async function collectSource(sourceId: string, opts: { force?: boolean } = {}): Promise<CollectResult> {
  const source = await loadSource(sourceId);
  if (!source) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "missing" };
  if (!source.enabled && !opts.force) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "paused" };
  if (source.kind === "mp_account" || source.kind === "external") {
    // WeChat accounts are reconciled by the mp job; external sources only receive reports.
    return { sourceId, status: "skipped", found: 0, created: 0, revised: 0 };
  }

  const [run] = await sql<{ id: number }[]>`INSERT INTO fetch_runs (source_id) VALUES (${sourceId}) RETURNING id`;
  const firstImport = !source.cursor?.initializedAt;
  let created = 0;
  let revised = 0;
  let found = 0;
  try {
    // A config entry this kind does not implement fails the run, visibly, instead of being ignored.
    const unsupported = unsupportedConfig(source.kind, source.config);
    if (unsupported.length) throw new FetchError(`unsupported config: ${unsupported.join(", ")}`);
    let candidates: Candidate[];
    let paidReceiptIds: number[] = [];
    let xOwner: XFeedOwner | null = null;
    let nextCursor: Record<string, unknown> = { ...(source.cursor ?? {}) };
    let detail: Record<string, unknown> | null = null;
    if (source.kind === "rss") {
      const rss = await fetchRss(source, opts);
      candidates = rss.candidates;
      // The first import has a smaller backfill cap than later runs: allow the next run to read
      // the ordinary window before accepting 304s. Persist validators only after store succeeds.
      if (!firstImport) nextCursor.rss = rss.validator;
      else delete nextCursor.rss;
      if (rss.notModified) detail = { notModified: true, httpStatus: 304 };
      xOwner = rss.owner ?? null;
    }
    else if (source.kind === "web_list" || source.kind === "json_list") {
      const listing = await fetchListing(source);
      candidates = listing.candidates;
      detail = listing.detail;
    }
    else {
      let x: Awaited<ReturnType<typeof fetchXSearch>>;
      try {
        x = await fetchXSearch(source);
      } catch (error) {
        if (shutdownSignal.signal.aborted || !isSearchOutage(error)) throw error;
        const handle = shardHandle(source);
        if (!handle) throw error;
        const message = String(error instanceof Error ? error.message : error).slice(0, 700);
        try {
          const fx = await fetchAccountViaFxTwitter(source, handle);
          await recordFetch(sql, sourceId, run!.id, {
            found: fx.found,
            created: fx.created,
            detail: { fallback: "fxtwitter", socialdataError: message },
            error: `${message}（fxtwitter 兜底已抓取 ${fx.found} 条）`.slice(0, 1000),
            budget: false,
            runStatus: "ok",
            nextFetchMinutes: FX_FALLBACK_MINUTES,
          });
          return { sourceId, status: "ok", found: fx.found, created: fx.created, revised: fx.revised };
        } catch (fxError) {
          const fxMsg = String(fxError instanceof Error ? fxError.message : fxError).slice(0, 250);
          throw new Error(`${message}; fxtwitter fallback failed: ${fxMsg}`);
        }
      }
      candidates = x.candidates;
      // Names and avatars for the timeline cards; display data only, never blocks the fetch.
      try { await recordXProfiles(x.profiles); } catch { /* best effort */ }
      paidReceiptIds = x.receiptIds;
      if (x.lastId) nextCursor.lastTweetId = x.lastId;
      // A search longer than one run keeps its position for the next runs (shown in the admin).
      if (x.backlog.length) nextCursor.xBacklog = x.backlog;
      else delete nextCursor.xBacklog;
      detail = { pages: x.pages, truncated: x.truncated, backlog: x.backlog.length, backlogPages: x.backlogPages, dropped: x.dropped };
    }
    found = candidates.length;
    candidates = candidates.filter((c) => allowed(c.url, source)).map((c) => rewriteUrl(c, source)).filter((c) => !noiseFiltered(c, source));
    if (source.config.sortByPublishedAt) candidates.sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));
    // Deduplicate before enrichment and limits: URL aliases must neither buy duplicate detail reads
    // nor crowd other articles out of the window. Use exactly the identity the material will store; a
    // source whose entries are sections of one page (#september-24-2026 …) keeps their fragments in it.
    const unique = new Map<string, Candidate>();
    for (const c of candidates) {
      const identityKey = c.identityKey
        ?? (source.config.preserveUrlFragment === true ? identityKeyForUrl(c.url, { keepFragment: true }) : null)
        ?? identityKeyFor({ ...c, sourceId, via: "fetch" });
      if (!unique.has(identityKey)) unique.set(identityKey, { ...c, identityKey });
    }
    candidates = [...unique.values()];
    // First import of a new source: bounded, and archived by source time (never "today", never pushed).
    const backfillLimit = Number(source.config._girlsbands?.initialBackfillLimit ?? 30);
    const backfillMonths = Number(source.config._girlsbands?.initialBackfillMonths ?? 12);
    if (firstImport) {
      const cutoff = Date.now() - backfillMonths * 30 * 86400000;
      candidates = candidates.filter((c) => !c.publishedAt || !Number.isFinite(c.publishedAt.getTime()) || c.publishedAt.getTime() >= cutoff).slice(0, backfillLimit);
    }
    // Every other run keeps all it was given: the cursor (an RSS validator) moves past the whole listing,
    // so an entry cut here would never be offered again.

    // Ticket detail APIs are separate from article pages: keep a strict per-run cap and retain listing data on any failure.
    const ticketAdapter = source.kind === "json_list" ? source.config.detailAdapter as DetailAdapter | undefined : undefined;
    if (ticketAdapter) {
      let used = 0;
      for (const [key, candidate] of unique) {
        if (used >= 20) break;
        const raw = candidate.raw as { externalId?: unknown; detailId?: unknown } | null;
        const externalId = raw?.detailId ?? raw?.externalId;
        if (externalId === null || externalId === undefined || !String(externalId).trim()) continue;
        used += 1;
        try {
          const url = detailUrl(typeof source.config.detailUrlTemplate === "string" ? source.config.detailUrlTemplate : undefined, ticketAdapter, String(externalId));
          const parsed = await fetchTicketDetail(ticketAdapter, String(externalId), { url });
          if (parsed) unique.set(key, withDetail(candidate, parsed));
        } catch { /* detail enrichment is best effort; never lose a listing candidate */ }
      }
      candidates = [...unique.values()];
    }
    // Detail pages only for material we have not seen (bounded per run), and only for what the listing lacks.
    const d = source.config.detail;
    const known = d ? await storedTitles(candidates.map((c) => c.identityKey!)) : new Map<string, string>();
    const detailBudget = Number(d?.maxFetches ?? 0);
    let detailUsed = 0;
    for (const c of candidates) {
      // Listing dates the source marks unreliable are dropped; the detail page's rule decides.
      if (d?.publishedAtAuthoritative === true) c.publishedAt = null;
      const stored = known.get(c.identityKey!);
      if (stored !== undefined) {
        // The title came from the detail page: the listing's own rendering must not revise it back.
        if (d?.titleSelector || d?.titleRegex) c.title = stored;
        continue;
      }
      if (!d || detailUsed >= detailBudget) continue;
      const need: DetailNeed = {
        date: !c.publishedAt || d.upgradeDatePrecision === true,
        title: !!(d.titleSelector || d.titleRegex) && (d.titleAuthoritative === true || needsTitle(c.title)),
        summary: !!d.summarySelector && !c.excerpt,
        body: source.participation_mode === "editorial" && !c.bodyText && (!c.bodyStatus || c.bodyStatus === "pending"),
      };
      if (!need.date && !need.title && !need.summary) continue;
      detailUsed += 1;
      try {
        const got = await fetchDetail(c.url, source, need);
        if (got.title) c.title = got.title;
        if (got.summary) c.excerpt = got.summary;
        // The same Readability path as extraction, using bytes already fetched for the detail rules.
        // A confirmed body enters through normal material revisions and skips the redundant fetch job.
        if (got.body) {
          c.bodyHtml = got.body.html;
          c.bodyText = got.body.text;
          c.bodyStatus = "ok";
          if (!c.media?.length) c.media = got.body.images;
        }
        // A date-only listing value gives way to the detail page's time on the same day — and the detail
        // page decides whether what it gave is a time or only another date.
        if (got.publishedAt && (!c.publishedAt || Math.abs(got.publishedAt.getTime() - c.publishedAt.getTime()) < DAY_MS)) {
          c.publishedAt = got.publishedAt;
          c.publishedAtDayOnly = got.publishedAtDayOnly;
        }
      } catch {
        // detail is best effort
      }
    }

    ({ created, revised } = await store(sourceId, candidates, firstImport ? "first-import" : null));

    // A mirror names a retweet's author only by handle; the read path may not call out, so the name
    // and the avatar are cached during collection. The owner comes free with the feed, the other
    // handles one fxtwitter lookup each (bounded); a lookup that fails is simply tried next run.
    if (xOwner) {
      try {
        await enrichXProfiles(xProfileSeeds(xOwner, candidates));
      } catch {
        // Enrichment is display data: never fail a fetch over it.
      }
    }

    if (firstImport) nextCursor.initializedAt = new Date().toISOString();
    nextCursor.lastOkAt = new Date().toISOString();
    await sql.begin(async (tx) => {
      await recordFetch(tx, sourceId, run!.id, { found, created, detail, cursor: nextCursor });
      for (const receiptId of paidReceiptIds) await completeReceipt(tx, receiptId);
    });
    return { sourceId, status: "ok", found, created, revised };
  } catch (error) {
    if (shutdownSignal.signal.aborted) throw error;
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
    await recordFetch(sql, sourceId, run!.id, { found, created, detail: null, error: message, budget: error instanceof BudgetExceededError });
    return { sourceId, status: "failed", found, created, revised, error: message };
  }
}

/** X ids begin with their millisecond timestamp (since 2010-11-04): the smallest id of a post made at `ms`. */
const xIdAt = (ms: number) => (BigInt(Math.max(0, ms - 1288834974657)) << 22n);

/**
 * Where an account's posts are known to be read up to. A quiet account's newest post can be months
 * old, but its last successful check read everything up to then; bounding a shard's search by the
 * post alone would re-read months of the other accounts' posts. Ten minutes before the check allows
 * for posts that reach the search late.
 */
function coveredTo(m: SourceRow): bigint {
  const own = BigInt(m.cursor!.lastTweetId);
  const checked = Date.parse(String(m.cursor?.lastOkAt ?? ""));
  if (!Number.isFinite(checked)) return own;
  const byTime = xIdAt(checked - 10 * 60_000);
  return byTime > own ? byTime : own;
}

/**
 * One search for a shard of X accounts (planXShards). Each post goes to the source whose handle wrote
 * it, and every account keeps its own fetch run, health and cursor. The oldest watermark bounds the
 * search, so no account misses a post (the others only see posts they already have again); afterwards
 * every account is covered up to the newest post the search saw, and the stretches still unread are
 * kept in each account's cursor, so they survive a change of shards.
 */
export async function collectXShard(key: string, sourceIds: string[]): Promise<{ key: string; status: "ok" | "failed" | "skipped"; accounts: number; found: number; created: number; error?: string }> {
  const members = (
    await sql<SourceRow[]>`
      SELECT id, name, kind, config, tier, participation_mode, first_party, interval_minutes, enabled, cursor, fail_count
      FROM sources WHERE id IN ${sql(sourceIds)} ORDER BY id`
  ).filter((m) => m.enabled && shardHandle(m));
  if (members.length === 0) return { key, status: "skipped", accounts: 0, found: 0, created: 0 };
  const runs = new Map((await sql<{ id: number; source_id: string }[]>`
    INSERT INTO fetch_runs ${sql(members.map(m => ({ source_id: m.id })), "source_id")} RETURNING id, source_id`
  ).map(r => [r.source_id, r.id]));
  let found = 0;
  let created = 0;
  try {
    const since = members.map(coveredTo).reduce((a, b) => (b < a ? b : a));
    const backlog: XBacklog[] = [];
    const stretches = new Set<string>();
    for (const m of members) {
      for (const b of (Array.isArray(m.cursor?.xBacklog) ? m.cursor.xBacklog : []) as XBacklog[]) {
        if (!stretches.has(`${b.query} ${b.next}`)) backlog.push(b);
        stretches.add(`${b.query} ${b.next}`);
      }
    }
    const read = await readXSearch(shardQuery(members.map((m) => shardHandle(m)!), members.map(selfThreadHandle).filter((h): h is string => h !== null)), { lastId: String(since), backlog, subject: `x-shard:${key}` });
    try { await recordXProfiles(xProfilesOf(read.tweets)); } catch { /* display data only */ }
    const detail = { shard: key, accounts: members.length, pages: read.pages, truncated: read.truncated, backlog: read.backlog.length, backlogPages: read.backlogPages, dropped: read.dropped };
    const counts = new Map<string, { found: number; created: number }>();
    for (const m of members) {
      const handle = shardHandle(m)!.toLowerCase();
      const mine = read.tweets.filter((t) => t.user.screen_name.toLowerCase() === handle);
      const stored = await store(m.id, mine.map(tweetToCandidate).map((c) => rewriteUrl(c, m)).filter((c) => !noiseFiltered(c, m)), null);
      found += mine.length;
      created += stored.created;
      counts.set(m.id, { found: mine.length, created: stored.created });
    }
    // Only a fully stored search advances coverage. A failed write can replay every paid page;
    // material already committed is idempotent, and no member is left half-finished.
    await sql.begin(async tx => {
      for (const m of members) {
        const own = String(m.cursor!.lastTweetId);
        const cursor: Record<string, unknown> = { ...m.cursor, lastTweetId: read.lastId && BigInt(read.lastId) > BigInt(own) ? read.lastId : own, lastOkAt: new Date().toISOString() };
        if (read.backlog.length) cursor.xBacklog = read.backlog;
        else delete cursor.xBacklog;
        await recordFetch(tx, m.id, runs.get(m.id)!, { ...counts.get(m.id)!, detail, cursor });
      }
      for (const receiptId of read.receiptIds) await completeReceipt(tx, receiptId);
    });
    return { key, status: "ok", accounts: members.length, found, created };
  } catch (error) {
    if (shutdownSignal.signal.aborted) throw error;
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
    if (isSearchOutage(error)) {
      const fxResults = new Map<string, { ok: boolean; found: number; created: number; error?: string }>();
      let fxOk = 0;
      let fxFailed = 0;
      for (const [i, m] of members.entries()) {
        shutdownSignal.signal.throwIfAborted();
        if (i > 0) await sleep(FX_ACCOUNT_GAP_MS);
        const handle = shardHandle(m)!;
        try {
          const fx = await fetchAccountViaFxTwitter(m, handle);
          fxResults.set(m.id, { ok: true, found: fx.found, created: fx.created });
          found += fx.found;
          created += fx.created;
          fxOk += 1;
        } catch (fxError) {
          if (shutdownSignal.signal.aborted) throw fxError;
          const fxMsg = String(fxError instanceof Error ? fxError.message : fxError).slice(0, 250);
          fxResults.set(m.id, { ok: false, found: 0, created: 0, error: fxMsg });
          fxFailed += 1;
        }
      }
      if (fxOk > 0) {
        const baseDetail = { shard: key, accounts: members.length, fallback: "fxtwitter", fxOk, fxFailed, socialdataError: message.slice(0, 500) };
        for (const m of members) {
          const r = fxResults.get(m.id)!;
          await recordFetch(sql, m.id, runs.get(m.id)!, r.ok
            ? {
                found: r.found,
                created: r.created,
                detail: baseDetail,
                error: `${message.slice(0, 700)}（fxtwitter 兜底已抓取 ${r.found} 条）`.slice(0, 1000),
                budget: false,
                runStatus: "ok",
                nextFetchMinutes: FX_FALLBACK_MINUTES,
              }
            : {
                found: 0,
                created: 0,
                detail: baseDetail,
                error: `${message.slice(0, 700)}; fxtwitter fallback failed: ${r.error}`.slice(0, 1000),
                budget: false,
                nextFetchMinutes: FX_FALLBACK_MINUTES,
              });
        }
        return { key, status: "ok", accounts: members.length, found, created };
      }
      const combined = `${message.slice(0, 700)}; fxtwitter fallback failed (${fxFailed}/${members.length})`.slice(0, 1000);
      for (const m of members) {
        await recordFetch(sql, m.id, runs.get(m.id)!, { found: 0, created: 0, detail: { shard: key, accounts: members.length, fallback: "fxtwitter", fxOk, fxFailed }, error: combined, budget: false });
      }
      return { key, status: "failed", accounts: members.length, found, created, error: combined };
    }
    const budget = error instanceof BudgetExceededError;
    for (const m of members) {
      await recordFetch(sql, m.id, runs.get(m.id)!, { found: 0, created: 0, detail: { shard: key, accounts: members.length }, error: message, budget });
    }
    return { key, status: "failed", accounts: members.length, found, created, error: message };
  }
}

/** X accounts read by shard: a plain query and a watermark (the first fetch of an account is its own). */
const sharded = () => sql`kind = 'x_search' AND config->>'query' ~* ${SHARDABLE_SQL} AND coalesce(config->>'searchType', 'Latest') = 'Latest' AND cursor->>'lastTweetId' IS NOT NULL`;

/** Every minute: a shard is read when any of its accounts is due, all of them at once. */
async function scheduleXShards(): Promise<number> {
  const rows = await sql<Array<Pick<SourceRow, "id" | "kind" | "config" | "cursor" | "participation_mode"> & { due: boolean }>>`
    SELECT id, kind, config, cursor, participation_mode, (next_fetch_at IS NULL OR next_fetch_at <= now()) AS due
    FROM sources WHERE enabled AND ${sharded()}`;
  const due = new Set(rows.filter((r) => r.due).map((r) => r.id));
  let enqueued = 0;
  for (const shard of planXShards(rows)) {
    if (!shard.sourceIds.some((id) => due.has(id))) continue;
    if (await enqueue(QUEUES.fetchXShard, { key: shard.key, sourceIds: shard.sourceIds }, { singletonKey: shard.key })) enqueued += 1;
    await sql`UPDATE sources SET next_fetch_at = now() + interval '10 minutes' WHERE id IN ${sql(shard.sourceIds)}`;
  }
  return enqueued;
}

/** Every minute: enqueue due sources (enabled, not WeChat/external), oldest due first; X accounts by shard. */
export async function scheduleDueSources(): Promise<{ enqueued: number; shards: number }> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM sources
    WHERE enabled AND kind IN ('rss', 'web_list', 'json_list', 'x_search') AND (next_fetch_at IS NULL OR next_fetch_at <= now()) AND NOT (${sharded()})
    ORDER BY next_fetch_at NULLS FIRST LIMIT 40`;
  let enqueued = 0;
  for (const r of rows) {
    if (await enqueue(QUEUES.fetchSource, { sourceId: r.id }, { singletonKey: r.id })) enqueued += 1;
    await sql`UPDATE sources SET next_fetch_at = now() + interval '10 minutes' WHERE id = ${r.id}`;
  }
  return { enqueued, shards: await scheduleXShards() };
}

/** Minutes between reads of a shard: editorial accounts every half hour, hot-signal accounts hourly. */
const X_SHARD_MINUTES: Record<string, number> = { editorial: 30, hot_signal: 60 };
const shardMinutes = (mode: string) => X_SHARD_MINUTES[mode] ?? 60;

/**
 * Daily: adapt each source's interval to its recent output (active 15 min … quiet 120 min).
 * hot_signal sources are allowed to be slower.
 */
export async function adaptIntervals(): Promise<{ updated: number }> {
  const rows = await sql<Array<Pick<SourceRow, "id" | "participation_mode" | "kind" | "config" | "cursor"> & { paid_listing: boolean; per_day: number }>>`
    SELECT s.id, s.participation_mode, s.kind, s.config, s.cursor, coalesce(s.config->>'url', '') LIKE 'https://r.jina.ai/%' AS paid_listing,
      (SELECT count(*) FROM articles a WHERE a.source_id = s.id AND a.discovered_at > now() - interval '7 days' AND NOT a.backfill) / 7.0 AS per_day
    FROM sources s WHERE s.enabled AND s.kind IN ('rss', 'web_list', 'json_list', 'x_search')`;
  let updated = 0;
  for (const r of rows) {
    const perDay = Number(r.per_day);
    // Editorial sites and feeds are looked at hourly at least (they cost nothing);
    // editorial X and listings read through Jina stop at two hours (paid per call, within their budgets);
    // hot signals may wait longer.
    const max = r.participation_mode === "hot_signal" ? 180 : r.kind === "x_search" || r.paid_listing ? 120 : 60;
    // Listings read through Jina are not looked at more than hourly: busy ones would outrun its daily budget.
    const min = r.paid_listing ? 60 : 15;
    // X accounts read by shard follow the shard's pace, whatever their own volume.
    const target = shardHandle(r) ? shardMinutes(r.participation_mode) : perDay <= 0.15 ? max : Math.round(Math.min(max, Math.max(min, (24 * 60) / (perDay * 3))));
    const res = await sql`UPDATE sources SET interval_minutes = ${target} WHERE id = ${r.id} AND interval_minutes <> ${target}`;
    updated += res.count;
  }
  return { updated };
}
