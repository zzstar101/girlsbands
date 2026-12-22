// Selected candidates waiting for a news identity: one reader-impact view for alerts and the admin.
import type { AdminRuns, BeforeJson } from "@girlsbands/contracts/admin";
import { sql } from "../db.ts";
import { AUTO_RELEASE_NOTE } from "./recover.ts";

export const GROUPING_WARN_AFTER_MS = 10 * 60_000;
type WaitingNews = Omit<BeforeJson<AdminRuns>["grouping"]["items"][number], "since"> & { since: Date; unknownReceipt: boolean };

export async function waitingSelectedNews(): Promise<WaitingNews[]> {
  const rows = await sql<Array<Omit<WaitingNews, "recovery" | "unknownReceipt"> & {
    running: boolean;
    receipt_status: string | null;
    released: boolean;
    processing_state: string;
    processing_error: string | null;
    has_current_pass: boolean;
  }>>`
    SELECT p.article_id AS "articleId", p.title,
           -- Waiting since it became a candidate, its last revision or an admin's regroup request (requestRegroup's job).
           greatest(coalesce(p.selected_ready_at, p.discovered_at), revision.created_at,
                    (SELECT max(j.created_on) FROM pgboss.job j WHERE j.name = 'events.group' AND j.data->>'articleId' = a.id
                       AND j.singleton_key LIKE 'manual:group:%')) AS since,
           a.grouping_status = 'failed' AS failed, a.grouping_receipt_id AS "receiptId", a.grouping_error AS error,
           r.status AS receipt_status,
           a.processing_state, a.processing_error,
           EXISTS (SELECT 1 FROM analyses an WHERE an.article_id = a.id AND an.input_revision = a.revision AND an.relevance = 'pass') AS has_current_pass,
           EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = 'events.group' AND j.state IN ('created', 'retry', 'active')
                   AND j.data->>'articleId' = a.id) AS running,
           EXISTS (SELECT 1 FROM receipt_attempts attempt WHERE attempt.receipt_id = r.id
                   AND attempt.error LIKE ${AUTO_RELEASE_NOTE + "%"}) AS released
    FROM publications p JOIN articles a ON a.id = p.article_id LEFT JOIN receipts r ON r.id = a.grouping_receipt_id
    LEFT JOIN article_revisions revision ON revision.article_id = a.id AND revision.revision = a.revision
    WHERE p.selection_candidate AND p.eligible AND p.visibility = 'public' AND a.grouping_status <> 'complete'
    ORDER BY since, p.article_id`;
  return rows.map(({ running, receipt_status, released, processing_state, processing_error, has_current_pass, ...row }) => {
    // Match sweepUngrouped(): a pending item whose current revision failed or lacks a passing analysis will not self-heal.
    const upstreamBlocked = !row.failed && !running && (
      processing_state === "failed"
      || processing_state === "blocked"
      || processing_state === "skipped"
      || (processing_state === "analyzed" && !has_current_pass)
    );
    const error = row.error ?? (upstreamBlocked
      ? processing_state === "failed"
        ? `当前修订分析失败：${processing_error ?? "未记录错误"}`
        : processing_state === "analyzed"
          ? "当前修订缺少通过分析，无法自动归组"
          : `当前修订处理状态为 ${processing_state}，无法自动归组`
      : null);
    return {
      ...row,
      error,
      unknownReceipt: receipt_status === "unknown",
      recovery: receipt_status === "unknown" ? (released ? "manual" : "receipt")
        : upstreamBlocked ? "manual"
        : !row.failed || running || receipt_status === "pending" ? "automatic" : "manual",
    };
  });
}

export function groupingOverview(items: WaitingNews[], now = Date.now()): BeforeJson<AdminRuns>["grouping"] {
  return {
    waiting: items.length,
    needsAttention: items.filter((item) => now - item.since.getTime() >= GROUPING_WARN_AFTER_MS).length,
    items: items.slice(0, 30).map(({ unknownReceipt: _unknownReceipt, ...item }) => item),
  };
}
