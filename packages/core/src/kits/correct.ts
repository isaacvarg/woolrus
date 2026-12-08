import type { Db, DbTx, Order, Prisma } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan, can } from "../permissions";
import { bumpGroup } from "../sync/apply";
import { claimExpiryMinutes } from "../workflow/claims";
import { type LockedUnit, lockUnit } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { recomputePriorities } from "../workflow/priority-rules";
import { resolvableLineIds } from "./resolvable";
import {
  buildComponents,
  componentQuantity,
  componentsFor,
  kitSelect,
  resolveLines,
  storeLineSelect,
} from "./resolve";

// Per-order correction (SPEC-kits "Per-order correction (`kits/correct.ts`)"): before a store line
// is worked, an Admin picks its kit, or none (**Ship as sold**), with a reason. The line is then
// `MANUAL`, which `resolveLines` (and so the re-resolution job) never touches. **Reset to
// automatic** clears that and resolves the line as at import.

export type SetLineKitInput = {
  orderId: string;
  orderItemId: string;
  /** null: **Ship as sold**. */
  kitId: string | null;
  reason: string;
  expectedVersion: number;
};

export type ResetLineKitInput = { orderId: string; orderItemId: string; expectedVersion: number };

export type CorrectOptions = { now?: Date };

export async function setLineKit(
  db: Db,
  actor: Actor,
  { orderId, orderItemId, kitId, reason, expectedVersion }: SetLineKitInput,
  { now = new Date() }: CorrectOptions = {},
): Promise<Order> {
  assertCan(actor, "kit.manage");
  const reasonText = reason.trim();
  if (!reasonText) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }
  return db.$transaction(async (tx) => {
    const { unit, line } = await lockLine(tx, orderId, orderItemId, expectedVersion, now);
    const kit = kitId
      ? await tx.kit.findUnique({
          where: { id: kitId },
          select: { ...kitSelect, archivedAt: true },
        })
      : null;
    if (kitId && !kit) throw notFound();
    if (kit?.archivedAt) throw new AppError("CONFLICT", "errors.kits.archived");

    const before = await describeLine(tx, line);
    if (kit) {
      await buildComponents(tx, orderId, line, kit);
    } else {
      await tx.orderItem.deleteMany({ where: { soldAsId: line.id } });
    }
    await tx.orderItem.update({
      where: { id: line.id },
      data: { kitId: kit?.id ?? null, kitVersion: kit?.version ?? null, kitResolution: "MANUAL" },
    });
    await recordAudit(tx, actor, {
      entityType: "OrderItem",
      entityId: line.id,
      orderId,
      action: "orderItem.kitChange",
      before: before as Prisma.InputJsonValue,
      after: {
        kitId: kit?.id ?? null,
        kitName: kit?.name ?? null,
        kitVersion: kit?.version ?? null,
        resolution: "MANUAL",
        quantity: line.quantity,
        components: kit ? componentsFor(line, kit) : [],
        reason: reasonText,
      } as Prisma.InputJsonValue,
      at: now,
    });
    return changed(tx, unit, now);
  });
}

export async function resetLineKit(
  db: Db,
  actor: Actor,
  { orderId, orderItemId, expectedVersion }: ResetLineKitInput,
  { now = new Date() }: CorrectOptions = {},
): Promise<Order> {
  assertCan(actor, "kit.manage");
  return db.$transaction(async (tx) => {
    const { unit, line } = await lockLine(tx, orderId, orderItemId, expectedVersion, now);
    const before = await describeLine(tx, line);
    // Back to the kit rules: with `MANUAL` gone, `resolveLines` builds the matching kit's
    // components (`AUTO`), or makes it a plain line when none matches.
    await tx.orderItem.update({ where: { id: line.id }, data: { kitResolution: null } });
    await resolveLines(tx, orderId, { lineIds: [line.id], now });
    const resolved = await tx.orderItem.findUniqueOrThrow({
      where: { id: line.id },
      select: {
        kitId: true,
        kitVersion: true,
        kitResolution: true,
        kit: { select: { name: true } },
      },
    });
    await recordAudit(tx, actor, {
      entityType: "OrderItem",
      entityId: line.id,
      orderId,
      action: "orderItem.kitChange",
      before: before as Prisma.InputJsonValue,
      after: {
        kitId: resolved.kitId,
        kitName: resolved.kit?.name ?? null,
        kitVersion: resolved.kitVersion,
        // AUTO when a kit matched, null when the line went back to a plain line.
        resolution: resolved.kitResolution,
      },
      at: now,
    });
    return changed(tx, unit, now);
  });
}

/**
 * Locks the line's unit and checks the line may change: the caller saw the current version, it's
 * one of the order's store lines, and neither it nor its components were worked
 * (`resolvableLineIds`).
 */
async function lockLine(
  tx: DbTx,
  orderId: string,
  orderItemId: string,
  expectedVersion: number,
  now: Date,
) {
  // Settings before the order lock, as the workflow does, so the two can't deadlock.
  await claimExpiryMinutes(tx);
  const unit = await lockUnit(tx, orderId);
  if (unit.order.version !== expectedVersion) {
    throw new AppError("CONFLICT", "errors.workflow.stale");
  }
  const line = await tx.orderItem.findFirst({
    where: { id: orderItemId, orderId, wooLineItemId: { not: null } },
    select: storeLineSelect,
  });
  if (!line) throw notFound();
  if (!(await resolvableLineIds(tx, orderId, now)).has(line.id)) {
    throw new AppError("CONFLICT", "errors.kits.lineStarted");
  }
  return { unit, line };
}

/** The line's resolution before the change, for the audit row. */
async function describeLine(
  tx: DbTx,
  line: {
    kitId: string | null;
    kitVersion: number | null;
    kitResolution: string | null;
    components: Parameters<typeof componentQuantity>[0][];
  },
) {
  const kit = line.kitId
    ? await tx.kit.findUnique({ where: { id: line.kitId }, select: { name: true } })
    : null;
  return {
    kitId: line.kitId,
    kitName: kit?.name ?? null,
    kitVersion: line.kitVersion,
    resolution: line.kitResolution,
    components: line.components.map(componentQuantity),
  };
}

/** The order's lines changed under any open screen: make it stale, as a store edit does. */
async function changed(tx: DbTx, { order, group }: LockedUnit, now: Date): Promise<Order> {
  await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
  await bumpGroup(tx, group);
  await recomputePriorities(tx, { orderIds: [order.id], now });
  await notifyOrderChanged(tx, { id: order.id, status: order.status });
  return tx.order.findUniqueOrThrow({ where: { id: order.id } });
}

/** The store lines `actor` may correct now: none without `kit.manage`. */
export async function kitCorrectableLineIds(
  db: DbTx,
  actor: Actor,
  orderId: string,
  now: Date,
): Promise<string[]> {
  if (!can(actor, "kit.manage")) return [];
  const resolvable = await resolvableLineIds(db, orderId, now);
  if (resolvable.size === 0) return [];
  // Inserted lines are resolvable too, but they're removed (SPEC-inserts), never corrected.
  const lines = await db.orderItem.findMany({
    where: { id: { in: [...resolvable] }, wooLineItemId: { not: null } },
    select: { id: true },
  });
  return lines.map((l) => l.id);
}
