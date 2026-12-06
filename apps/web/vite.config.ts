import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import { isApiOwned, resolveRedirect } from "@girlsbands/contracts/http-policy";
import { API_BASE_URL } from "./app/lib/api.server.ts";

const API = new URL(API_BASE_URL);
const BAND_LOGO_DIR = path.resolve(import.meta.dirname, "../../assets/band-logos");
const BAND_LOGO_CACHE_DIR = path.resolve(import.meta.dirname, "../../node_modules/.vite/band-logos");
const BAND_LOGO_CACHE_VERSION = 1;

/**
 * Optimizes `assets/band-logos/*.png` at build/dev time into Retina-sized WebP assets without touching
 * the canonical source PNGs on disk (which `tests/email-hero.test.ts` verifies against manifest.json).
 * Produces both a large rendition (`520×156`, for posters/headers/tooltips) and a compact rendition
 * (`180×64`, `?sm=1`, for the 20–26px equalizer and filter bars), falling back to the original PNG
 * whenever WebP is not strictly smaller.
 */
function optimizeBandLogos(): Plugin {
  type Entry = { srcSize: number; srcMtimeMs: number; lg: string | null; sm: string | null };
  let prepared: Promise<Map<string, Entry>> | null = null;

  async function prepare(): Promise<Map<string, Entry>> {
    const entries = new Map<string, Entry>();
    if (typeof Bun === "undefined" || typeof Bun.Image !== "function") return entries;
    await mkdir(BAND_LOGO_CACHE_DIR, { recursive: true });
    const metaPath = path.join(BAND_LOGO_CACHE_DIR, "meta.json");
    let prev: { version?: number; files?: Record<string, Entry> } = {};
    try {
      prev = JSON.parse(await readFile(metaPath, "utf8")) as typeof prev;
    } catch {
      // cold cache
    }
    const prevFiles = prev.version === BAND_LOGO_CACHE_VERSION ? (prev.files ?? {}) : {};
    const names = (await readdir(BAND_LOGO_DIR)).filter((f) => f.endsWith(".png"));
    let dirty = prev.version !== BAND_LOGO_CACHE_VERSION;

    await Promise.all(
      names.map(async (file) => {
        const base = file.slice(0, -4);
        const srcPath = path.join(BAND_LOGO_DIR, file);
        const info = await stat(srcPath);
        const cached = prevFiles[base];
        if (cached && cached.srcSize === info.size && cached.srcMtimeMs === info.mtimeMs) {
          const okLg = !cached.lg || (await stat(cached.lg).then(() => true, () => false));
          const okSm = !cached.sm || (await stat(cached.sm).then(() => true, () => false));
          if (okLg && okSm) {
            entries.set(base, cached);
            return;
          }
        }
        dirty = true;
        const buf = await readFile(srcPath);
        const [lgBuf, smBuf] = await Promise.all([
          new Bun.Image(buf).resize(520, 156, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).buffer(),
          new Bun.Image(buf).resize(180, 64, { fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).buffer(),
        ]);
        let lg: string | null = null;
        if (lgBuf.length < buf.length) {
          lg = path.join(BAND_LOGO_CACHE_DIR, `${base}.webp`);
          await writeFile(lg, lgBuf);
        }
        let sm: string | null = null;
        if (smBuf.length < buf.length) {
          sm = path.join(BAND_LOGO_CACHE_DIR, `${base}.sm.webp`);
          await writeFile(sm, smBuf);
        }
        entries.set(base, { srcSize: info.size, srcMtimeMs: info.mtimeMs, lg, sm });
      }),
    );

    if (dirty) {
      await writeFile(metaPath, JSON.stringify({ version: BAND_LOGO_CACHE_VERSION, files: Object.fromEntries(entries) }));
    }
    return entries;
  }

  const ensure = () => (prepared ??= prepare());

  return {
    name: "girlsbands-optimize-band-logos",
    enforce: "pre",
    async buildStart() {
      await ensure();
    },
    async resolveId(source, importer) {
      const qi = source.indexOf("?");
      const clean = qi >= 0 ? source.slice(0, qi) : source;
      if (!clean.endsWith(".png") || !clean.includes("band-logos/")) return null;
      const resolved = importer ? path.resolve(path.dirname(importer.split("?")[0]!), clean) : path.resolve(clean);
      if (path.dirname(resolved) !== BAND_LOGO_DIR) return null;
      const map = await ensure();
      const entry = map.get(path.basename(resolved, ".png"));
      if (!entry) return null;
      const query = qi >= 0 ? source.slice(qi) : "";
      const isSmall = /[?&]sm=1(?:&|$)/.test(query);
      const target = isSmall ? (entry.sm ?? entry.lg ?? resolved) : (entry.lg ?? resolved);
      // Keep `?url` if present, stripping our internal `sm=1` marker so Vite's asset plugin handles it cleanly.
      const hasUrl = /[?&]url(?:=|&|$)/.test(query);
      if (target === resolved && !isSmall) return null;
      return hasUrl ? `${target}?url` : target;
    },
  };
}

/**
 * Where the hashed client assets live, absolute when a CDN host serves them (ASSET_BASE_URL, e.g.
 * https://static.example.com/) and "/" otherwise. Vite's `base` prefixes asset URLs only — page routes
 * and public files stay on SITE_URL, and the router basename stays "/" (react-router.config.ts).
 */
const ASSET_BASE = process.env.ASSET_BASE_URL;
const BASE = ASSET_BASE ? `${ASSET_BASE.replace(/\/+$/, "")}/` : "/";

/** Development stand-in for the production web server: the shared redirect table and api-owned path routing. */
function devEdge(): Plugin {
  return {
    name: "girlsbands-dev-edge",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const raw = req.url ?? "/";
        const qi = raw.indexOf("?");
        const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
        const search = qi >= 0 ? raw.slice(qi) : "";
        if (pathname.startsWith("/@") || pathname.startsWith("/node_modules/") || pathname.startsWith("/app/") || pathname.startsWith("/__")) return next();
        const decision = resolveRedirect(pathname, search);
        if (decision) {
          for (const [k, v] of Object.entries(decision.headers)) res.setHeader(k, v);
          if (decision.location) res.setHeader("Location", decision.location);
          res.statusCode = decision.status;
          return res.end();
        }
        if (!isApiOwned(pathname)) return next();
        // An https API_BASE_URL (the live site, for front-end work against real data) needs TLS and its own Host.
        const request = API.protocol === "https:" ? httpsRequest : httpRequest;
        const upstream = request(
          { hostname: API.hostname, port: API.port, path: raw, method: req.method, headers: { ...req.headers, host: API.host } },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        upstream.on("error", () => {
          res.statusCode = 502;
          res.end("api unavailable");
        });
        req.pipe(upstream);
      });
    },
  };
}

