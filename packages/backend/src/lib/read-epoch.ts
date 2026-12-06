// Cross-process public-read invalidation epoch, driven by PostgreSQL LISTEN/NOTIFY (0075).
// Caches stay fail-closed (disabled) unless the LISTEN lease is actively connected: if the
// connection drops or has not started (such as direct unit tests without the server), readers
// bypass caches and hit PostgreSQL directly so withdrawals and edits are never hidden.
import postgres from "postgres";
import { config } from "../config.ts";

const CHANNEL = "public_read_changed";

let epoch = 1;
let live = false;
const listeners = new Set<(next: number) => void>();

let listenClient: postgres.Sql | null = null;
let listenHandle: { unlisten(): Promise<void> } | null = null;
let startPromise: Promise<void> | null = null;

/** Current monotonic invalidation epoch for public reads. */
export function getReadEpoch(): number {
  return epoch;
}

/** True only while the PostgreSQL LISTEN connection is subscribed and healthy. */
export function isReadEpochLive(): boolean {
  return live;
}

/** Advances the epoch and notifies all in-process caches and SSE subscribers synchronously. */
export function bumpReadEpoch(): number {
  epoch += 1;
  for (const fn of listeners) {
    try {
      fn(epoch);
    } catch {
      // One subscriber failing must never block invalidation of the rest.
    }
  }
  return epoch;
}

/** Subscribe to epoch changes; returns an unsubscribe function. */
export function onReadEpochChange(fn: (next: number) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Opens a dedicated single-connection PostgreSQL LISTEN client on `public_read_changed`.
 * Any disconnect marks the lease inactive and bumps the epoch (fail-closed); re-subscribing
 * bumps the epoch again before marking the lease active so changes during downtime are never missed.
 */
export async function startReadEpochListener(): Promise<void> {
  if (listenClient && live) return;
  if (startPromise) return startPromise;
  startPromise = (async () => {
    const client = postgres(config.databaseUrl, {
      max: 1,
      idle_timeout: 0,
      connect_timeout: 10,
      onnotice: () => {},
      onclose: () => {
        if (live) {
          live = false;
          bumpReadEpoch();
        }
      },
    });
    listenClient = client;
    try {
      listenHandle = await client.listen(
        CHANNEL,
        () => {
          bumpReadEpoch();
        },
        () => {
          // Runs on initial subscribe and after every reconnect.
          bumpReadEpoch();
          live = true;
        },
      );
      live = true;
    } catch (error) {
      live = false;
      listenClient = null;
      listenHandle = null;
      await client.end({ timeout: 1 }).catch(() => {});
      throw error;
    }
  })().finally(() => {
    startPromise = null;
  });
  return startPromise;
}

/** Stops the LISTEN client cleanly on process shutdown. */
export async function stopReadEpochListener(): Promise<void> {
  live = false;
  bumpReadEpoch();
  const handle = listenHandle;
  const client = listenClient;
  listenHandle = null;
  listenClient = null;
  if (handle) await handle.unlisten().catch(() => {});
  if (client) await client.end({ timeout: 2 }).catch(() => {});
}
