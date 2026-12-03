import type { Db, DbTx, Order, Prisma } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { resolvableLineIds } from "../kits/resolvable";
import { type Actor, assertCan, can } from "../permissions";
import { bumpGroup } from "../sync/apply";
import { claimExpiryMinutes } from "../workflow/claims";
import { type LockedUnit, lockUnit } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { recomputePriorities } from "../workflow/priority-rules";
import { createInsertedLine, type InsertedItem } from "./evaluate";

// Inserts by hand (SPEC-inserts "Changing or removing an inserted line"): an Admin removes an
// inserted line nobody has worked, or adds one to a Pending order. A removed rule insert's decision
// becomes REMOVED, so neither a re-run nor the re-evaluation job adds it back. A hand-added line has
// no rule and no decision: it ignores caps and conditions.

export type RemoveInsertInput = {
  orderId: string;
  orderItemId: string;
  reason: string;
  expectedVersion: number;
};

export type AddInsertInput = {
  orderId: string;
  item: InsertedItem;
  /** 1–20 (the contract checks it). */
  quantity: number;
  /** Declared on customs per unit (per component unit for a kit), 0–10 000. */
  customsValueCents: number;
  reason: string;
  expectedVersion: number;
};

export type ManualInsertOptions = { now?: Date };

/** The inserted line's own row: never a kit insert's component, which goes with it. */
const insertedLineWhere = {
  soldAsId: null,
  OR: [{ insertRuleId: { not: null } }, { insertedById: { not: null } }],
} satisfies Prisma.OrderItemWhereInput;

export async function removeInsert(
  db: Db,
  actor: Actor,
  { orderId, orderItemId, reason, expectedVersion }: RemoveInsertInput,
  { now = new Date() }: ManualInsertOptions = {},
): Promise<Order> {
  assertCan(actor, "insert.manage");
  const reasonText = required(reason);
  return db.$transaction(async (tx) => {
    const unit = await lockCurrent(tx, orderId, expectedVersion);
    const line = await tx.orderItem.findFirst({
      where: { id: orderItemId, orderId, ...insertedLineWhere },
      select: {
        id: true,
        name: true,
        quantity: true,
        insertRuleId: true,
        insertRule: { select: { name: true } },
        components: { select: { name: true, quantity: true }, orderBy: { id: "asc" } },
      },
    });
    if (!line) throw notFound();
    if (!(await resolvableLineIds(tx, orderId, now)).has(line.id)) {
      throw new AppError("CONFLICT", "errors.inserts.lineStarted");
    }

    if (line.insertRuleId) {
      // Before the delete: the decision's CHECK allows a line only on ADDED.
      await tx.insertDecision.update({
        where: { orderId_ruleId: { orderId, ruleId: line.insertRuleId } },
        data: {
          outcome: "REMOVED",
          orderItemId: null,
          actorId: actor.userId,
          reason: reasonText,
        },
      });
    }
    await tx.orderItem.deleteMany({ where: { soldAsId: line.id } });
    await tx.orderItem.delete({ where: { id: line.id } });
    await recordAudit(tx, actor, {
      entityType: "OrderItem",
      entityId: line.id,
      orderId,
      action: "orderItem.insertRemove",
      before: {
        ruleId: line.insertRuleId,
        ruleName: line.insertRule?.name ?? null,
        name: line.name,
        quantity: line.quantity,
        components: line.components,
      },
      after: { reason: reasonText },
      at: now,
    });
    return changed(tx, unit, now);
  });
}

export async function addInsert(
  db: Db,
  actor: Actor,
  { orderId, item, quantity, customsValueCents, reason, expectedVersion }: AddInsertInput,
  { now = new Date() }: ManualInsertOptions = {},
): Promise<Order> {
  assertCan(actor, "insert.manage");
  const reasonText = required(reason);
  return db.$transaction(async (tx) => {
    const unit = await lockCurrent(tx, orderId, expectedVersion);
    if (unit.order.status !== "PENDING") {
      throw new AppError("CONFLICT", "errors.inserts.notPending");
    }
    await checkItem(tx, item);
    const line = await createInsertedLine(tx, orderId, item, {
      insertedById: actor.userId,
      quantity,
      insertCustomsValueCents: customsValueCents,
      insertReason: reasonText,
    });
    await recordAudit(tx, actor, {
      entityType: "OrderItem",
      entityId: line.id,
      orderId,
      action: "orderItem.insertAdd",
      after: {
        ruleId: null,
        ruleName: null,
        name: line.name,
        quantity,
        components: line.components.map((c) => ({ quantity: c.quantity, name: c.name ?? null })),
        customsValueCents,
        reason: reasonText,
      },
      at: now,
    });
    return changed(tx, unit, now);
  });
}

/**
 * The order's inserted lines `actor` may remove now (`resolvableLineIds`): none without
 * `insert.manage`.
 */
export async function removableInsertLineIds(
  db: DbTx,
  actor: Actor,
  orderId: string,
  now: Date,
): Promise<string[]> {
  if (!can(actor, "insert.manage")) return [];
  const resolvable = await resolvableLineIds(db, orderId, now);
  if (resolvable.size === 0) return [];
  const lines = await db.orderItem.findMany({
    where: { id: { in: [...resolvable] }, ...insertedLineWhere },
    select: { id: true },
  });
  return lines.map((l) => l.id);
}

function required(reason: string): string {
  const text = reason.trim();
  if (!text) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }
  return text;
}

async function lockCurrent(tx: DbTx, orderId: string, expectedVersion: number) {
  // Settings before the order lock, as the workflow does, so the two can't deadlock.
  await claimExpiryMinutes(tx);
  const unit = await lockUnit(tx, orderId);
  if (unit.order.version !== expectedVersion) {
    throw new AppError("CONFLICT", "errors.workflow.stale");
  }
  return unit;
}

const refused = (key: ErrorCode) => new AppError("BAD_REQUEST", key, { what: key });

/** The kit exists and is active; the product exists and the variation is one of its own. */
async function checkItem(tx: DbTx, item: InsertedItem) {
  if (item.kitId) {
    const kit = await tx.kit.findUnique({
      where: { id: item.kitId },
      select: { archivedAt: true },
    });
    if (!kit) throw refused("errors.inserts.itemNotFound");
    if (kit.archivedAt) throw refused("errors.inserts.kitArchived");
    return;
  }
  const ok = item.variationId
    ? (
        await tx.productVariation.findUnique({
          where: { id: item.variationId },
          select: { productId: true },
        })
      )?.productId === item.productId
    : (await tx.product.count({ where: { id: item.productId ?? "" } })) > 0;
  if (!ok) throw refused("errors.inserts.itemNotFound");
}

/** The order's lines changed under any open screen: make it stale, as a store edit does. */
async function changed(tx: DbTx, { order, group }: LockedUnit, now: Date): Promise<Order> {
  await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
  await bumpGroup(tx, group);
  await recomputePriorities(tx, { orderIds: [order.id], now });
  await notifyOrderChanged(tx, { id: order.id, status: order.status });
  return tx.order.findUniqueOrThrow({ where: { id: order.id } });
}
