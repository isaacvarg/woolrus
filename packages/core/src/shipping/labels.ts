import type {
  CheckableLabel,
  CheckLabelAtProviderInput,
  LabelProviderCheck,
  LabelVoidStep,
  RetryVoidInput,
  ShippedLabel,
  StuckLabels,
  WriteOffLabelInput,
} from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { shippingErrorFromCause } from "../adapters/shipping/errors";
import {
  type ProviderLabelStatus,
  type ShippingProvider,
  withTimeout,
} from "../adapters/shipping/provider";
import { createShippingProviders } from "../adapters/shipping/registry";
import { recordAudit } from "../audit";
import { packageOwner } from "../combine/queries";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan, can } from "../permissions";
import {
  assertActsOnLabels,
  labelActor,
  lockLabel,
  rerateShared,
  VOID_TIMEOUT_MS,
  type VoidLabelOptions,
  voidLabelStep,
} from "../qa/labels";
import type { QaOptions } from "../qa/queries";
import { liveLabelStatuses } from "../workflow/gates";
import { notifyOrderChanged } from "../workflow/notify";
import { boxesOf, byFirstBox, firstBox, labelBoxes } from "./label-links";

// Labels of a Completed order an admin may void or write off (SPEC-shipping "Void after ship"), and
// labels stuck in Ready because their void was rejected or never answered (SPEC-shipping
// "Repack (write-off)", SRS §7.1 #6). Retry asks the provider again; an admin who has checked
// with the carrier writes the label off, which releases the repack. Rows are never deleted.

const stuckStatuses = ["VOID_REJECTED", "VOID_REQUESTED"] as const;
/** Bought and not voided: what can be looked up at the provider. */
const checkableStatuses = ["ACTIVE", ...stuckStatuses] as const;
const isCheckable = (status: string) => (checkableStatuses as readonly string[]).includes(status);

/**
 * Repeats the void of one stuck label, for whoever may void it at its order's status; the provider's
 * answer is the new status.
 */
export async function retryVoid(
  db: Db,
  actor: Actor,
  { labelId }: RetryVoidInput,
  options: VoidLabelOptions = {},
): Promise<LabelVoidStep> {
  assertActsOnLabels(actor);
  const label = await db.shippingLabel.findUnique({
    where: { id: labelId },
    select: { status: true, voidReason: true },
  });
  if (!label) throw notFound();
  if (!stuckStatuses.includes(label.status as (typeof stuckStatuses)[number])) {
    throw new AppError("CONFLICT", "errors.shipping.labelNotStuck");
  }
  return voidLabelStep(db, actor, { labelId, reason: label.voidReason ?? "Retry" }, options);
}

/**
 * Releases a label the provider wouldn't void, for an admin who has checked it at the carrier (it
 * shipped, or the carrier bills it regardless). On a Completed order an `ACTIVE` label can be written
 * off too, when the provider can't confirm it. `WRITTEN_OFF` is not live; the row and its cost stay.
 * The returns screen writes off a return's stuck label here as well (SPEC-returns "Return labels").
 */
export async function writeOffLabel(
  db: Db,
  actor: Actor,
  { labelId, reason }: WriteOffLabelInput,
  { now = new Date() }: QaOptions = {},
): Promise<LabelVoidStep> {
  assertCan(actor, "label.writeOff");
  const why = reason.trim();
  if (!why) throw new AppError("BAD_REQUEST", "errors.validation");
  return db.$transaction(async (tx) => {
    const found = await tx.shippingLabel.findUnique({
      where: { id: labelId },
      select: { returnId: true },
    });
    const forReturn = found?.returnId != null;
    const { order, label } = await lockLabel(tx, actor, labelId, { forReturn });
    const orderId = order.id;
    const shipped = !forReturn && order.status === "COMPLETED" && label.status === "ACTIVE";
    if (!shipped && !stuckStatuses.includes(label.status as (typeof stuckStatuses)[number])) {
      throw new AppError("CONFLICT", "errors.shipping.labelNotStuck");
    }
    await tx.shippingLabel.update({
      where: { id: labelId },
      data: { status: "WRITTEN_OFF", error: null, errorReason: null },
    });
    await recordAudit(tx, actor, {
      entityType: "ShippingLabel",
      entityId: labelId,
      action: "label.writeOff",
      orderId,
      before: { status: label.status },
      after: { status: "WRITTEN_OFF", reason: why },
      at: now,
    });
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return { orderId, status: "WRITTEN_OFF" } as const;
  });
}

/** The label's status lookup at its provider, or null when the provider has none. */
function lookupFor(
  providers: ShippingProvider[],
  label: { provider: string; providerLabelId: string | null },
): (() => Promise<ProviderLabelStatus>) | null {
  const provider = providers.find((p) => p.id === label.provider);
  const id = label.providerLabelId;
  if (!provider?.capabilities.labelLookup || !provider.getLabelStatus || !id) return null;
  return provider.getLabelStatus.bind(provider, id);
}

/**
 * Asks the provider whether a live label was voided there, outside Woolrus (SPEC-shipping "Check at
 * provider"), for whoever may void it at its order's status. Voided → `VOIDED`; still active → only
 * audited; not found → refused, so an admin writes it off. A label already `VOIDED` is returned
 * without a call. No transaction is open during the call, and the label is read again after it.
 */
