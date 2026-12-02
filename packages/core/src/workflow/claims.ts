import { CLAIM_MANY_MAX } from "@woolrus/contracts";
import type { Db, DbTx, Order, WorkflowStatus } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { recordAudit } from "../audit";
import { unitOrders } from "../combine/queries";
import { AppError, type AppErrorKind, forbidden, notFound, type OrderFailure } from "../errors";
import { type Actor, assertCan, can, type Permission } from "../permissions";
import { loadSettings } from "../settings/service";
import { assertWorksInAll, hasZoneAccess } from "../zones/access";
import { type LockedOrder, type LockedUnit, lockOrders, lockUnit } from "./lock";
import { notifyOrderChanged } from "./notify";
import { holderName } from "./people";

// A claim is Order.claimedById + claimedAt (SPEC-workflow "Claims"). Expiry is lazy: a claim older
// than Settings.claimExpiryMinutes reads as absent, and nothing clears it. Claims bump the version
// and are audited, but write no stage event: the status doesn't change.

export type ClaimOptions = { now?: Date };
export type ClaimInput = { orderId: string; expectedVersion: number };

/** Who may claim an order, by its status. Other statuses can't be claimed. */
export const claimPermission: Partial<Record<WorkflowStatus, Permission>> = {
  PENDING: "order.pick",
  PICKING: "order.pick",
  PACKING: "order.pack",
  QA: "order.qa",
};

/** Someone who can't claim in any stage is refused before the order is read, so they learn nothing about it. */
function assertMayClaim(actor: Actor): void {
  // The system actor has no user to hold a claim.
  if (actor.userId === null) throw forbidden();
  if (!Object.values(claimPermission).some((permission) => can(actor, permission)))
    throw forbidden();
}

/** Whether `actor` is the claim's holder. Never true for the system actor, even on an unclaimed order. */
export function holdsClaim(actor: Actor, claimedById: string | null): boolean {
  return actor.userId !== null && claimedById === actor.userId;
}

export async function claimExpiryMinutes(tx: DbTx): Promise<number> {
  return (await loadSettings(tx)).claimExpiryMinutes;
}

export function isClaimLive(
  order: { claimedById: string | null; claimedAt: Date | null },
  expiryMinutes: number,
  now: Date,
): boolean {
  return (
    order.claimedById !== null &&
    order.claimedAt !== null &&
    order.claimedAt.getTime() + expiryMinutes * 60_000 > now.getTime()
  );
}

type Refusal = {
  kind: AppErrorKind;
  messageKey: ErrorCode;
  params: Record<string, string | number>;
};

async function refusalFor(
  tx: DbTx,
  actor: Actor,
  order: LockedOrder,
  expectedVersion: number,
  { live, takeOver }: { live: boolean; takeOver: boolean },
): Promise<Refusal | null> {
  const permission = claimPermission[order.status];
  if (!permission)
    return { kind: "CONFLICT", messageKey: "errors.workflow.notClaimable", params: {} };
  if (!can(actor, permission) || !(await hasZoneAccess(tx, actor, order.zoneId)))
    return { kind: "FORBIDDEN", messageKey: "errors.forbidden", params: {} };
  if (order.version !== expectedVersion) {
    return { kind: "CONFLICT", messageKey: "errors.workflow.stale", params: {} };
  }
  if (live && !takeOver && !holdsClaim(actor, order.claimedById)) {
    return {
      kind: "CONFLICT",
      messageKey: "errors.workflow.claimedByOther",
      params: { name: await holderName(tx, order.claimedById) },
    };
  }
  return null;
}

