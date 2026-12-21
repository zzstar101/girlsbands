// FxTwitter v2 profile timeline fallback for when SocialData's /twitter/search returns 5xx.
// Public endpoint, no API key or X cookies: keep requests gentle (serial with a short gap) and
// never overwrite SocialData's lastTweetId watermark because reposted_by carries the original id/time.
import type { MediaItem, XPostData } from "../content/materials.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import type { Candidate } from "../sources/types.ts";
import { biggerAvatar, fxBase, type XProfileSeed } from "../sources/x-profiles.ts";
import { linksXArticle } from "../sources/x.ts";

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;
/** Gap between accounts in one fallback shard run so we stay polite on the public instance. */
export const FX_ACCOUNT_GAP_MS = 500;

interface FxFacet {
  type?: string;
  original?: string;
  replacement?: string;
}

interface FxV2User {
  id?: string;
  screen_name?: string;
  name?: string;
  avatar_url?: string | null;
}

interface FxV2MediaItem {
  type?: string;
  url?: string;
  thumbnail_url?: string | null;
  width?: number;
  height?: number;
}

export interface FxV2Status {
  type?: string;
  id?: string;
  url?: string;
  text?: string;
  raw_text?: { text?: string; facets?: FxFacet[] };
  lang?: string | null;
  created_at?: string;
  created_timestamp?: number;
  likes?: number;
  reposts?: number;
  views?: number | null;
  author?: FxV2User;
  reposted_by?: FxV2User | null;
  replying_to?: string | { screen_name?: string; status?: string } | null;
  replying_to_status?: string | null;
  quote?: FxV2Status | { type?: "tombstone" } | null;
  media?: {
    all?: FxV2MediaItem[];
    photos?: FxV2MediaItem[];
    videos?: FxV2MediaItem[];
  };
}

function expandText(s: FxV2Status): string {
  let text = typeof s.text === "string" ? s.text : (s.raw_text?.text ?? "");
  for (const f of s.raw_text?.facets ?? []) {
    if (f.type === "url" && f.original && f.replacement) {
      text = text.replaceAll(f.original, f.replacement);
    } else if (f.type === "media" && f.original) {
      text = text.replace(new RegExp(`\\s*${f.original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`), "");
    }
  }
  return text.trim();
}

function mediaOf(media: FxV2Status["media"], postUrl: string): MediaItem[] {
  const items: MediaItem[] = [];
  const all = media?.all;
  if (Array.isArray(all) && all.length > 0) {
    for (const m of all) {
      if (m.type === "photo" && m.url?.trim()) {
        items.push({
          kind: "image",
          url: m.url.trim(),
          ...(m.width && m.height ? { width: m.width, height: m.height } : {}),
        });
      } else if ((m.type === "video" || m.type === "gif") && m.thumbnail_url?.trim()) {
        items.push({ kind: "video", url: postUrl, poster: m.thumbnail_url.trim() });
      }
    }
    return items.slice(0, 4);
  }
  for (const photo of media?.photos ?? []) {
    const url = photo.url?.trim();
    if (url) {
      items.push({
        kind: "image",
        url,
        ...(photo.width && photo.height ? { width: photo.width, height: photo.height } : {}),
      });
    }
  }
  for (const video of media?.videos ?? []) {
    const poster = video.thumbnail_url?.trim();
    if (poster) items.push({ kind: "video", url: postUrl, poster });
  }
  return items.slice(0, 4);
}

function replyInfo(s: FxV2Status): { handle: string | null; statusId: string | null } {
  const rt = s.replying_to;
  if (typeof rt === "string") {
    return { handle: rt.replace(/^@/, "").trim() || null, statusId: s.replying_to_status ?? null };
  }
  if (rt && typeof rt === "object") {
    return {
      handle: rt.screen_name?.replace(/^@/, "").trim() || null,
      statusId: rt.status ?? s.replying_to_status ?? null,
    };
  }
  return { handle: null, statusId: s.replying_to_status ?? null };
}

function isStatus(value: unknown): value is FxV2Status {
  if (!value || typeof value !== "object") return false;
  const s = value as FxV2Status;
  if (s.type && s.type !== "status") return false;
  return typeof s.id === "string" && /^\d+$/.test(s.id) && !!s.author?.screen_name?.trim();
}

function quoteOf(quote: FxV2Status["quote"]): XPostData["quoted"] {
  if (!isStatus(quote)) return null;
  const handle = quote.author!.screen_name!.trim();
  const url = `https://x.com/${handle}/status/${quote.id}`;
  return {
    authorName: quote.author?.name?.trim() || handle,
    handle,
    text: expandText(quote),
    url,
    avatarUrl: biggerAvatar(quote.author?.avatar_url ?? undefined),
    media: mediaOf(quote.media, url),
  };
}

