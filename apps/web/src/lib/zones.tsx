"use client";

import type { Route } from "next";
import { useParams } from "next/navigation";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { type FloorZone, zoneCookieName, zonePath } from "./queues";

export type { FloorZone };

type ZonesContext = {
  /** The actor's zones, in switcher order. */
  zones: FloorZone[];
  /** The zone the actor last worked in, for pages outside a zone's area (the dashboard, All Orders). */
  remembered: string | null;
  remember: (zoneId: string) => void;
};

const Context = createContext<ZonesContext>({ zones: [], remembered: null, remember: () => {} });

/** Mounted once in the app layout with the actor's zones and the zone their cookie remembers. */
export function ZonesProvider({
  zones,
  remembered: initial,
  userId,
  children,
}: {
  zones: FloorZone[];
  remembered: string | null;
  userId: string | null;
  children: React.ReactNode;
}) {
  const [remembered, setRemembered] = useState(initial);
  const value = useMemo<ZonesContext>(
    () => ({
      zones,
      remembered,
      remember: (zoneId) => {
        setRemembered(zoneId);
        if (!userId) return;
        // A year: the last zone is a preference, like the theme.
        // biome-ignore lint/suspicious/noDocumentCookie: a plain cookie the server reads back; nothing else to set.
        document.cookie = `${zoneCookieName(userId)}=${zoneId}; path=/; max-age=31536000; samesite=lax`;
      },
    }),
    [zones, remembered, userId],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Remembers the zone whose area is open: the zone layout mounts it. */
export function RememberZone({ zoneId }: { zoneId: string }) {
  const { remember, remembered } = useContext(Context);
  useEffect(() => {
    if (remembered !== zoneId) remember(zoneId);
  }, [zoneId, remembered, remember]);
  return null;
}

/**
 * The actor's zones and the current one: the zone in the URL inside a zone's area, else the one
 * they last worked in. Null when they work in no zone.
 */
export function useZones(): { zones: FloorZone[]; current: FloorZone | null } {
  const { zones, remembered } = useContext(Context);
  const params = useParams<{ zone?: string }>();
  const id = params?.zone ?? remembered;
  return { zones, current: zones.find((z) => z.id === id) ?? zones[0] ?? null };
}

/** Builds paths inside the current zone's area, for screens that live there. */
export function useZonePath(): (path: `/${string}`) => Route {
  const zone = useParams<{ zone?: string }>()?.zone;
  const { current } = useZones();
  const id = zone ?? current?.id;
  // Outside any zone the old URL still works: it redirects to the right zone.
  return (path) => (id ? zonePath(id, path) : (path as Route));
}
