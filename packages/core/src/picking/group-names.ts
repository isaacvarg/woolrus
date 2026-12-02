import type { DbTx } from "@woolrus/db";
import { locales, messages } from "@woolrus/i18n";
import { AppError } from "../errors";

// Pick group names are unique ignoring case, and the catch-all's name (a setting) counts too
// (SPEC-picking A2). Shared by the group service and `updateSettings`, which both take the lock.

export const pickGroupNameTaken = (field: string) =>
  new AppError("CONFLICT", "errors.pickGroup.nameTaken", { [field]: "errors.pickGroup.nameTaken" });

/** Serializes the writes that check a name, or read the order (create's max, move's neighbour). */
export async function lockPickGroups(tx: DbTx): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('pick_groups'))`;
}

/** The catch-all's name while it has none of its own: its translated default, in every language. */
export const defaultCatchAllNames: readonly string[] = locales.map(
  (locale) => messages[locale].pickGroups.catchAllDefault,
);

/** Whether `name` is the catch-all's default name in any language, ignoring case. */
export const isDefaultCatchAllName = (name: string) =>
  defaultCatchAllNames.some((other) => other.toLowerCase() === name.toLowerCase());

/** Refuses a name another group has (any but `exceptId`), ignoring case. */
export async function assertGroupNameFree(
  tx: DbTx,
  name: string,
  { exceptId, field }: { exceptId?: string; field: string },
): Promise<void> {
  const other = await tx.pickGroup.findFirst({
    where: {
      name: { equals: name, mode: "insensitive" },
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { id: true },
  });
  if (other) throw pickGroupNameTaken(field);
}
