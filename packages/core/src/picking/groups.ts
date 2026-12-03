import {
  type CreatePickGroupInput,
  type MovePickGroupInput,
  type PickGroup as PickGroupDto,
  PickGroupFilter,
  type PickGroupItemTypes,
  type PickGroupList,
  type PickGroupMatch,
  type UpdatePickGroupInput,
} from "@woolrus/contracts";
import { type Db, type DbTx, type PickGroup, Prisma } from "@woolrus/db";
import type { LumexiaClient } from "../adapters/lumexia/client";
import { isLumexiaError } from "../adapters/lumexia/errors";
import { recordAudit } from "../audit";
import { AppError } from "../errors";
import { withIdempotency } from "../idempotency";
import { lumexiaClientFor } from "../lumexia/connection";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import {
  assertGroupNameFree,
  isDefaultCatchAllName,
  lockPickGroups,
  pickGroupNameTaken,
} from "./group-names";

/**
 * Pick groups, admin half (SPEC-picking A2 "Pick groups", A3 "Match"): named sets of filters the
 * Pending queue groups orders by, each taking orders with any or only matching lines. Writes need
 * `settings.manage` and are audited with before/after. The catch-all isn't a row: it's two
 * settings (`pickGroupCatchAllName`, `pickGroupsAllowMultiple`).
 */

const notFound = () => new AppError("NOT_FOUND", "errors.pickGroup.notFound");

/** Stored filters that no longer fit the contract (hand edits) are left out rather than failing. */
function toDto(group: PickGroup): PickGroupDto {
  const filters = Array.isArray(group.filters) ? group.filters : [];
  return {
    id: group.id,
    name: group.name,
    position: group.position,
    filters: filters.flatMap((raw) => {
      const parsed = PickGroupFilter.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    }),
    match: group.match === "ALL" ? "all" : "any",
  };
}

/** The contract's lowercase match as the database enum. */
const toDbMatch = (match: PickGroupMatch) => (match === "all" ? "ALL" : "ANY");

/** Item type ids as Postgres prints uuids, so saved and Lumexia's ids compare equal. */
function normalize(filters: readonly PickGroupFilter[]): PickGroupFilter[] {
  return filters.map((filter) =>
    filter.type === "itemType"
      ? { ...filter, lumexiaItemTypeId: filter.lumexiaItemTypeId.toLowerCase() }
      : filter,
  );
}

const order = [
  { position: "asc" },
  { name: "asc" },
] satisfies Prisma.PickGroupOrderByWithRelationInput[];

/** Every group in `position` order, unchecked: callers have already checked a permission. */
export async function readPickGroups(tx: DbTx | Db): Promise<PickGroupDto[]> {
  return (await tx.pickGroup.findMany({ orderBy: order })).map(toDto);
}

/**
 * A group's name must differ from the other groups' and the catch-all's, ignoring case. While the
 * catch-all has no name of its own, that's its translated default in every language.
 */
async function checkName(tx: DbTx, name: string, exceptId?: string) {
  await assertGroupNameFree(tx, name, { exceptId, field: "name" });
  const catchAll = (await loadSettings(tx)).pickGroupCatchAllName;
  const taken =
    catchAll === null ? isDefaultCatchAllName(name) : catchAll.toLowerCase() === name.toLowerCase();
  if (taken) throw pickGroupNameTaken("name");
}

/** The `lower(name)` index the check above lost a race on. */
function uniqueTaken(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    throw pickGroupNameTaken("name");
  }
  throw error;
}

async function readList(tx: DbTx | Db): Promise<PickGroupList> {
  const [groups, settings] = await Promise.all([readPickGroups(tx), loadSettings(tx)]);
  return {
    groups,
    catchAllName: settings.pickGroupCatchAllName,
    allowMultiple: settings.pickGroupsAllowMultiple,
  };
}

export async function listPickGroups(db: Db, actor: Actor): Promise<PickGroupList> {
  assertCan(actor, "order.read");
  return readList(db);
}

export async function createPickGroup(
  db: Db,
  actor: Actor,
  { idempotencyKey, name: raw, filters, match }: CreatePickGroupInput,
): Promise<PickGroupDto> {
  assertCan(actor, "settings.manage");
  const name = raw.trim();
  try {
    return await db.$transaction((tx) =>
      withIdempotency(tx, idempotencyKey, "pickGroups.create", actor, async () => {
        await lockPickGroups(tx);
        await checkName(tx, name);
        const { _max } = await tx.pickGroup.aggregate({ _max: { position: true } });
        const group = toDto(
          await tx.pickGroup.create({
            data: {
              name,
              position: (_max.position ?? 0) + 1,
              filters: normalize(filters),
              match: toDbMatch(match),
            },
          }),
        );
        await recordAudit(tx, actor, {
          entityType: "PickGroup",
          entityId: group.id,
          action: "create",
          after: group,
        });
        return group;
      }),
    );
  } catch (error) {
    uniqueTaken(error);
  }
}

