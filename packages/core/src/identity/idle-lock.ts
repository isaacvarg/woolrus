import type { StationIdleLock } from "@woolrus/contracts";
import type { Station } from "@woolrus/db";

// A station's idle lock (SPEC-identity A4). The one place that knows how `Station.idleLockMinutes`
// is stored: null follows `Settings.stationIdleLockMinutes`, 0 is Never, 1–120 is minutes.

/** The column as the contract sees it. */
export function toIdleLock(idleLockMinutes: number | null): StationIdleLock {
  if (idleLockMinutes === null) return { kind: "default" };
  if (idleLockMinutes === 0) return { kind: "never" };
  return { kind: "minutes", minutes: idleLockMinutes };
}

/** The contract's choice as the column stores it. */
export function fromIdleLock(idleLock: StationIdleLock): number | null {
  if (idleLock.kind === "default") return null;
  if (idleLock.kind === "never") return 0;
  return idleLock.minutes;
}

/** The idle limit in force on a station, in minutes, or null for Never. */
export function stationIdleLimit(
  station: Pick<Station, "idleLockMinutes">,
  settings: { stationIdleLockMinutes: number },
): number | null {
  const idleLock = toIdleLock(station.idleLockMinutes);
  if (idleLock.kind === "never") return null;
  return idleLock.kind === "minutes" ? idleLock.minutes : settings.stationIdleLockMinutes;
}