function publishedAtOf(s: FxV2Status): Date | null {
  if (typeof s.created_timestamp === "number" && Number.isFinite(s.created_timestamp) && s.created_timestamp > 0) {
    return new Date(s.created_timestamp * 1000);
  }
  if (typeof s.created_at === "string") {
    const ms = Date.parse(s.created_at);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  return null;
}

/** Filters replies like our SocialData query: keep originals, retweets, and optional self-threads. */
export function keepFxStatus(s: FxV2Status, accountHandle: string, allowSelfThread: boolean): boolean {
  if (!isStatus(s)) return false;
  if (s.reposted_by?.screen_name) return true;
  const reply = replyInfo(s);
  if (!reply.handle && !reply.statusId) return true;
  return allowSelfThread && !!reply.handle && reply.handle.toLowerCase() === accountHandle.toLowerCase();
}

/** Converts a FxTwitter v2 status into the same Candidate shape produced by SocialData x_search. */
export function fxV2StatusToCandidate(s: FxV2Status): Candidate | null {
  if (!isStatus(s)) return null;
  const publishedAt = publishedAtOf(s);
  if (!publishedAt) return null;
  const handle = s.author!.screen_name!.trim();
  const tweetId = s.id!;
  const postUrl = `https://x.com/${handle}/status/${tweetId}`;
  const text = expandText(s);
  const quoted = quoteOf(s.quote);
  const media = mediaOf(s.media, postUrl);
  const reply = replyInfo(s);
  const repostedHandle = s.reposted_by?.screen_name?.trim();
  const post: XPostData = {
    tweetId,
    authorName: s.author?.name?.trim() || handle,
    handle,
    avatarUrl: biggerAvatar(s.author?.avatar_url ?? undefined),
    text,
    lang: s.lang ?? null,
    replyTo: reply.statusId ?? reply.handle,
    media,
    quoted,
    ...(repostedHandle ? { retweetedBy: { handle: repostedHandle, authorName: s.reposted_by?.name?.trim() || null } } : {}),
  };
  const firstLine = post.text.split("\n").find((l) => l.trim()) ?? post.text;
  return {
    url: postUrl,
    identityKey: `x:${tweetId}`,
    title: firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine,
    author: handle,
    language: s.lang ?? null,
    publishedAt,
    bodyText: [post.text, quoted ? `\n\n【引用 @${quoted.handle}】${quoted.text}` : ""].join("").trim(),
    bodyStatus: linksXArticle(post.text) ? "pending" : "ok",
    xPost: post,
    media,
    raw: { favorite: s.likes ?? null, retweet: s.reposts ?? null, views: s.views ?? null, via: "fxtwitter" },
  };
}

/** Profile cache seeds from FxTwitter v2 statuses (author, reposter, quoted author). */
export function fxV2ProfilesOf(statuses: readonly FxV2Status[]): XProfileSeed[] {
  const out = new Map<string, XProfileSeed>();
  const add = (u: FxV2User | null | undefined) => {
    const handle = u?.screen_name?.trim();
    if (!handle) return;
    const key = handle.toLowerCase();
    if (!out.has(key)) out.set(key, { handle, authorName: u?.name?.trim() || null, avatarUrl: biggerAvatar(u?.avatar_url ?? undefined) });
  };
  for (const s of statuses) {
    add(s.author);
    add(s.reposted_by);
    if (isStatus(s.quote)) add(s.quote.author);
  }
  return [...out.values()];
}

/** Fetches the latest page of one account's timeline from FxTwitter v2 (no `since` so retweets stay visible). */
export async function fetchFxTimeline(handle: string, opts: { count?: number } = {}): Promise<FxV2Status[]> {
  const count = opts.count ?? 20;
  const res = await guardedFetch(`${fxBase()}/2/profile/${encodeURIComponent(handle)}/statuses?count=${count}`, {
    timeoutMs: TIMEOUT_MS,
    maxBytes: MAX_BYTES,
    headers: { accept: "application/json" },
  });
  if (res.status === 204) return [];
  if (res.status !== 200) throw new Error(`fxtwitter HTTP ${res.status} for @${handle}`);
  let json: { code?: number; results?: unknown[] };
  try {
    json = JSON.parse(res.text()) as { code?: number; results?: unknown[] };
  } catch {
    throw new Error(`fxtwitter invalid JSON for @${handle}`);
  }
  if (typeof json.code === "number" && json.code !== 200) {
    throw new Error(`fxtwitter code ${json.code} for @${handle}`);
  }
  return (Array.isArray(json.results) ? json.results : []).filter(isStatus);
}
