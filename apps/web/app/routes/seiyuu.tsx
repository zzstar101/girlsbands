// /seiyuu：声优日常。只收成员个人表达，不混入工作公告或纯转帖，像刷 X 一样按时间
// 倒序往下翻。顶上按乐队筛；点头像或名字只看这一个人。翻到底自动接着读下一页（cursor），
// 不分页码。被预筛拦下的帖子不在这里，数据见 packages/backend/src/publication/seiyuu.ts。
import { useEffect, useRef, useState } from "react";
import type { SeiyuuPost, SeiyuuResponse } from "@girlsbands/contracts/site";
import { ENTITIES } from "@girlsbands/industry/taxonomy";
import { Link, useFetcher, useLoaderData, useLocation } from "react-router";
import type { Route } from "./+types/seiyuu";
import { edgeTtl, loadOr404 } from "../lib/api.server";
import { loadClientCache, useSeedRouteCache } from "../lib/client-cache";
import { listPath, pageMeta } from "../lib/seo";
import { PhoneBar } from "../components/shell/PhoneBar";
import type { Screen } from "../components/shell/screens";
import { BandFilter } from "../components/ui/BandFilter";
import { EmptyState } from "../components/ui/Page";
import { SourceAvatar } from "../components/ui/SourceAvatar";
import { CastRole, SeiyuuPostCard, personName } from "../features/seiyuu/SeiyuuPostCard";
import { roleForActor } from "../features/topic/member";
import { XLogo } from "../features/item/XPostCard";

export const handle: Screen = { home: "feed", name: "声优日常" };

export function headers() {
  return edgeTtl(60);
}

function readQuery(params: URLSearchParams) {
  return {
    band: params.get("band")?.trim() || null,
    account: params.get("account")?.trim() || null,
    cursor: params.get("cursor")?.trim() || null,
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  const q = readQuery(new URL(request.url).searchParams);
  const data = await loadOr404<SeiyuuResponse>(listPath("/api/site/seiyuu", q), { signal: request.signal });
  return { data };
}

export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return loadClientCache(request, serverLoader, 30_000);
}

export function meta({ loaderData }: Route.MetaArgs) {
  const f = loaderData?.data.filters;
  const info = loaderData?.data.accountInfo;
  const who = (info ? personName(info.name) : null) ?? (f?.band ? (ENTITIES[f.band]?.displayTag ?? ENTITIES[f.band]?.name) : null);
  return pageMeta({
    title: who ? `${who} · 声优日常` : "声优日常",
    description: "乐队成员与声优的日常、感想与随手拍，中文翻译，按时间倒序。工作公告请看消息，纯转帖不在这里显示。",
    path: "/seiyuu",
    // 筛选页与翻页只是同一条时间线的切片，不单独收录。
    noindex: !!(f?.band || f?.account),
  });
}

/**
 * 已经翻出来的帖子，按这一次浏览记录（location.key）记在内存里。点进详情再返回时，
 * 先把翻过的几页原样摆回来，页面有原来那么长，ScrollRestoration 才能回到刚才看的那条；
 * 否则只剩第一页，返回就落回顶上（用户反馈）。只在本次打开网站期间有效，刷新就从头来。
 */
const READ_SO_FAR = new Map<string, { filter: string; posts: SeiyuuPost[]; cursor: string | null }>();
const READ_SO_FAR_LIMIT = 20;

function remember(entry: string, value: { filter: string; posts: SeiyuuPost[]; cursor: string | null }) {
  READ_SO_FAR.delete(entry);
  READ_SO_FAR.set(entry, value);
  while (READ_SO_FAR.size > READ_SO_FAR_LIMIT) READ_SO_FAR.delete(READ_SO_FAR.keys().next().value!);
}