/** Writes a claim on an order already locked in `tx`: version bump, audit and notify. Callers check first. */
export async function writeClaim(
  tx: DbTx,
  actor: Actor,
  order: LockedOrder,
  { action, live, now }: { action: "order.claim" | "order.takeOver"; live: boolean; now: Date },
): Promise<Order> {
  // Every claim, whoever checked first: work in a zone needs access to it (SPEC-zones "Zone access").
  if (!(await hasZoneAccess(tx, actor, order.zoneId))) throw forbidden();
  const updated = await tx.order.update({
    where: { id: order.id },
    data: { claimedById: actor.userId, claimedAt: now, version: { increment: 1 } },
  });
  await recordAudit(tx, actor, {
    entityType: "Order",
    entityId: order.id,
    orderId: order.id,
    action,
    before: { claimedById: live ? order.claimedById : null, version: order.version },
    after: { claimedById: actor.userId, version: updated.version },
    at: now,
  });
  await notifyOrderChanged(tx, { id: order.id, status: order.status });
  return updated;
}

/**
 * Writes a claim on every order of a locked unit (SPEC-combined-orders: a combined order is claimed
 * as one, so every claim check holds wherever one is read). Returns the order asked for.
 */
export async function claimUnit(
  tx: DbTx,
  actor: Actor,
  unit: LockedUnit,
  options: { action: "order.claim" | "order.takeOver"; live: boolean; now: Date },
): Promise<Order> {
  let claimed: Order | undefined;
  for (const member of unit.members) {
    const updated = await writeClaim(tx, actor, member, options);
    if (member.id === unit.order.id) claimed = updated;
  }
  return claimed ?? missing();
}

function missing(): never {
  throw notFound();
}

async function claimOne(
  db: Db,
  actor: Actor,
  { orderId, expectedVersion }: ClaimInput,
  { now, takeOver }: { now: Date; takeOver: boolean },
): Promise<Order> {
  assertMayClaim(actor);
  return db.$transaction(async (tx) => {
    const expiry = await claimExpiryMinutes(tx);
    const unit = await lockUnit(tx, orderId);
    const live = isClaimLive(unit.order, expiry, now);
    const refusal = await refusalFor(tx, actor, unit.order, expectedVersion, { live, takeOver });
    if (refusal)
      throw new AppError(refusal.kind, refusal.messageKey, undefined, { params: refusal.params });
    return claimUnit(tx, actor, unit, {
      action: takeOver ? "order.takeOver" : "order.claim",
      live,
      now,
    });
  });
}

/** Claims an order for the actor. Fails with the holder's name if someone else has a live claim. */
export async function claim(
  db: Db,
  actor: Actor,
  input: ClaimInput,
  { now = new Date() }: ClaimOptions = {},
) {
  return claimOne(db, actor, input, { now, takeOver: false });
}

/** Claims an order over someone else's live claim; the UI confirms first, naming the holder. */
export async function takeOver(
  db: Db,
  actor: Actor,
  { confirm, ...input }: ClaimInput & { confirm: boolean },
  { now = new Date() }: ClaimOptions = {},
) {
  if (confirm !== true) throw new AppError("BAD_REQUEST", "errors.workflow.takeOverConfirm");
  return claimOne(db, actor, input, { now, takeOver: true });
}