export async function updatePickGroup(
  db: Db,
  actor: Actor,
  { id, name: raw, filters, match }: UpdatePickGroupInput,
): Promise<PickGroupDto> {
  assertCan(actor, "settings.manage");
  const name = raw.trim();
  try {
    return await db.$transaction(async (tx) => {
      await lockPickGroups(tx);
      const existing = await tx.pickGroup.findUnique({ where: { id } });
      if (!existing) throw notFound();
      await checkName(tx, name, id);
      const before = toDto(existing);
      const group = toDto(
        await tx.pickGroup.update({
          where: { id },
          data: { name, filters: normalize(filters), match: toDbMatch(match) },
        }),
      );
      await recordAudit(tx, actor, {
        entityType: "PickGroup",
        entityId: id,
        action: "update",
        before,
        after: group,
      });
      return group;
    });
  } catch (error) {
    uniqueTaken(error);
  }
}

/**
 * Swaps `position` with the neighbour in the list's order, like `moveBoxGroup`. The first group
 * moving up, or the last moving down, is a no-op that records nothing.
 */
export async function movePickGroup(
  db: Db,
  actor: Actor,
  { id, direction }: MovePickGroupInput,
): Promise<PickGroupList> {
  assertCan(actor, "settings.manage");
  return db.$transaction(async (tx) => {
    await lockPickGroups(tx);
    const groups = await readPickGroups(tx);
    const index = groups.findIndex((g) => g.id === id);
    if (index === -1) throw notFound();
    const neighbour = groups[direction === "up" ? index - 1 : index + 1];
    const group = groups[index] as PickGroupDto;
    if (!neighbour) return readList(tx);

    // Ties (equal positions) order by name, so a plain swap wouldn't move them: give the pair
    // distinct positions first.
    let [mine, theirs] = [neighbour.position, group.position];
    if (mine === theirs) [mine, theirs] = direction === "up" ? [mine, mine + 1] : [mine + 1, mine];
    await tx.pickGroup.update({ where: { id: group.id }, data: { position: mine } });
    await tx.pickGroup.update({ where: { id: neighbour.id }, data: { position: theirs } });
    await recordAudit(tx, actor, {
      entityType: "PickGroup",
      entityId: id,
      action: "move",
      before: { position: group.position },
      after: { position: mine, direction, swappedWith: neighbour.name },
    });
    return readList(tx);
  });
}

/** Deletes the row. Its orders fall to the next matching group or the catch-all on the next read. */
export async function deletePickGroup(
  db: Db,
  actor: Actor,
  { id }: { id: string },
): Promise<{ id: string }> {
  assertCan(actor, "settings.manage");
  await db.$transaction(async (tx) => {
    await lockPickGroups(tx);
    const existing = await tx.pickGroup.findUnique({ where: { id } });
    if (!existing) throw notFound();
    await tx.pickGroup.delete({ where: { id } });
    await recordAudit(tx, actor, {
      entityType: "PickGroup",
      entityId: id,
      action: "delete",
      before: toDto(existing),
    });
  });
  return { id };
}

/**
 * Lumexia's item types for the filter picker, plus ids a filter uses that Lumexia no longer
 * returns (`removed`). Unconfigured or unreachable: the saved ids, unnamed, read-only, like
 * `getLotRules`.
 */
export async function listPickGroupItemTypes(
  db: Db,
  actor: Actor,
  connect: (db: Db) => Promise<LumexiaClient | null> = (d) => lumexiaClientFor(d),
): Promise<PickGroupItemTypes> {
  assertCan(actor, "settings.manage");
  const saved = [
    ...new Set(
      (await readPickGroups(db)).flatMap((group) =>
        group.filters.flatMap((f) => (f.type === "itemType" ? [f.lumexiaItemTypeId] : [])),
      ),
    ),
  ];
  const readOnly = (messageKey: string): PickGroupItemTypes => ({
    readOnly: true,
    messageKey,
    types: saved.map((id) => ({ id, name: null, removed: false })),
  });

  const client = await connect(db);
  if (!client) return readOnly("errors.lumexia.unconfigured");
  try {
    const types = await client.listTypes("item");
    const known = new Set(types.map((t) => t.id.toLowerCase()));
    return {
      readOnly: false,
      types: [
        ...types.map(({ id, name }) => ({ id: id.toLowerCase(), name, removed: false })),
        ...saved.filter((id) => !known.has(id)).map((id) => ({ id, name: null, removed: true })),
      ],
    };
  } catch (error) {
    if (isLumexiaError(error)) return readOnly(error.messageKey);
    throw error;
  }
}