/** 翻到底时接着读下一页：哨兵进入视口就取 cursor 那一页，接在已有的帖子后面。 */
function useEndless(first: SeiyuuResponse, key: string) {
  const fetcher = useFetcher<typeof loader>();
  const entry = useLocation().key;
  const saved = READ_SO_FAR.get(entry);
  const restored = saved && saved.filter === key ? saved : null;
  const [posts, setPosts] = useState<SeiyuuPost[]>(restored?.posts ?? first.posts);
  const [cursor, setCursor] = useState<string | null>(restored ? restored.cursor : first.nextCursor);
  const asked = useRef<string | null>(null);
  // 换乐队、换人、前进后退都是另一条浏览记录，页面按 location.key 整个重新挂载（见下方
  // SeiyuuRoute），所以这里不用自己清空；同一条记录重新取了一遍第一页也不动已经翻出来的。

  useEffect(() => {
    remember(entry, { filter: key, posts, cursor });
  }, [entry, key, posts, cursor]);

  useEffect(() => {
    const next = fetcher.data?.data;
    if (!next || fetcher.state !== "idle" || asked.current === null) return;
    const seen = new Set(posts.map((p) => p.id));
    setPosts((prev) => [...prev, ...next.posts.filter((p) => !seen.has(p.id))]);
    setCursor(next.nextCursor);
    asked.current = null;
    // posts 只用来去重，不跟它重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.data, fetcher.state]);

  const more = () => {
    if (!cursor || fetcher.state !== "idle" || asked.current === cursor) return;
    asked.current = cursor;
    const f = first.filters;
    fetcher.load(listPath("/seiyuu", { band: f.band, account: f.account, cursor }));
  };

  return { posts, cursor, loading: fetcher.state !== "idle", more };
}

function Sentinel({ onVisible, loading }: { onVisible: () => void; loading: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const cb = useRef(onVisible);
  cb.current = onVisible;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && cb.current(), { rootMargin: "800px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className="flex justify-center py-5">
      <button type="button" onClick={onVisible} disabled={loading} className="text-[13px] font-semibold text-ink-4 transition-colors hover:text-accent disabled:opacity-60">
        {loading ? "正在加载…" : "加载更多"}
      </button>
    </div>
  );
}

/** 只看一个人时的页头：大头像、名字、@ 和去 X 主页的链接。 */
function AccountHeader({ account }: { account: NonNullable<SeiyuuResponse["accountInfo"]> }) {
  const band = ENTITIES[account.band];
  const name = personName(account.name);
  const role = roleForActor(account.band, name);
  return (
    <div className="card mb-4 flex items-center gap-3.5 p-4" style={{ ["--x-accent" as string]: band?.accent ?? "var(--accent)" }}>
      <span className="x-avatar shrink-0">
        <span className="flex rounded-full">
          <SourceAvatar name={name} avatarUrl={account.avatarUrl} size={56} />
        </span>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="truncate text-[18px] font-bold text-ink">{name}</span>
          {role && <CastRole role={role} />}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[13px] text-ink-4">
          {account.handle && <span>@{account.handle}</span>}
          {role?.group && <span>{role.group}</span>}
          {band && (
            <Link viewTransition to={`/topics/${account.band}`} className="font-semibold transition-colors hover:text-accent">
              {band.displayTag ?? band.name}
            </Link>
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5 text-[12.5px] font-semibold">
        {account.handle && (
          <a href={`https://x.com/${account.handle}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-ink-3 transition-colors hover:text-ink">
            X 主页 <XLogo size={11} />
          </a>
        )}
        <Link viewTransition to={listPath("/seiyuu", { band: account.band })} className="text-accent transition-colors hover:text-accent-ink">
          {band?.kind === "project" ? "看整个企划" : "看整支乐队"} →
        </Link>
      </div>
    </div>
  );
}

export default function SeiyuuRoute() {
  // 每条浏览记录一个新的页面实例：初始值在第一次渲染时就从 READ_SO_FAR 摆好，
  // 比 ScrollRestoration 恢复位置更早，返回时页面已经有原来那么长。
  return <SeiyuuPage key={useLocation().key} />;
}

function SeiyuuPage() {
  const loaded = useLoaderData<typeof loader>();
  useSeedRouteCache(loaded, 30_000);
  const { data } = loaded;
  const { band, account } = data.filters;
  const key = `${band ?? ""}|${account ?? ""}`;
  const { posts, cursor, loading, more } = useEndless(data, key);
  const active = account ? (data.accountInfo?.band ?? band ?? "all") : (band ?? "all");

  return (
    <div className="pb-8">
      <PhoneBar title="声优日常" />
      <header className="pb-4 pt-3 lg:pt-1">
        <h1 data-page-title="" className="text-[24px] font-bold leading-[1.3] tracking-[-0.01em] text-ink lg:text-[26px]">声优日常</h1>
        <p className="mt-1.5 max-w-[760px] text-pretty text-[13.5px] leading-relaxed text-ink-3">
          成员个人的日常、感想与随手拍，日文帖子默认显示中文翻译。工作公告请看消息，纯转帖不在这里显示。点头像只看这一个人。
        </p>
      </header>

      <div className="mb-3">
        <BandFilter bands={data.bands} active={active} hrefOf={(b) => (b ? listPath("/seiyuu", { band: b }) : "/seiyuu")} />
      </div>

      {data.accountInfo && <AccountHeader account={data.accountInfo} />}

      <div className="mx-auto max-w-[640px] lg:mx-0">
        {posts.length === 0 ? (
          <div className="lg:card">
            <EmptyState title={account ? "这个账号还没有收录的帖子" : "暂时还没有收录的帖子"}>
              成员个人号的新帖子经过筛选后会出现在这里。
            </EmptyState>
          </div>
        ) : (
          <div className="-mx-4 overflow-hidden border-y border-line bg-[var(--surface)] sm:mx-0 sm:card">
            {posts.map((p) => (
              <SeiyuuPostCard key={p.id} post={p} />
            ))}
          </div>
        )}
        {cursor ? (
          <Sentinel onVisible={more} loading={loading} />
        ) : (
          posts.length > 0 && <p className="py-5 text-center text-[12.5px] text-ink-4">已经到底了</p>
        )}
      </div>
    </div>
  );
}