/** All or nothing: claims every order, or none and reports why each refused one failed. */
export async function claimMany(
  db: Db,
  actor: Actor,
  { orders }: { orders: readonly { id: string; expectedVersion: number }[] },
  { now = new Date() }: ClaimOptions = {},
): Promise<Order[]> {
  assertMayClaim(actor);
  const ids = orders.map((o) => o.id);
  if (orders.length === 0 || orders.length > CLAIM_MANY_MAX || new Set(ids).size !== ids.length) {
    throw new AppError("BAD_REQUEST", "errors.validation", { orders: "errors.field.invalid" });
  }

  return db.$transaction(async (tx) => {
    const expiry = await claimExpiryMinutes(tx);
    // A combined order is claimed whole: its members are locked with the rest, in one id order.
    const units = new Map<string, string[]>();
    for (const id of ids) units.set(id, (await unitOrders(tx, id)).orderIds);
    const allIds = [...new Set([...units.values()].flat())];
    const locked = new Map((await lockOrders(tx, allIds)).map((o) => [o.id, o]));
    // A group that changed between the read and the lock: the screen is stale.
    for (const [id, memberIds] of units) {
      const groupId = locked.get(id)?.groupId ?? null;
      if (memberIds.some((m) => (locked.get(m)?.groupId ?? null) !== groupId)) {
        throw new AppError("CONFLICT", "errors.workflow.stale");
      }
      const now = await unitOrders(tx, id);
      if (now.orderIds.length !== memberIds.length) {
        throw new AppError("CONFLICT", "errors.workflow.stale");
      }
    }

    // A zone the actor doesn't work in refuses the lot as FORBIDDEN, not as a per-order conflict.
    await assertWorksInAll(
      tx,
      actor,
      [...locked.values()].map((o) => o.zoneId),
    );

    const failures: OrderFailure[] = [];
    for (const { id, expectedVersion } of orders) {
      const order = locked.get(id);
      const refusal = order
        ? await refusalFor(tx, actor, order, expectedVersion, {
            live: isClaimLive(order, expiry, now),
            takeOver: false,
          })
        : { messageKey: "errors.notFound" as const, params: {} };
      if (refusal)
        failures.push({ orderId: id, messageKey: refusal.messageKey, params: refusal.params });
    }
    if (failures.length > 0) {
      throw new AppError("CONFLICT", "errors.workflow.claimManyFailed", undefined, { failures });
    }

    const claimed: Order[] = [];
    const written = new Set<string>();
    for (const { id } of orders) {
      const order = locked.get(id) as LockedOrder;
      const live = isClaimLive(order, expiry, now);
      for (const memberId of units.get(id) ?? [id]) {
        if (written.has(memberId)) continue;
        written.add(memberId);
        const member = locked.get(memberId) as LockedOrder;
        const updated = await writeClaim(tx, actor, member, { action: "order.claim", live, now });
        if (memberId === id) claimed.push(updated);
      }
    }
    return claimed;
  });
}

/** Gives up a claim: the holder or an Admin. Without a live claim there is nothing to release. */
export async function release(
  db: Db,
  actor: Actor,
  { orderId }: { orderId: string },
  { now = new Date() }: ClaimOptions = {},
): Promise<Order> {
  // Releasing returns the order, so it needs at least what reading it needs.
  assertCan(actor, "order.read");
  return db.$transaction(async (tx) => {
    const expiry = await claimExpiryMinutes(tx);
    // A combined order is released whole, as it was claimed.
    const { order, members } = await lockUnit(tx, orderId);
    if (!isClaimLive(order, expiry, now))
      return tx.order.findUniqueOrThrow({ where: { id: orderId } });
    if (!holdsClaim(actor, order.claimedById) && !actor.roles.includes("ADMIN")) throw forbidden();

    let released: Order | undefined;
    for (const member of members) {
      const updated = await tx.order.update({
        where: { id: member.id },
        data: { claimedById: null, claimedAt: null, version: { increment: 1 } },
      });
      if (member.id === orderId) released = updated;
      await recordAudit(tx, actor, {
        entityType: "Order",
        entityId: member.id,
        orderId: member.id,
        action: "order.release",
        before: { claimedById: member.claimedById, version: member.version },
        after: { claimedById: null, version: updated.version },
        at: now,
      });
      await notifyOrderChanged(tx, { id: member.id, status: member.status });
    }
    return released ?? missing();
  });
}

/**
 * Keeps the actor's live claim from expiring while they work (picking, packing…). No version bump
 * and no audit: activity isn't a change anyone else needs to reload for. False if they don't hold it.
 */
export async function touchClaim(
  tx: DbTx,
  actor: Actor,
  orderId: string,
  { now = new Date() }: ClaimOptions = {},
): Promise<boolean> {
  if (actor.userId === null) return false;
  const cutoff = new Date(now.getTime() - (await claimExpiryMinutes(tx)) * 60_000);
  // Every member of a combined order, as they were claimed together.
  const { orderIds } = await unitOrders(tx, orderId);
  const { count } = await tx.order.updateMany({
    where: { id: { in: orderIds }, claimedById: actor.userId, claimedAt: { gt: cutoff } },
    data: { claimedAt: now },
  });
  return count > 0;
}
