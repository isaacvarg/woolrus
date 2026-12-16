import type { MarkLabelNotBoughtInput, QaResult, VoidLabelInput } from "@woolrus/contracts";
import type { Db, DbTx, ShippingLabel, WorkflowStatus } from "@woolrus/db";
import { providerReason, shippingErrorFromCause } from "../adapters/shipping/errors";
import { type ShippingProvider, withTimeout } from "../adapters/shipping/provider";
import { type AdapterFactories, createShippingProviders } from "../adapters/shipping/registry";
import { recordAudit } from "../audit";
import { refetch } from "../carriers/rates";
import { enqueue } from "../enqueue";
import { AppError, notFound } from "../errors";
import { JOBS_SCHEMA, queues } from "../jobs";
import { type Actor, assertCan, can, type Permission } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { type QaOptions, qaResult } from "./queries";

// Settling and voiding (SPEC-qa "Settling and voiding"). repack (shipping) reuses it for Ready orders.

/** One provider call, however long the provider takes to answer. */
export const VOID_TIMEOUT_MS = 30_000;

export type VoidLabelOptions = QaOptions & {
  /** The enabled providers; loaded from the database when omitted. */
  providers?: ShippingProvider[];
  adapters?: AdapterFactories;
  timeoutMs?: number;
};

/** The permissions `labelActor` can ask for. */
const labelPermissions = ["label.void", "order.repack", "label.voidShipped"] as const;

/**
 * Who may act on (void, retry, check, write off) a label, by its order's status (SPEC-shipping
 * "Void after ship"). Any other status refuses everyone.
 */
export function labelActor(status: WorkflowStatus): Permission {
  if (status === "QA") return "label.void";
  if (status === "READY") return "order.repack";
  if (status === "COMPLETED") return "label.voidShipped";
  throw new AppError("CONFLICT", "errors.shipping.labelNotVoidableHere");
}

/** Turns away someone who may act on no order's labels, before anything is looked up. */
export function assertActsOnLabels(actor: Actor): void {
  if (!labelPermissions.some((permission) => can(actor, permission))) {
    throw new AppError("FORBIDDEN", "errors.forbidden");
  }
}

/**
 * Locks a label's order, checks that the actor may act on the label there (`labelActor`), and reads
 * the label after the lock, so a concurrent change can't be missed. A return's label is refused
 * unless the caller is `returns` (`forReturn`), which needs `return.manage` whatever the status.
 */
export async function lockLabel(
  tx: DbTx,
  actor: Actor,
  labelId: string,
  { forReturn = false }: { forReturn?: boolean } = {},
): Promise<{ order: { id: string; status: WorkflowStatus }; label: ShippingLabel }> {
  // An order's label by its own order column (SPEC-shipment-plans); a return's by its return.
  const found = await tx.shippingLabel.findUnique({
    where: { id: labelId },
    select: { orderId: true, return: { select: { orderId: true } } },
  });
  const orderId = found?.orderId ?? found?.return?.orderId;
  if (!orderId) throw notFound();
  if ((found?.return != null) !== forReturn) {
    throw new AppError("CONFLICT", "errors.shipping.labelNotVoidableHere");
  }
  const order = await lockOrder(tx, orderId);
  assertCan(actor, forReturn ? "return.manage" : labelActor(order.status));
  const label = await tx.shippingLabel.findUniqueOrThrow({ where: { id: labelId } });
  return { order, label };
}

/**
 * Voids a label of an order in QA, Ready or Completed, for whoever may act on it there.
 * See `voidLabelStep`; this adds the QA screen's result.
 */
export async function voidLabel(
  db: Db,
  actor: Actor,
  input: VoidLabelInput,
  options: VoidLabelOptions = {},
): Promise<QaResult> {
  const { orderId } = await voidLabelStep(db, actor, input, options);
  return db.$transaction((tx) => qaResult(tx, orderId, { now: options.now }));
}

/** `WRITTEN_OFF` when someone wrote the label off while the provider was refusing the void. */
export type VoidStep = { orderId: string; status: "VOIDED" | "VOID_REJECTED" | "WRITTEN_OFF" };

/**
 * The void itself. The intent (`VOID_REQUESTED`) commits before the provider is called: approved →
 * `VOIDED`; declined → `VOID_REJECTED`, still live; a transient failure leaves `VOID_REQUESTED` and the
 * same call can be repeated. The row is never deleted, and the order's status doesn't change.
 * A refusal that comes after the label was settled otherwise (voided by another call, found voided by
 * a check, written off) changes nothing; an approval always counts.
 * `labelActor` says who may; outside QA a `VOID_REJECTED` label may be tried again. `returns` passes
 * `forReturn` for its own labels (`return.manage`); without it a return's label is refused.
 */
