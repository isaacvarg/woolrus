import type { RateFetchTrigger } from "@woolrus/db";
import type { Locale } from "@woolrus/i18n";
import type { EmailTemplate } from "./identity/emails";

/**
 * Background job names and payloads, shared by whoever enqueues (web, worker) and the worker
 * that runs them. Jobs live in Postgres (pg-boss), so they can be enqueued in the same
 * transaction as the change that caused them (see `enqueue`).
 */
export const queues = {
  /** Pull new and changed orders from WooCommerce (FR-SYNC-01/09/10). */
  ordersSync: "orders.sync",
  /** Import the order a received WooCommerce webhook names (FR-SYNC-11). */
  ordersWebhook: "orders.webhook",
  /** Refresh the product catalog from WooCommerce (FR-SYNC-12). */
  productsSync: "products.sync",
  /** Re-evaluate priority rules on open orders, so age rules take effect over time (FR-LIST-04). */
  ordersRecomputePriority: "orders.recomputePriority",
  /** Send one app email through the configured sender (SPEC-identity "Email"). */
  emailSend: "email.send",
  /** Delete stored files whose attachment rows are gone (SPEC-notes "Deleting files", FR-NOTE-06). */
  storageDelete: "storage.delete",
  /** Daily: delete `notes/` files no attachment points to, e.g. after a cascade (SPEC-notes). */
  storageSweep: "storage.sweep",
  /** Ask every enabled shipping provider for each package's rates (FR-PACK-07, SPEC-carriers "Rate fetch"). */
  ratesFetch: "rates.fetch",
  /** Quote every grouping of 2+ boxes after the singles, and pick the cheapest plan (SPEC-shipment-plans "Quoting"). */
  ratesGroups: "rates.groups",
  /** Daily: anonymize old orders, redact old webhook payloads, drop old idempotency records (SPEC-operations "PII anonymization"). */
  piiPurge: "ops.piiPurge",
  /** Every minute: record that the worker is consuming jobs (SPEC-operations "Worker heartbeat"). */
  opsHeartbeat: "ops.heartbeat",
  /** Buy an order's labels in the background after Complete QA (SPEC-qa "Complete QA"). */
  labelsPurchase: "labels.purchase",
  /** Settle labels left PURCHASING by a lost provider response (SPEC-qa). */
  labelsReconcile: "labels.reconcile",
  /** Push a shipped order's tracking and Completed status to WooCommerce (SPEC-shipping "Woo push"). */
  wooPush: "woo.push",
  /** Post a freight customer note sent early, before pickup (SPEC-freight "The customer note draft"). */
  wooPushNotes: "woo.pushNotes",
  /** Quote a Rate Lab suite run's addresses × parcels (SPEC-rate-lab "Runs"). */
  rateLabRun: "rateLab.run",
  /** Daily: re-read linked Lumexia items' reference codes and type ids (SPEC-lumexia "Lot rules and linking"). */
  lumexiaRefreshItems: "lumexia.refreshItems",
  /** Check captured lots against Lumexia, after each lot write and from the sweep (SPEC-lumexia "Validation"). */
  lumexiaValidateLots: "lumexia.validateLots",
  /** Every 10 minutes: re-queue lots left unverified, and not-found lots due their daily re-check. */
  lumexiaSweepLots: "lumexia.sweepLots",
  /** Re-resolve the untouched orders' lines after a kit change (SPEC-kits "Re-resolution"). */
  kitsReresolve: "kits.reresolve",
  /** Make one WooCommerce refund of a return, restocking with it (SPEC-returns "Refund and restock"). */
  returnRefund: "return.refund",
  /** Decide a new or changed insert rule on the untouched open orders (SPEC-inserts "Evaluation"). */
  insertsEvaluate: "inserts.evaluate",
} as const;
export type QueueName = (typeof queues)[keyof typeof queues];

