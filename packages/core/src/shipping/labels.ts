import type {
  LabelVoidStep,
  RetryVoidInput,
  ShippedLabel,
  StuckLabels,
  WriteOffLabelInput,
} from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan, can } from "../permissions";
import { assertActsOnLabels, lockLabel, type VoidLabelOptions, voidLabelStep } from "../qa/labels";
import type { QaOptions } from "../qa/queries";
import { notifyOrderChanged } from "../workflow/notify";
import { boxesOf, byFirstBox, firstBox, labelBoxes } from "./label-links";

// Labels of a Completed order an admin may void or write off (SPEC-shipping "Void after ship"), and
// labels stuck in Ready because their void was rejected or never answered (SPEC-shipping
// "Repack (write-off)", SRS §7.1 #6). Retry asks the provider again; an admin who has checked
// with the carrier writes the label off, which releases the repack. Rows are never deleted.

const stuckStatuses = ["VOID_REJECTED", "VOID_REQUESTED"] as const;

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
 * carrier manifest it's on. Empty for an order in any other status.
 */
export async function shippedLabels(
  db: Db,
  actor: Actor,
  { orderId }: { orderId: string },
): Promise<ShippedLabel[]> {
  assertCan(actor, "label.voidShipped");
  const labels = await db.shippingLabel.findMany({
    where: {
      orderId,
      order: { status: "COMPLETED" },
      status: { in: ["ACTIVE", ...stuckStatuses] },
    },
    select: {
      id: true,
      status: true,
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
