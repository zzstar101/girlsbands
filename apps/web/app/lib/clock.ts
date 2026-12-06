// Single shared 1-second clock for all live Countdown instances on the page.
// Pauses automatically when the tab is hidden or prefers-reduced-motion is enabled, instead of
// spawning an independent setInterval + matchMedia listener per ticket/radar row.
import { useSyncExternalStore } from "react";

let nowMs: number | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let motionQuery: MediaQueryList | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

function tick(): void {
  nowMs = Date.now();
  notify();
}

function syncTimer(shouldNotify: boolean): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  if (typeof window === "undefined" || listeners.size === 0) return;
  motionQuery ??= window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motionQuery.matches) {
    const changed = nowMs !== null;
    nowMs = null;
    if (shouldNotify && changed) notify();
    return;
  }
  if (document.hidden) return;
  nowMs = Date.now();
  timer = setInterval(tick, 1000);
  if (shouldNotify) notify();
}

function onVisibility(): void {
  syncTimer(true);
}

function onMotionChange(): void {
  syncTimer(true);
}

function subscribe(listener: () => void): () => void {
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);
  if (wasEmpty && typeof window !== "undefined") {
    motionQuery ??= window.matchMedia("(prefers-reduced-motion: reduce)");
    motionQuery.addEventListener("change", onMotionChange);
    document.addEventListener("visibilitychange", onVisibility);
    syncTimer(false);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      motionQuery?.removeEventListener("change", onMotionChange);
      document.removeEventListener("visibilitychange", onVisibility);
      nowMs = null;
    }
  };
}

const noopSubscribe = () => () => {};
const getSnapshot = () => nowMs;
const getServerSnapshot = () => null;

/** Shared 1-second timestamp in ms; null on SSR or when reduced motion is preferred. */
export function useSecondClock(enabled = true): number | null {
  return useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getSnapshot : getServerSnapshot,
    getServerSnapshot,
  );
}
