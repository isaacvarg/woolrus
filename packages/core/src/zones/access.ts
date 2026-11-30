import type { DbTx, Zone } from "@woolrus/db";
import { forbidden, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { defaultZone } from "./service";

// Zone access (SPEC-zones "Zone access"): the zones a user works in are their `UserZone` rows.
// Admins, and the system actors, implicitly have every zone. Access gates a zone's queues, counts,
// "Next order" and starting or claiming stage work; reading an order (the order page, All Orders,
// search) does not need it.

/** Admins and system actors work in every zone without rows. */
function hasEveryZone(actor: Actor): boolean {
  return actor.userId === null || actor.roles.includes("ADMIN");
}

/** Whether the actor works in the zone. */
export async function hasZoneAccess(tx: DbTx, actor: Actor, zoneId: string): Promise<boolean> {
  if (hasEveryZone(actor)) return true;
  const row = await tx.userZone.findUnique({
    where: { userId_zoneId: { userId: actor.userId as string, zoneId } },
    select: { zoneId: true },
  });
  return row !== null;
}

/**
 * Refuses the lot as FORBIDDEN when any of the zones is one the actor doesn't work in: starting
 * work on several orders at once (claim many, pick together) is all or nothing on access.
 */
export async function assertWorksInAll(
  tx: DbTx,
  actor: Actor,
  zoneIds: Iterable<string>,
): Promise<void> {
  for (const zoneId of new Set(zoneIds)) {
    if (!(await hasZoneAccess(tx, actor, zoneId))) throw forbidden();
  }
}

/** Whether a user (a claim's holder, say) works in the zone: an Admin always does. */
export async function userWorksIn(tx: DbTx, userId: string, zoneId: string): Promise<boolean> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { roles: true, zones: { where: { zoneId }, select: { zoneId: true } } },
  });
  return user !== null && (user.roles.includes("ADMIN") || user.zones.length > 0);
}

/**
 * Refuses a zone the actor doesn't work in with FORBIDDEN, and an unknown zone with NOT_FOUND
 * (only to those who could see it: anyone else gets FORBIDDEN, so ids learn nothing).
 */
export async function assertZoneAccess(tx: DbTx, actor: Actor, zoneId: string): Promise<Zone> {
  if (!(await hasZoneAccess(tx, actor, zoneId))) throw forbidden();
  const zone = await tx.zone.findUnique({ where: { id: zoneId } });
  if (!zone) throw notFound();
  return zone;
}

/** The unarchived zones the actor works in, in switcher order. */
export async function zonesOf(tx: DbTx, actor: Actor): Promise<Zone[]> {
  // Before an emptied database (tests) has its default zone, nobody would have any zone.
  await defaultZone(tx);
  return tx.zone.findMany({
    where: {
      archivedAt: null,
      ...(hasEveryZone(actor) ? {} : { users: { some: { userId: actor.userId as string } } }),
    },
    orderBy: [{ position: "asc" }, { id: "asc" }],
  });
}

/** New users work in the default zone (SPEC-zones "Zone access"). */
export async function grantDefaultZone(tx: DbTx, userId: string): Promise<void> {
  const zone = await defaultZone(tx);
  await tx.userZone.upsert({
    where: { userId_zoneId: { userId, zoneId: zone.id } },
    create: { userId, zoneId: zone.id },
    update: {},
  });
}

/** The order's zone, for sending a floor URL to the right zone's area. Null for an unknown order. */
export async function orderZoneId(tx: DbTx, actor: Actor, orderId: string): Promise<string | null> {
  assertCan(actor, "order.read");
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { zoneId: true } });
  return order?.zoneId ?? null;
}
