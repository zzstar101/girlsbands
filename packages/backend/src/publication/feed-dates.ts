import type { DeadlineView, FeedItemSummary } from "@girlsbands/contracts/site";
import { deadlineRange, addDays, jstDate } from "./deadlines.ts";

/** Pre-fetch and bucket dates by item id so callers can run it in parallel with item hydration. */
export async function attachFeedDatesForIds(
  itemIds: string[],
  now: Date,
): Promise<{ from: string; byItem: Map<string, DeadlineView[]> }> {
  const from = jstDate(now);
  const byItem = new Map<string, DeadlineView[]>();
  if (!itemIds.length) return { from, byItem };
  const dates = await deadlineRange(now, { from, to: addDays(from, 730), itemIds });
  for (const d of dates) {
    let list = byItem.get(d.itemId);
    if (!list) byItem.set(d.itemId, (list = []));
    list.push(d);
  }
  return { from, byItem };
}

/** Bulk attach dates to a page; no per-card queries or second date policy. */
export async function attachFeedDates(items: FeedItemSummary[], now: Date): Promise<void> {
  if (!items.length) return;
  const { from, byItem } = await attachFeedDatesForIds(items.map((i) => i.id), now);
  for (const item of items) {
    item.dates = byItem.get(item.id) ?? [];
    item.datesFrom = from;
  }
}