export default defineConfig({
  base: BASE,
  plugins: [optimizeBandLogos(), devEdge(), tailwindcss(), reactRouter()],
  server: { port: 3000, strictPort: true },
  build: {
    // Keep optimized WebP band logos as external immutable files rather than base64-inlining small
    // ones into `shared.js` (where every page would download & parse them even without band logos).
    assetsInlineLimit: (filePath) => (filePath.endsWith(".webp") ? false : undefined),
    rolldownOptions: {
      output: {
        // A page used to load 15–30 small shared chunks. Framework code stays one stable chunk across
        // releases; app code that at least four public routes share is one chunk (7–10 files a page);
        // the rest keeps automatic splitting. Motion is left to the admin pages.
        codeSplitting: {
          groups: [
            { name: "framework", test: /node_modules[\\/](?:react|react-dom|scheduler|react-router|@react-router|cookie|set-cookie-parser|turbo-stream)[\\/]/, priority: 30 },
            { name: "motion", test: /node_modules[\\/](?:motion|framer-motion|motion-dom|motion-utils)[\\/]/, priority: 20 },
            { name: "shared", test: /apps[\\/]web[\\/]app[\\/](?!features[\\/]admin[\\/]|routes[\\/])/, minShareCount: 4, priority: 10 },
          ],
        },
      },
    },
  },
});
