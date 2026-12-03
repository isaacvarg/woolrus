import {
  type ItemVoidView,
  type ResolveVoidsInput,
  type ResolveVoidsResult,
  type UndoVoidInput,
  VOID_NOTES_MAX,
  VOID_REASON_MAX,
  type VoidItemInput,
  type VoidResult,
} from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import { type OrderScopedAction, recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { assertNotSoldAsLine } from "../kits/lines";
import { lotsAfterUnpacking } from "../lumexia/lot-store";
import { invalidate } from "../packing/service";
import { type Actor, assertCan } from "../permissions";
import { reconcilePick } from "../picking/service";
import { claimExpiryMinutes, touchClaim } from "../workflow/claims";
import { liveLabelStatuses } from "../workflow/gates";
import { type LockedOrder, lockOrder, lockOrders } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { displayName, nameFields } from "../workflow/people";
import { recomputePriorities } from "../workflow/priority-rules";
import { stageFor } from "./stage";

// Item voids (SPEC-exceptions "Void rules"). A void is a correction to the order, not stage work:
// no claim is needed and Order.version is not bumped (the status didn't change), so a void never
// makes someone else's screen stale. The order row lock serialises it with transitions, packing
// and other voids.

export type VoidOptions = { now?: Date };

export const voidInclude = {
  orderItem: { select: { name: true, sku: true } },
  voidedBy: { select: nameFields },
  undoneBy: { select: nameFields },
  resolvedBy: { select: nameFields },
} as const satisfies Prisma.ItemVoidInclude;

type VoidRow = Prisma.ItemVoidGetPayload<{ include: typeof voidInclude }>;

const person = (user: { name: string; email: string } | null) =>
  user ? { name: displayName(user) } : null;

export function toVoidView(row: VoidRow): ItemVoidView {
  return {
    id: row.id,
    orderId: row.orderId,
    orderItemId: row.orderItemId,
    lineName: row.orderItem.name,
    sku: row.orderItem.sku,
    quantity: row.quantity,
    reason: row.reason,
    stage: row.stage,
    voidedBy: person(row.voidedBy),
    voidedAt: row.voidedAt,
    undoneAt: row.undoneAt,
    undoneBy: person(row.undoneBy),
    resolvedAt: row.resolvedAt,
    resolution: row.resolution,
    resolutionNotes: row.resolutionNotes,
    resolvedBy: person(row.resolvedBy),
  };
}

/** Quantity minus the line's voids that aren't undone, never below 0. */
async function activeQuantityOf(tx: DbTx, orderItemId: string): Promise<number> {
  const [item, voided] = await Promise.all([
    tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId }, select: { quantity: true } }),
    tx.itemVoid.aggregate({ where: { orderItemId, undoneAt: null }, _sum: { quantity: true } }),
  ]);
  return Math.max(item.quantity - (voided._sum.quantity ?? 0), 0);
}

/**
 * Takes the units a line has in packages beyond its active quantity out of them, highest package
 * number first, and invalidates each package it touched (weight kept and flagged, rates gone, QA
 * cleared). A package left empty stays: the packer decides. Undo never puts units back.
 */
async function unpackExcess(tx: DbTx, orderItemId: string) {
  const active = await activeQuantityOf(tx, orderItemId);
  const held = await tx.packageItem.findMany({
    where: { orderItemId },
    orderBy: { package: { number: "desc" } },
    select: { id: true, packageId: true, quantity: true },
  });
  let excess = held.reduce((n, h) => n + h.quantity, 0) - active;
  for (const h of held) {
    if (excess <= 0) break;
    const take = Math.min(h.quantity, excess);
    // A deleted box line takes its lots with it (cascade); one that shrinks gives the units back
    // from its lots too, so they still add up to it (SPEC-lumexia split rule).
    if (take === h.quantity) await tx.packageItem.delete({ where: { id: h.id } });
    else {
      await tx.packageItem.update({
        where: { id: h.id },
        data: {
          quantity: h.quantity - take,
          qaVerifiedQuantity: 0,
          qaVerifiedAt: null,
          qaVerifiedById: null,
        },
      });
      await lotsAfterUnpacking(tx, h.id, take);
    }
    await invalidate(tx, h.packageId, true);
    excess -= take;
  }
}

