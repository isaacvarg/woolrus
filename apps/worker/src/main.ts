import {
  configuredStore,
  createQueue,
  createS3Storage,
  ensureBucketOnFirstUse,
  fakeShippingProviders,
  getEmailSender,
  isFinalAttempt,
  JOBS_SCHEMA,
  type JobPayloads,
  pollIfDue,
  processWooWebhook,
  purgePii,
  queues,
  recomputePriorities,
  reconcileLabels,
  recordWorkerHeartbeat,
  runEmailJob,
  runEvaluateJob,
  runLabelsPurchaseJob,
  runLabRunJob,
  runLumexiaRefreshJob,
  runRatesFetchJob,
  runRatesGroupsJob,
  runReresolveJob,
  runReturnRefundJob,
  runStorageDeleteJob,
  runValidateLotsJob,
  runWooPushJob,
  runWooPushNotesJob,
  s3ConfigFromEnv,
  sweepLots,
  sweepOrphanFiles,
  syncProducts,
} from "@woolrus/core";
import { db } from "@woolrus/db";
import { createLogger } from "@woolrus/logger";
import { PgBoss } from "pg-boss";
import { captureError, initErrorReporting } from "./error-reporting";
import { runJob } from "./run-job";

initErrorReporting();

const log = createLogger({ module: "main" });

/** `runJob` reads the attempt from pg-boss's job metadata. */
const META = { includeMetadata: true } as const;