export type JobPayloads = {
  [queues.ordersSync]: { reason: "schedule" | "manual" };
  [queues.ordersWebhook]: { inboundWebhookId: string };
  [queues.productsSync]: { reason: "schedule" | "manual" };
  [queues.ordersRecomputePriority]: Record<string, never>;
  /** Never a magic-link URL: those are sent inline, so a sign-in link doesn't sit in the job table. */
  [queues.emailSend]: {
    to: string;
    template: EmailTemplate;
    params: Record<string, string>;
    locale: Locale;
    idempotencyKey: string;
  };
  /** Object keys (files and thumbnails); missing ones count as deleted. */
  [queues.storageDelete]: { keys: string[] };
  [queues.storageSweep]: Record<string, never>;
  /**
   * `generation` is the order's `rateGeneration` when enqueued; a job for an older one writes nothing.
   * `trigger` is what the quote log records; jobs queued before it existed count as packing.
   */
  [queues.ratesFetch]: { orderId: string; generation: number; trigger?: OrderRateFetchTrigger };
  /** Enqueued by `rates.fetch` once its singles are written, with the same generation and trigger. */
  [queues.ratesGroups]: { orderId: string; generation: number; trigger?: OrderRateFetchTrigger };
  [queues.piiPurge]: Record<string, never>;
  [queues.opsHeartbeat]: Record<string, never>;
  /** `requestedById` pressed Complete QA; the job moves the order to Ready as them. */
  [queues.labelsPurchase]: { orderId: string; requestedById: string };
  [queues.labelsReconcile]: Record<string, never>;
  [queues.wooPush]: { orderId: string };
  [queues.wooPushNotes]: { orderId: string; noteId: string };
  [queues.rateLabRun]: { runId: string };
  [queues.lumexiaRefreshItems]: Record<string, never>;
  [queues.lumexiaValidateLots]: { packageItemLotIds: string[] };
  [queues.lumexiaSweepLots]: Record<string, never>;
  /** The kit created, edited, archived or restored. Idempotent, so a duplicate or retry is harmless. */
  [queues.kitsReresolve]: { kitId: string };
  /** The rule created, enabled, restored or changed. Idempotent: decided orders are skipped. */
  [queues.insertsEvaluate]: { ruleId: string };
  /** One `ReturnRefund` row, committed `PENDING` before the job is sent. */
  [queues.returnRefund]: { refundId: string };
};

/** What can cause an order's rate fetch (Rate Lab runs have their own trigger). */
export type OrderRateFetchTrigger = Exclude<RateFetchTrigger, "LAB_RUN">;

/** Finished jobs stay 30 days, so a failure over a long weekend is still there on Monday. */
export const JOB_RETENTION_SECONDS = 30 * 24 * 60 * 60;

const keep = { deleteAfterSeconds: JOB_RETENTION_SECONDS };

/**
 * How long a `rateLab.run` job may run before pg-boss fails it (and aborts its signal): 4 hours. The
 * longest run is the cap's ceiling (2000 combinations) with every combination waiting out the
 * provider timeout (20 s), three at a time: about 3 h 42 min. pg-boss's own limit is 24 hours.
 */
export const RATE_LAB_RUN_EXPIRE_SECONDS = 4 * 60 * 60;

/** How long a `rates.groups` job may run: an hour covers 10 different boxes (1,013 quotes per provider). */
export const RATES_GROUPS_EXPIRE_SECONDS = 60 * 60;

type QueueSettings = {
  deleteAfterSeconds: number;
  expireInSeconds?: number;
  retryLimit?: number;
  retryDelay?: number;
  retryBackoff?: boolean;
};

/**
 * Per-queue policy, set when the queue is created; every job sent to it inherits it. Every queue
 * keeps finished jobs for `JOB_RETENTION_SECONDS`; the retry settings are for queues that retry.
 * The rest keep pg-boss's retry defaults, and its 15-minute expiry unless `expireInSeconds` says.
 */