export async function voidLabelStep(
  db: Db,
  actor: Actor,
  { labelId, reason }: VoidLabelInput,
  {
    now = new Date(),
    providers,
    adapters,
    timeoutMs = VOID_TIMEOUT_MS,
    forReturn = false,
  }: VoidLabelOptions & { forReturn?: boolean } = {},
): Promise<VoidStep> {
  const why = reason.trim();
  if (!why) throw new AppError("BAD_REQUEST", "errors.validation");
  if (forReturn) assertCan(actor, "return.manage");
  else assertActsOnLabels(actor);
  const available = providers ?? (await createShippingProviders(db, adapters));

  const { orderId, providerLabelId, callVoid } = await db.$transaction(async (tx) => {
    const { order, label } = await lockLabel(tx, actor, labelId, { forReturn });
    const orderId = order.id;
    // VOID_REQUESTED is a repeat. In QA a refused void isn't tried again (SPEC-qa).
    const retryable = (forReturn || order.status !== "QA") && label.status === "VOID_REJECTED";
    if (label.status !== "ACTIVE" && label.status !== "VOID_REQUESTED" && !retryable) {
      throw new AppError("CONFLICT", "errors.qa.labelNotVoidable");
    }
    const provider = available.find((p) => p.id === label.provider);
    if (!provider?.capabilities.void || !provider.voidLabel || !label.providerLabelId) {
      throw new AppError("CONFLICT", "errors.qa.voidUnsupported");
    }

    await tx.shippingLabel.update({
      where: { id: labelId },
      data: {
        status: "VOID_REQUESTED",
        voidRequestedAt: now,
        voidedById: actor.userId,
        voidReason: why,
        error: null,
        errorReason: null,
      },
    });
    await recordAudit(tx, actor, {
      entityType: "ShippingLabel",
      entityId: labelId,
      action: "label.void",
      orderId,
      before: { status: label.status },
      after: { status: "VOID_REQUESTED", reason: why },
      at: now,
    });
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return {
      orderId,
      providerLabelId: label.providerLabelId,
      callVoid: provider.voidLabel.bind(provider),
    };
  });

  let outcome: { approved: boolean; message?: string };
  try {
    outcome = await withTimeout(callVoid(providerLabelId), timeoutMs);
  } catch (cause) {
    // Stays VOID_REQUESTED: the void can be repeated.
    const error = shippingErrorFromCause("voidLabel", cause);
    throw new AppError("BAD_REQUEST", error.messageKey);
  }

  return db.$transaction(async (tx) => {
    // The order first, as everywhere else, so nothing deadlocks; then the label as it is now.
    const order = await lockOrder(tx, orderId);
    const label = await tx.shippingLabel.findUniqueOrThrow({ where: { id: labelId } });
    const approved = outcome.approved;
    if (label.status === "VOIDED" || (!approved && label.status === "WRITTEN_OFF")) {
      return { orderId, status: label.status };
    }
    await tx.shippingLabel.update({
      where: { id: labelId },
      data: approved
        ? { status: "VOIDED", voidedAt: now }
        : {
            status: "VOID_REJECTED",
            error: "errors.qa.voidRejected",
            errorReason: providerReason([outcome.message]) ?? null,
          },
    });
    await recordAudit(tx, actor, {
      entityType: "ShippingLabel",
      entityId: labelId,
      action: approved ? "label.voided" : "label.voidRejected",
      orderId,
      after: { status: approved ? "VOIDED" : "VOID_REJECTED" },
      at: now,
    });
    if (approved && order.status === "QA") await rerateShared(tx, labelId);
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return { orderId, status: approved ? "VOIDED" : "VOID_REJECTED" } as const;
  });
}

/**
 * A voided label that covered several boxes leaves them all unlabelled, and the grouping it was
 * bought for may no longer be the cheapest (SPEC-shipment-plans "Shipping"): their rates, and every
 * rate set holding one of them, are dropped and the order is quoted again. Boxes on other labels
 * keep theirs. A one-box label keeps its rates, so QA can buy it again at once, as before.
 */
export async function rerateShared(tx: DbTx, labelId: string): Promise<void> {
  const boxes = await tx.shippingLabelPackage.findMany({
    where: { labelId },
    select: { packageId: true, package: { select: { orderId: true } } },
  });
  const orderId = boxes[0]?.package.orderId;
  if (boxes.length < 2 || !orderId) return;
  const packageIds = boxes.map((b) => b.packageId);
  await tx.shippingRate.deleteMany({
    where: {
      rateSet: { packages: { some: { packageId: { in: packageIds } } } },
    },
  });
  await refetch(tx, orderId, "REFRESH");
}

