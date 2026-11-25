import { Id } from "@woolrus/contracts";
import { orderZoneId, zonesOf } from "@woolrus/core";
import { db } from "@woolrus/db";
import type { Route } from "next";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { type FloorZone, zoneCookieName, zonePath } from "@/lib/queues";
import { currentActor } from "./actor";

/** The zones the current actor works in, in switcher order (SPEC-zones "Zone access"). */
export const currentZones = cache(async (): Promise<FloorZone[]> => {
  const actor = await currentActor();
  if (!actor) return [];
  return (await zonesOf(db, actor)).map(({ id, name, stageOrder, shippingMode }) => ({
    id,
    name,
    stageOrder,
    shippingMode,
  }));
});

/**
 * The zone the actor works in now: the last one they opened (a cookie per user), while they still
 * have it, else their first. Null when they work in no zone.
 */
export const rememberedZoneId = cache(async (): Promise<string | null> => {
  const actor = await currentActor();
  const zones = await currentZones();
  const remembered = actor && (await cookies()).get(zoneCookieName(actor.userId))?.value;
  return zones.find((z) => z.id === remembered)?.id ?? zones[0]?.id ?? null;
});

/** The query string of a page's search params, `?…` or empty, to carry through a redirect. */
export function queryOf(searchParams: Record<string, string | string[] | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      query.append(key, v);
    }
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

/**
 * The order screens (`/pick/<id>`, `/pack/<id>`, `/qa/<id>`) live in the order's zone's area. An old
 * URL, or one naming another zone, is sent there; an unknown order is a 404.
 */
export async function redirectToOrderZone(
  screen: "pick" | "pack" | "qa",
  orderId: string,
  inZone?: string,
): Promise<void> {
  const actor = await currentActor();
  const id = Id.safeParse(orderId);
  if (!actor || !id.success) notFound();
  const zoneId = await orderZoneId(db, actor, id.data);
  if (!zoneId) notFound();
  if (zoneId !== inZone) redirect(zonePath(zoneId, `/${screen}/${id.data}`) satisfies Route);
}
