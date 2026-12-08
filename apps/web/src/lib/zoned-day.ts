/**
 * Calendar days (`YYYY-MM-DD`, what `<input type="date">` holds) in a named time zone, so a
 * day picked in the browser means the same instants as the warehouse-zone dates shown next to it,
 * whatever zone the browser runs in.
 */

/** The calendar day `date` falls on in `timeZone`, or "" for no date. */
export function dayIn(date: Date | null, timeZone: string): string {
  if (!date) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Milliseconds `timeZone` is ahead of UTC at `utcMs`. */
function offsetAt(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(utcMs));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return wall - Math.floor(utcMs / 1000) * 1000;
}

/**
 * The first (or, with `end`, the last) instant of `day` in `timeZone`; null when `day` isn't a
 * whole `YYYY-MM-DD` (a date input reports "" while half typed).
 */
export function dayBoundIn(day: string, timeZone: string, end: boolean): Date | null {
  const [y, m, d] = day.split("-").map(Number);
  if (!y || !m || !d) return null;
  // Wall-clock midnight of the day (or of the next day, for `end`) read as UTC, then shifted by
  // the zone's offset. Re-reading the offset at the result settles days a DST change starts on.
  const wall = Date.UTC(y, m - 1, end ? d + 1 : d);
  let utc = wall - offsetAt(wall, timeZone);
  utc = wall - offsetAt(utc, timeZone);
  return new Date(end ? utc - 1 : utc);
}