// Fake shipping providers quote fake rates and buy fake labels: never what production should run.
if (process.env.NODE_ENV === "production" && fakeShippingProviders()) {
  log.warn("SHIPPING_PROVIDERS=fake is on in production: rates and labels are fake");
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is not set");

const boss = new PgBoss({ connectionString, schema: JOBS_SCHEMA });
boss.on("error", (err) => {
  log.error({ err }, "pg-boss error");
  captureError(err);
});

await boss.start();

// The attachments bucket is created on start, so a fresh install needs no manual step. Storage
// being down mustn't stop order sync: log it, and the first storage job tries again.
const storageLog = createLogger({ module: "storage" });
const storage = ensureBucketOnFirstUse(createS3Storage(s3ConfigFromEnv()));
await storage
  .ensureBucket()
  .then(() => storageLog.info("storage bucket ready"))
  .catch((err: unknown) =>
    storageLog.error({ err }, "storage bucket not ready; retrying on first use"),
  );

for (const name of Object.values(queues)) {
  await createQueue(boss, name);
}

// FR-SYNC-09: tick every minute; `pollIfDue` polls once `syncIntervalMinutes` have passed, so a
// changed interval needs no rescheduling. "Sync now" enqueues a manual job, which always polls.
await boss.schedule(queues.ordersSync, "* * * * *", { reason: "schedule" });

const storeLog = createLogger({ module: "woocommerce" });
const store = () =>
  configuredStore(db, { log: (entry) => storeLog.debug(entry, "woocommerce request") });

await boss.work(
  queues.ordersSync,
  META,
  runJob<JobPayloads[typeof queues.ordersSync]>(queues.ordersSync, async (job) => {
    const reason = job.data.reason ?? "schedule";
    const result = await pollIfDue(db, await store(), { reason });
    return result.status === "notDue" ? null : { reason, ...result };
  }),
);

// FR-SYNC-11: one job per stored delivery; the order is refetched from the store, not the payload.
// A bulk edit in the store sends a burst, so poll often and run a few at once: the per-order
// advisory lock serialises two deliveries for the same order.
await boss.work(
  queues.ordersWebhook,
  { ...META, pollingIntervalSeconds: 0.5, localConcurrency: 4 },
  runJob<JobPayloads[typeof queues.ordersWebhook]>(queues.ordersWebhook, async (job) => {
    await processWooWebhook(db, await store(), job.data.inboundWebhookId);
    return { inboundWebhookId: job.data.inboundWebhookId };
  }),
);

// FR-SYNC-12: the catalog nightly at 03:00 server time, and on "Sync products now".
await boss.schedule(
  queues.productsSync,
  "0 3 * * *",
  { reason: "schedule" },
  { tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
);

await boss.work(
  queues.productsSync,
  META,
  runJob<JobPayloads[typeof queues.productsSync]>(queues.productsSync, async (job) => ({
    reason: job.data.reason,
    ...(await syncProducts(db, await store())),
  })),
);

// Age rules ("older than 2 days") change an order's priority with no event to trigger it.
await boss.schedule(queues.ordersRecomputePriority, "*/5 * * * *", {});

await boss.work(
  queues.ordersRecomputePriority,
  META,
  runJob<JobPayloads[typeof queues.ordersRecomputePriority]>(
    queues.ordersRecomputePriority,
    async () => {
      const { updated } = await db.$transaction((tx) => recomputePriorities(tx), {
        timeout: 60_000,
      });
      return { updated };
    },
  ),
);

// App email (SPEC-identity "Email"). Retries (3 attempts, backoff) come from the queue's policy.
const emailLog = createLogger({ module: "email" });
await boss.work(
  queues.emailSend,
  META,
  runJob<JobPayloads[typeof queues.emailSend]>(queues.emailSend, async (job) => {
    const sender = await getEmailSender(db, {
      log: (entry) => emailLog.warn(entry, "email logged, not sent: Resend isn't configured"),
    });
    const result = await runEmailJob(sender, job.data, {
      log: (entry) => emailLog.error(entry, "email refused by Resend; not retrying"),
    });
    return { template: job.data.template, result };
  }),
);

// Note files (SPEC-notes "Deleting files"). Deletes come from the note's transaction; retries
// (6 attempts, backoff) come from the queue's policy, and a missing object counts as done.
await boss.work(
  queues.storageDelete,
  META,
  runJob<JobPayloads[typeof queues.storageDelete]>(queues.storageDelete, async (job) => ({
    ...(await runStorageDeleteJob(storage, job.data)),
  })),
);

// The sweep collects files no attachment points to: failed deletes, and notes removed by a cascade
// (a deleted package or line item). Daily at 04:00 server time, after the catalog sync.
await boss.schedule(
  queues.storageSweep,
  "0 4 * * *",
  {},
  { tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
);

await boss.work(
  queues.storageSweep,
  META,
  runJob<JobPayloads[typeof queues.storageSweep]>(queues.storageSweep, async () => ({
    ...(await sweepOrphanFiles(db, storage)),
  })),
);

// Rates after Packing → QA and on Refresh rates (FR-PACK-07). Every provider failing transiently
// throws for a retry (3 attempts, backoff); the last attempt stores the failure for QA instead.
await boss.work(
  queues.ratesFetch,
  { ...META, localConcurrency: 4 },
  runJob<JobPayloads[typeof queues.ratesFetch]>(queues.ratesFetch, async (job) => ({
    ...(await runRatesFetchJob(db, job.data, { finalAttempt: isFinalAttempt(job) })),
  })),
);

// Groupings of a multi-box order's boxes, after its singles (SPEC-shipment-plans "Quoting"). One
// job at a time, so the job's 4-per-provider limit is the worker's too. Provider failures are
// retried inside the job; a throw is retried by pg-boss and the last attempt fails the plans.
await boss.work(
  queues.ratesGroups,
  { ...META, localConcurrency: 1 },
  runJob<JobPayloads[typeof queues.ratesGroups]>(queues.ratesGroups, async (job) => ({
    ...(await runRatesGroupsJob(db, job.data, { finalAttempt: isFinalAttempt(job) })),
  })),
);

// PII purge (SPEC-operations "PII anonymization"): daily at 03:00 Chicago time. A failure leaves the
// orders it didn't reach for the next run.
await boss.schedule(queues.piiPurge, "0 3 * * *", {}, { tz: "America/Chicago" });

await boss.work(
  queues.piiPurge,
  META,
  runJob<JobPayloads[typeof queues.piiPurge]>(queues.piiPurge, async (_job, log) => {
    const result = await purgePii(db);
    log.info(result, "pii purge counts");
    // The orders that failed are retried by the next attempt and the next run; failing the job here
    // puts it on the failed-jobs page instead of hiding it in a log line.
    if (result.failed > 0) throw new Error(`pii purge: ${result.failed} orders failed`);
    return result;
  }),
);

// Lumexia item refresh (SPEC-lumexia "Lot rules and linking"): daily at 04:00 Chicago time, so an
// item moved to another type in Lumexia follows the lot rules from the next day. Lumexia down
// throws, and the queue's policy retries; unconfigured is skipped.
await boss.schedule(queues.lumexiaRefreshItems, "0 4 * * *", {}, { tz: "America/Chicago" });
await boss.work(
  queues.lumexiaRefreshItems,
  META,
  runJob<JobPayloads[typeof queues.lumexiaRefreshItems]>(queues.lumexiaRefreshItems, async () =>
    runLumexiaRefreshJob(db),
  ),
);

// Lot validation (SPEC-lumexia "Validation"): queued by every lot write. Lumexia down throws and
// the queue's policy retries (5 attempts, backoff from 30 s); a refused key ends the retries, so the
// job shows on the failed-jobs page. Unconfigured is skipped, and the sweep queues the lot again.
await boss.work(
  queues.lumexiaValidateLots,
  { ...META, localConcurrency: 2 },
  runJob<JobPayloads[typeof queues.lumexiaValidateLots]>(
    queues.lumexiaValidateLots,
    async (job) => ({
      ...(await runValidateLotsJob(db, job.data, { jobId: job.id })),
    }),
  ),
);

// Every 10 minutes: lots left unverified (Lumexia was down or unconfigured) and not-found lots due
// their daily re-check go back on the validation queue.
await boss.schedule(queues.lumexiaSweepLots, "*/10 * * * *", {});
await boss.work(
  queues.lumexiaSweepLots,
  META,
  runJob<JobPayloads[typeof queues.lumexiaSweepLots]>(queues.lumexiaSweepLots, async () => {
    const result = await sweepLots(db);
    return result.queued === 0 ? null : result;
  }),
);

// Kit changes (SPEC-kits "Re-resolution"): the untouched orders follow a created, edited, archived
// or restored kit. An order that fails throws after the rest are done, and the queue's policy retries.
await boss.work(
  queues.kitsReresolve,
  META,
  runJob<JobPayloads[typeof queues.kitsReresolve]>(queues.kitsReresolve, async (job) => ({
    kitId: job.data.kitId,
    ...(await runReresolveJob(db, job.data)),
  })),
);

// New and changed insert rules (SPEC-inserts "Evaluation"): the untouched open orders get the rule
// decided. An order that fails throws after the rest are done, and the queue's policy retries.
await boss.work(
  queues.insertsEvaluate,
  META,
  runJob<JobPayloads[typeof queues.insertsEvaluate]>(queues.insertsEvaluate, async (job) => ({
    ruleId: job.data.ruleId,
    ...(await runEvaluateJob(db, job.data)),
  })),
);

// Every minute, a job proves the worker consumes the queue: it upserts the heartbeat row and
// touches the file the container HEALTHCHECK watches. Quiet in the log: it runs 1440 times a day.
await boss.schedule(queues.opsHeartbeat, "* * * * *", {});
await boss.work(
  queues.opsHeartbeat,
  META,
  runJob<JobPayloads[typeof queues.opsHeartbeat]>(queues.opsHeartbeat, async () => {
    await recordWorkerHeartbeat(db, { version: process.env.WOOLRUS_VERSION });
    return null;
  }),
);

// Labels after Complete QA (SPEC-qa "The labels.purchase job"). A provider that is down or a PDF
// copy that fails throws, and the queue's policy retries (5 attempts, backoff); a refusal doesn't.
await boss.work(
  queues.labelsPurchase,
  { ...META, localConcurrency: 4 },
  runJob<JobPayloads[typeof queues.labelsPurchase]>(queues.labelsPurchase, async (job) => {
    await runLabelsPurchaseJob(db, job.data, { storage, finalAttempt: isFinalAttempt(job) });
    return { ...job.data };
  }),
);

// A worker that died mid-purchase leaves a label PURCHASING with no job: every ten minutes, and
// once at start, queue the orders whose labels have been waiting too long.
await boss.schedule(queues.labelsReconcile, "*/10 * * * *", {});
await boss.work(
  queues.labelsReconcile,
  META,
  runJob<JobPayloads[typeof queues.labelsReconcile]>(queues.labelsReconcile, async () => ({
    queued: await reconcileLabels(db),
  })),
);
await boss.send(queues.labelsReconcile, {}, { singletonKey: "start" });

// Completed + notes back to WooCommerce after Ship (SPEC-shipping "The job"). A store that is down
// throws for a retry (9 attempts, backoff); a permanent refusal ends the push FAILED, not the job.
await boss.work(
  queues.wooPush,
  { ...META, localConcurrency: 2 },
  runJob<JobPayloads[typeof queues.wooPush]>(queues.wooPush, async (job) => ({
    ...(await runWooPushJob(db, job.data, { finalAttempt: isFinalAttempt(job) })),
  })),
);

// A freight customer note sent early (SPEC-freight "Send early"): the same retries as woo.push. One
// that never gets through is posted by the order's woo.push at pickup.
await boss.work(
  queues.wooPushNotes,
  META,
  runJob<JobPayloads[typeof queues.wooPushNotes]>(queues.wooPushNotes, async (job) => ({
    ...(await runWooPushNotesJob(db, job.data, { finalAttempt: isFinalAttempt(job) })),
  })),
);

// Return refunds (SPEC-returns "Refund and restock"): one WooCommerce refund per job. A store that
// is down throws for a retry (6 attempts, backoff); a declined refund ends its row FAILED, not the job.
// The job reads the store's refunds before it posts, so a retry after a lost response finds it.
await boss.work(
  queues.returnRefund,
  { ...META, localConcurrency: 2 },
  runJob<JobPayloads[typeof queues.returnRefund]>(queues.returnRefund, async (job) => ({
    ...(await runReturnRefundJob(db, job.data, { finalAttempt: isFinalAttempt(job) })),
  })),
);

// Rate Lab suite runs (SPEC-rate-lab "Runs"): one at a time (the database allows one active run),
// never retried; the job works through its combinations three at a time itself. A run stops
// starting combinations when its job expires or the worker shuts down, and ends failed, so the next
// run isn't blocked until the stall check.
const labRunsStopping = new AbortController();
await boss.work(
  queues.rateLabRun,
  META,
  runJob<JobPayloads[typeof queues.rateLabRun]>(queues.rateLabRun, async (job) => ({
    ...(await runLabRunJob(db, job.data, {
      signal: AbortSignal.any([job.signal, labRunsStopping.signal]),
    })),
  })),
);

log.info({ queues: Object.values(queues) }, "worker started");

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "worker stopping");
  // Before the stop's grace starts: a lab run finishes the combinations it's quoting (each within
  // the provider timeout) and ends failed inside the grace, rather than being cut off mid-run.
  labRunsStopping.abort();
  await boss.stop({ graceful: true, timeout: 30_000 });
  await db.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