/** The order must be open and carry no label that exists or may exist at the carrier. */
async function assertVoidable(tx: DbTx, order: LockedOrder) {
  if (order.status === "COMPLETED" || order.status === "CANCELLED") {
    throw new AppError("CONFLICT", "errors.voids.orderClosed");
  }
  const labels = await tx.shippingLabel.count({
    where: { package: { orderId: order.id }, status: { in: [...liveLabelStatuses] } },
  });
  if (labels > 0) throw new AppError("CONFLICT", "errors.voids.liveLabels");
}

/** What a void or an undo ends with: the side effects other modules rely on, the record and the notify. */
async function finish(
  tx: DbTx,
  actor: Actor,
  order: LockedOrder,
  orderItemId: string,
  {
    action,
    voidId,
    before,
    after,
  }: {
    action: OrderScopedAction<"ItemVoid">;
    voidId: string;
    before: Prisma.InputJsonValue;
    after: Prisma.InputJsonValue;
  },
  now: Date,
): Promise<VoidResult> {
  await reconcilePick(tx, orderItemId);
  // A voided Rush Order line stops making the order Urgent, and an undo brings it back.
  await recomputePriorities(tx, { orderIds: [order.id], now });
  await recordAudit(tx, actor, {
    entityType: "ItemVoid",
    entityId: voidId,
    orderId: order.id,
    action,
    before,
    after,
    at: now,
  });
  await touchClaim(tx, actor, order.id, { now });
  await notifyOrderChanged(tx, { id: order.id, status: order.status });

  const [row, item, packed] = await Promise.all([
    tx.itemVoid.findUniqueOrThrow({ where: { id: voidId }, include: voidInclude }),
    tx.orderItem.findUniqueOrThrow({
      where: { id: orderItemId },
      select: { id: true, quantity: true, pickStatus: true },
    }),
    tx.packageItem.aggregate({ where: { orderItemId }, _sum: { quantity: true } }),
  ]);
  return {
    line: {
      id: item.id,
      quantity: item.quantity,
      activeQuantity: await activeQuantityOf(tx, orderItemId),
      pickStatus: item.pickStatus,
      packedQuantity: packed._sum.quantity ?? 0,
    },
    void: toVoidView(row),
  };
}

const invalid = (field: string, key: "errors.field.required" | "errors.field.tooBig") =>
  new AppError("BAD_REQUEST", "errors.validation", { [field]: key });

/** Voids `quantity` units of a line, with a reason (FR-VOID-01, 02, 06). */
export async function voidItem(
  db: Db,
  actor: Actor,
  { orderId, orderItemId, quantity, reason }: VoidItemInput,
  { now = new Date() }: VoidOptions = {},
): Promise<VoidResult> {
  assertCan(actor, "void.create");
  const text = reason.trim();
  if (!text) throw invalid("reason", "errors.field.required");
  if (text.length > VOID_REASON_MAX) throw invalid("reason", "errors.field.tooBig");

  return db.$transaction(async (tx) => {
    // Settings before the order lock: the lock order workflow uses everywhere.
    await claimExpiryMinutes(tx);
    const order = await lockOrder(tx, orderId);
    await assertVoidable(tx, order);
    // Read after the lock, so two voids of a line's last units can't both pass the check.
    const line = await tx.orderItem.findFirst({
      where: { id: orderItemId, orderId },
      select: { id: true, kitId: true },
    });
    if (!line) throw notFound();
    assertNotSoldAsLine(line);

    const active = await activeQuantityOf(tx, orderItemId);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > active) {
      throw new AppError("CONFLICT", "errors.voids.quantity", undefined, { params: { active } });
    }
    const created = await tx.itemVoid.create({
      data: {
        orderId,
        orderItemId,
        quantity,
        reason: text,
        stage: stageFor(order),
        voidedById: actor.userId,
        voidedAt: now,
      },
    });
    await unpackExcess(tx, orderItemId);
    return finish(
      tx,
      actor,
      order,
      orderItemId,
      {
        action: "void.create",
        voidId: created.id,
        before: { orderItemId, activeQuantity: active },
        after: { orderItemId, quantity, reason: text, activeQuantity: active - quantity },
      },
      now,
    );
  });
}