export async function checkLabelAtProvider(
  db: Db,
  actor: Actor,
  { labelId }: CheckLabelAtProviderInput,
  { now = new Date(), providers, adapters, timeoutMs = VOID_TIMEOUT_MS }: VoidLabelOptions = {},
): Promise<LabelProviderCheck> {
  assertActsOnLabels(actor);
  const { label } = await db.$transaction((tx) => lockLabel(tx, actor, labelId));
  if (label.status === "VOIDED") return { labelId, status: "VOIDED", providerStatus: "voided" };
  if (!isCheckable(label.status)) throw new AppError("CONFLICT", "errors.qa.labelNotVoidable");
  const lookup = lookupFor(providers ?? (await createShippingProviders(db, adapters)), label);
  if (!lookup) throw new AppError("CONFLICT", "errors.shipping.labelLookupUnsupported");

  let providerStatus: ProviderLabelStatus;
  try {
    providerStatus = await withTimeout(lookup(), timeoutMs);
  } catch (cause) {
    throw new AppError("BAD_REQUEST", shippingErrorFromCause("getLabelStatus", cause).messageKey);
  }
  if (providerStatus === "notFound") {
    throw new AppError("CONFLICT", "errors.shipping.labelNotAtProvider");
  }

  return db.$transaction(async (tx) => {
    const { order, label } = await lockLabel(tx, actor, labelId);
    // Voided or written off while the provider was answering: that stands.
    if (!isCheckable(label.status)) return { labelId, status: label.status, providerStatus };
    const voided = providerStatus === "voided";
    const status = voided ? "VOIDED" : label.status;
    if (voided) {
      const askedFor = label.status === "ACTIVE" ? null : label.voidReason;
      await tx.shippingLabel.update({
        where: { id: labelId },
        data: {
          status,
          voidedAt: now,
          voidedById: actor.userId,
          voidReason: askedFor ?? "Voided at provider",
          error: null,
          errorReason: null,
        },
      });
    }
    await recordAudit(tx, actor, {
      entityType: "ShippingLabel",
      entityId: labelId,
      action: voided ? "label.voidedAtProvider" : "label.checked",
      orderId: order.id,
      before: { status: label.status },
      after: { status, providerStatus },
      at: now,
    });
    if (voided) {
      if (order.status === "QA") await rerateShared(tx, labelId);
      await notifyOrderChanged(tx, { id: order.id, status: order.status });
    }
    return { labelId, status, providerStatus };
  });
}

/**
 * The order's labels the caller may check at their provider now: live, at a status where they may
 * act on labels, and bought from a provider with a lookup. Screens offer the check only on these.
 * Any order of a combined order answers with the lead's labels.
 */
export async function checkableLabels(
  db: Db,
  actor: Actor,
  { orderId }: { orderId: string },
  { providers, adapters }: Pick<VoidLabelOptions, "providers" | "adapters"> = {},
): Promise<CheckableLabel[]> {
  assertActsOnLabels(actor);
  const order = await db.order.findUnique({
    where: { id: await packageOwner(db, orderId) },
    select: {
      status: true,
      shippingLabels: {
        where: { status: { in: [...checkableStatuses] } },
        select: { id: true, provider: true, providerLabelId: true },
      },
    },
  });
  if (!order) throw notFound();
  if (!["QA", "READY", "COMPLETED"].includes(order.status)) return [];
  if (!order.shippingLabels.length || !can(actor, labelActor(order.status))) return [];
  const available = providers ?? (await createShippingProviders(db, adapters));
  return order.shippingLabels
    .filter((label) => lookupFor(available, label))
    .map(({ id, provider }) => ({ labelId: id, provider }));
}

/** The order's labels waiting for a retry or a write-off. */
export async function stuckLabels(
  db: Db,
  actor: Actor,
  { orderId }: { orderId: string },
): Promise<StuckLabels> {
  assertCan(actor, "order.repack");
  const labels = await db.shippingLabel.findMany({
    where: { status: { in: [...stuckStatuses] }, orderId },
    select: {
      id: true,
      status: true,
      error: true,
      voidReason: true,
      createdAt: true,
      ...labelBoxes,
    },
  });
  const items = byFirstBox(labels).map((l) => ({
    id: l.id,
    packageNumber: firstBox(l),
    status: l.status as StuckLabels["labels"][number]["status"],
    error: l.error,
    voidReason: l.voidReason,
  }));
  return { labels: items, canWriteOff: can(actor, "label.writeOff") };
}

/**
 * A Completed order's labels that are still live, for an admin to void or write off, each with the
 * carrier manifest it's on. One whose purchase was never confirmed (`PURCHASING`) is listed too, as
 * it holds the order the same, though neither works on it. Empty for an order in any other status.
 * Any order of a combined order answers with the lead's labels, as force status is refused for them
 * from any.
 */
export async function shippedLabels(
  db: Db,
  actor: Actor,
  { orderId }: { orderId: string },
): Promise<ShippedLabel[]> {
  assertCan(actor, "label.voidShipped");
  const labels = await db.shippingLabel.findMany({
    where: {
      orderId: await packageOwner(db, orderId),
      order: { status: "COMPLETED" },
      status: { in: [...liveLabelStatuses] },
    },
    select: {
      id: true,
      status: true,
      provider: true,
      carrierCode: true,
      serviceCode: true,
      trackingNumber: true,
      error: true,
      errorReason: true,
      createdAt: true,
      manifest: {
        select: {
          shipDate: true,
          carrier: { select: { label: true, providerNickname: true, name: true } },
        },
      },
      ...labelBoxes,
    },
  });
  return byFirstBox(labels).map(({ manifest, ...l }) => ({
    id: l.id,
    packageNumbers: boxesOf(l).map((b) => b.number),
    status: l.status as ShippedLabel["status"],
    provider: l.provider,
    carrierCode: l.carrierCode,
    serviceCode: l.serviceCode,
    trackingNumber: l.trackingNumber,
    error: l.error,
    errorReason: l.errorReason,
    manifest: manifest && {
      carrier: manifest.carrier.label ?? manifest.carrier.providerNickname ?? manifest.carrier.name,
      shipDate: manifest.shipDate.toISOString().slice(0, 10),
    },
  }));
}
