import { test } from "@playwright/test";
import { createDb, type Prisma } from "@woolrus/db";

const db = createDb();
const SETTINGS_LOCK = 4_242_001;

/**
 * Far longer than any test (the longest sets 240 s) plus its wait for the lock, so the transaction
 * never ends under a running `fn`: it only frees the lock if `fn` hangs past every test timeout.
 */
const HOLD_MS = 30 * 60_000;

/** Longer than the longest test that holds the lock (240 s), so a queued test outlasts it. */
const MAX_LOCK_WAIT_MS = 5 * 60_000;

/**
 * Runs `fn` while holding a Postgres advisory lock, so tests in parallel workers (the desktop and
 * tablet projects) that change the same global settings take turns. `fn` drives the browser as
 * usual and uses its own connections.
 *
 * The lock is transaction-scoped and lives in an interactive transaction, which Prisma pins to one
 * pooled connection until it ends: the lock is taken and released on the same connection, and it
 * can't outlive `fn` on a connection that goes back to the pool (as a session lock could). The
 * transaction's timeout counts the wait for the lock too, hence `HOLD_MS` rather than the test's
 * own timeout. Interactive transactions only: `pg` isn't a dependency of the web app.
 *
 * Call it from a test or hook: the time spent waiting for the lock is added to that test's timeout.
 */
export function withSettingsLock<T>(fn: () => Promise<T>): Promise<T> {
  return db.$transaction(
    async (tx) => {
      // Waiting in line behind another worker's test (a minute or more behind a long journey)
      // isn't this test being slow: the wait doesn't count against its timeout, which covers only
      // its own work.
      const info = test.info();
      const budget = info.timeout;
      const queued = Date.now();
      if (budget > 0) info.setTimeout(budget + MAX_LOCK_WAIT_MS);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SETTINGS_LOCK})`;
      if (budget > 0) info.setTimeout(budget + (Date.now() - queued));
      return fn();
    },
    { maxWait: 60_000, timeout: HOLD_MS },
  );
}

/**
 * Runs `fn` with these settings, restoring each one after, under the settings lock. Keep `fn`
 * short: a test killed by its timeout inside it skips the restore.
 */
export function withSettings<T>(
  patch: Prisma.SettingsUpdateInput,
  fn: () => Promise<T>,
): Promise<T> {
  return withSettingsLock(async () => {
    const before = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    await db.settings.update({ where: { id: 1 }, data: patch });
    try {
      return await fn();
    } finally {
      const restore = Object.fromEntries(
        Object.keys(patch).map((key) => [key, before[key as keyof typeof before]]),
      );
      await db.settings.update({ where: { id: 1 }, data: restore });
    }
  });
}