export const queueOptions: Record<QueueName, QueueSettings> = {
  ...(Object.fromEntries(Object.values(queues).map((name) => [name, keep])) as Record<
    QueueName,
    QueueSettings
  >),
  // 3 attempts: a 429 or 5xx from Resend throws and is retried after ~30 s, then ~60 s. The
  // idempotency key makes a retry after a lost response harmless.
  [queues.emailSend]: { ...keep, retryLimit: 2, retryDelay: 30, retryBackoff: true },
  // Storage down for a while shouldn't lose a delete: 6 attempts over roughly half an hour. A job
  // that still fails leaves orphans, which the daily sweep collects.
  [queues.storageDelete]: { ...keep, retryLimit: 5, retryDelay: 60, retryBackoff: true },
  // Only a fetch where every provider failed transiently throws; a partial one is QA's to refresh.
  [queues.ratesFetch]: { ...keep, retryLimit: 2, retryDelay: 20, retryBackoff: true },
  // A throw (the database, credentials) is retried; provider failures are retried inside the job.
  // A 10-box order can take several minutes of quotes, past pg-boss's 15-minute default when slow.
  [queues.ratesGroups]: {
    ...keep,
    retryLimit: 2,
    retryDelay: 20,
    retryBackoff: true,
    expireInSeconds: RATES_GROUPS_EXPIRE_SECONDS,
  },
  // Provider outages while buying: 5 attempts over a few minutes (SPEC-qa "The labels.purchase job").
  [queues.labelsPurchase]: { ...keep, retryLimit: 4, retryDelay: 15, retryBackoff: true },
  // WooCommerce down or rate-limiting: 9 attempts over several hours; then the order shows a push error.
  [queues.wooPush]: { ...keep, retryLimit: 8, retryDelay: 60, retryBackoff: true },
  // The same, for a note sent early. One that never gets through goes with the order's woo.push.
  [queues.wooPushNotes]: { ...keep, retryLimit: 8, retryDelay: 60, retryBackoff: true },
  // A run never retries itself: a re-run is a new run (SPEC-rate-lab decision 7). It can take hours,
  // well past pg-boss's 15-minute default expiry.
  [queues.rateLabRun]: { ...keep, retryLimit: 0, expireInSeconds: RATE_LAB_RUN_EXPIRE_SECONDS },
  // Lumexia down: 5 attempts over about half an hour; tomorrow's run catches up anyway.
  [queues.lumexiaRefreshItems]: { ...keep, retryLimit: 4, retryDelay: 60, retryBackoff: true },
  // Lumexia down: 5 attempts, exponentially from 30 s; the sweep picks up whatever is left after that.
  // A refused key ends the retries at once (`runValidateLotsJob`).
  [queues.lumexiaValidateLots]: { ...keep, retryLimit: 4, retryDelay: 30, retryBackoff: true },
  // An order that failed (a combine raced the lock) is retried; the orders already done write nothing.
  [queues.kitsReresolve]: { ...keep, retryLimit: 3, retryDelay: 30, retryBackoff: true },
  // The same: a failed order is retried, and the orders already decided are skipped.
  [queues.insertsEvaluate]: { ...keep, retryLimit: 3, retryDelay: 30, retryBackoff: true },
  // WooCommerce down: 6 attempts over about half an hour. A lost response is found by its marker on
  // the next try, so a retry never refunds twice; a declined refund ends FAILED, not retried.
  [queues.returnRefund]: { ...keep, retryLimit: 5, retryDelay: 60, retryBackoff: true },
};

/** pg-boss keeps its tables in their own schema, separate from Prisma's. */
export const JOBS_SCHEMA = "pgboss";

/**
 * Whether a pg-boss job is on its last try: `retryCount` counts the retries so far, so with
 * `retryLimit: 2` the third run (`retryCount` 2) is the last. A handler that stores a failure for
 * people to see does it then rather than on every attempt.
 */
export function isFinalAttempt(job: { retryCount: number; retryLimit: number }): boolean {
  return job.retryCount >= job.retryLimit;
}
