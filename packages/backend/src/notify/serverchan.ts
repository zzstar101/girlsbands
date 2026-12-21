// ServerChan Max (scx-<uid>-<token>) alert delivery. Off unless SERVERCHAN_MAX_ENABLED=true.
import { credential } from "../config.ts";

const KEY_PATTERN = /^scx-(\d+)-([A-Za-z0-9_-]+)$/;

export const serverChanMaxEnabled = () => process.env.SERVERCHAN_MAX_ENABLED === "true";

function endpointFor(key: string): string {
  const match = KEY_PATTERN.exec(key);
  if (!match) throw new Error("SERVERCHAN_MAX_KEY format is invalid (expected scx-<uid>-<token>)");
  const override = credential("integrations", "SERVERCHAN_MAX_BASE_URL");
  const base = override ? override.replace(/\/+$/, "") : `https://${match[1]}.max.ft07.com`;
  return `${base}/${encodeURIComponent(key)}.send`;
}

/** Sends one Markdown alert to ServerChan Max. Never logs or throws the key or full endpoint URL. */
export async function sendServerChanMax(title: string, lines: string[], opts: { tags?: string } = {}): Promise<"sent" | "disabled"> {
  if (!serverChanMaxEnabled()) return "disabled";
  const key = credential("integrations", "SERVERCHAN_MAX_KEY");
  if (!key) return "disabled";
  const url = endpointFor(key);
  const desp = lines.join("\n\n").trim();
  const short = (lines[0] ?? title).slice(0, 64);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json;charset=utf-8" },
    body: JSON.stringify({
      title: title.slice(0, 128),
      desp: desp || title,
      short,
      tags: opts.tags ?? "少女乐队|告警",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`serverchan HTTP ${res.status}`);
  try {
    const json = JSON.parse(text) as { code?: number; errno?: number; message?: string; errmsg?: string } | null;
    if (typeof json?.code === "number" && json.code !== 0) throw new Error(`serverchan code ${json.code}: ${json.message ?? ""}`.trim());
    if (typeof json?.errno === "number" && json.errno !== 0) throw new Error(`serverchan errno ${json.errno}: ${json.errmsg ?? ""}`.trim());
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("serverchan ")) throw error;
    // Non-JSON 2xx body: accept as delivered.
  }
  return "sent";
}