// Settling labels whose purchase outcome is unknown, and the sweep for jobs that died
// (SPEC-qa "Settling and voiding" and "The labels.purchase job").

/** How long a label may stay PURCHASING before the sweep looks at its order again. */
export const STALE_PURCHASE_MINUTES = 10;

/**
 * Releases a purchase whose outcome nobody could confirm: the user has checked the provider and
 * found no label, so the package (or the return) can be bought again. Only a `PURCHASING` label
 * marked `purchaseUnknown`; the reason is audited. A return's label needs `return.manage`.
 */
export async function markLabelNotBought(
  db: Db,
  actor: Actor,
  { labelId, reason }: MarkLabelNotBoughtInput,
  { now = new Date() }: QaOptions = {},
): Promise<QaResult> {
  if (!can(actor, "label.void") && !can(actor, "return.manage")) assertCan(actor, "label.void");
  return db.$transaction(async (tx) => {
    // An order's label by its own order column (SPEC-shipment-plans); a return's by its return.
    const found = await tx.shippingLabel.findUnique({
      where: { id: labelId },
      select: { orderId: true, return: { select: { orderId: true } } },
    });
    const orderId = found?.orderId ?? found?.return?.orderId;
    if (!orderId) throw notFound();
    assertCan(actor, found?.return ? "return.manage" : "label.void");
    const order = await lockOrder(tx, orderId);

    // Read after the lock: the job may have settled it meanwhile.
    const label = await tx.shippingLabel.findUniqueOrThrow({ where: { id: labelId } });
    if (label.status !== "PURCHASING" || label.error !== "errors.qa.purchaseUnknown") {
      throw new AppError("CONFLICT", "errors.qa.labelNotUnknown");
    }
    await tx.shippingLabel.update({
      where: { id: labelId },
      data: { status: "PURCHASE_FAILED", error: "errors.qa.settledManually" },
    });
    await recordAudit(tx, actor, {
      entityType: "ShippingLabel",
      entityId: labelId,
      action: "label.markNotBought",
      orderId,
      before: { status: label.status, error: label.error },
      after: { status: "PURCHASE_FAILED", reason },
      at: now,
    });
    await notifyOrderChanged(tx, { id: orderId, status: order.status });
    return qaResult(tx, orderId, { now });
  });
}

/**
 * `labels.reconcile`: queues a `labels.purchase` job for every order with a label left PURCHASING
 * for over ten minutes (a worker died mid-purchase), or bought but never stored. Labels waiting for a person are skipped, and
 * the per-order singleton key stops a second job while one is queued. Returns the orders queued.
 */
export async function reconcileLabels(
  db: Db,
  { now = new Date() }: { now?: Date } = {},
): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_PURCHASE_MINUTES * 60_000);
  const stale = await db.shippingLabel.findMany({
    where: {
      OR: [
        {
          status: "PURCHASING",
          createdAt: { lt: cutoff },
          // Labels waiting for a person are skipped.
          AND: [{ OR: [{ error: null }, { error: { not: "errors.qa.purchaseUnknown" } }] }],
        },
        // Bought, but the PDF never reached our storage: the job only has to copy it.
        { status: "ACTIVE", storageKey: null, purchasedAt: { lt: cutoff } },
      ],
      purchasedById: { not: null },
      orderId: { not: null },
    },
    select: { purchasedById: true, orderId: true },
    orderBy: { createdAt: "asc" },
  });
  const requesters = new Map<string, string>();
  for (const label of stale) {
    if (label.orderId && label.purchasedById) requesters.set(label.orderId, label.purchasedById);
  }
  // A queue's default policy doesn't dedupe by key, so look for a job still to run.
  const waiting = await db.$queryRawUnsafe<{ orderId: string }[]>(
    `SELECT data->>'orderId' AS "orderId" FROM ${JOBS_SCHEMA}.job
     WHERE name = $1 AND state IN ('created', 'retry', 'active')`,
    queues.labelsPurchase,
  );
  const busy = new Set(waiting.map((j) => j.orderId));
  let queued = 0;
  for (const [orderId, requestedById] of requesters) {
    if (busy.has(orderId)) continue;
    await db.$transaction((tx) =>
      enqueue(tx, queues.labelsPurchase, { orderId, requestedById }, { singletonKey: orderId }),
    );
    queued++;
  }
  return queued;
}