/** Undoes a void nobody has dealt with in the store yet (FR-VOID-03). */
export async function undoVoid(
  db: Db,
  actor: Actor,
  { voidId }: UndoVoidInput,
  { now = new Date() }: VoidOptions = {},
): Promise<VoidResult> {
  assertCan(actor, "void.create");
  return db.$transaction(async (tx) => {
    const ref = await tx.itemVoid.findUnique({
      where: { id: voidId },
      select: { orderId: true },
    });
    if (!ref) throw notFound();
    await claimExpiryMinutes(tx);
    const order = await lockOrder(tx, ref.orderId);
    // Read after the lock: a racing undo or resolve has finished by now.
    const current = await tx.itemVoid.findUnique({ where: { id: voidId } });
    if (!current) throw notFound();
    if (current.resolvedAt) throw new AppError("CONFLICT", "errors.voids.alreadyResolved");
    if (current.undoneAt) throw new AppError("CONFLICT", "errors.voids.alreadyUndone");
    await assertVoidable(tx, order);

    const active = await activeQuantityOf(tx, current.orderItemId);
    await tx.itemVoid.update({
      where: { id: voidId },
      data: { undoneAt: now, undoneById: actor.userId },
    });
    return finish(
      tx,
      actor,
      order,
      current.orderItemId,
      {
        action: "void.undo",
        voidId,
        before: { orderItemId: current.orderItemId, undoneAt: null, activeQuantity: active },
        after: {
          orderItemId: current.orderItemId,
          undoneAt: now.toISOString(),
          activeQuantity: active + current.quantity,
        },
      },
      now,
    );
  });
}

/**
 * Records that an admin dealt with voids in the store by hand (FR-VOID-04). Nothing is sent to
 * WooCommerce, so `wooRefundId` stays null. Completed orders resolve too. All or nothing: every
 * void must be open and unresolved, or none changes.
 */
export async function resolveVoids(
  db: Db,
  actor: Actor,
  { voidIds, resolution, notes }: ResolveVoidsInput,
  { now = new Date() }: VoidOptions = {},
): Promise<ResolveVoidsResult> {
  assertCan(actor, "void.resolve");
  const text = notes.trim();
  if (!text) throw invalid("notes", "errors.field.required");
  if (text.length > VOID_NOTES_MAX) throw invalid("notes", "errors.field.tooBig");
  const ids = [...new Set(voidIds)];

  return db.$transaction(async (tx) => {
    const refs = await tx.itemVoid.findMany({
      where: { id: { in: ids } },
      select: { orderId: true },
    });
    if (refs.length !== ids.length) throw notFound();
    await claimExpiryMinutes(tx);
    // Id order, so two resolves over the same orders can't deadlock; also serialises with undo.
    const orders = await lockOrders(tx, [...new Set(refs.map((r) => r.orderId))]);
    // Read after the locks: a racing undo or resolve has finished by now.
    const voids = await tx.itemVoid.findMany({ where: { id: { in: ids } } });
    for (const v of voids) {
      if (v.resolvedAt) throw new AppError("CONFLICT", "errors.voids.alreadyResolved");
      if (v.undoneAt) throw new AppError("CONFLICT", "errors.voids.alreadyUndone");
    }
    await tx.itemVoid.updateMany({
      where: { id: { in: ids } },
      data: { resolution, resolutionNotes: text, resolvedById: actor.userId, resolvedAt: now },
    });
    for (const v of voids) {
      await recordAudit(tx, actor, {
        entityType: "ItemVoid",
        entityId: v.id,
        orderId: v.orderId,
        action: "void.resolve",
        before: { resolvedAt: null },
        after: {
          orderItemId: v.orderItemId,
          resolution,
          resolutionNotes: text,
          resolvedAt: now.toISOString(),
        },
        at: now,
      });
    }
    for (const order of orders)
      await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return { resolved: voids.length };
  });
}
