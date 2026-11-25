import {
  type CreateZoneInput,
  isAllowedFlow,
  type ReorderZonesInput,
  type UpdateZoneInput,
  type Zone as ZoneDto,
} from "@woolrus/contracts";
import { type Db, type DbTx, Prisma, type WorkflowStatus, type Zone } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";

/** Every status except these is open: a zone's flow can't change under an open order. */
const closedStatuses: WorkflowStatus[] = ["COMPLETED", "CANCELLED"];

export function toZoneDto(zone: Zone, openOrders: number): ZoneDto {
  return {
    id: zone.id,
    name: zone.name,
    position: zone.position,
    stageOrder: zone.stageOrder,
    shippingMode: zone.shippingMode,
    isDefault: zone.isDefault,
    archived: zone.archivedAt !== null,
    openOrders,
  };
}

/**
 * The default zone (Standard), where imports put orders no rule places. The migration creates it;
 * like `loadSettings`, a database emptied since (tests) gets it back on first use. ON CONFLICT lets
 * two first uses at once both read the one row.
 */
export async function defaultZone(tx: DbTx): Promise<Zone> {
  const zone = await tx.zone.findFirst({ where: { isDefault: true } });
  if (zone) return zone;
  await tx.$executeRaw`INSERT INTO zones (id, name, position, stage_order, shipping_mode, is_default, updated_at)
    VALUES (gen_random_uuid(), 'Standard', 0, 'PICK_PACK_QA', 'CARRIER_LABELS', true, now())
    ON CONFLICT DO NOTHING`;
  return tx.zone.findFirstOrThrow({ where: { isDefault: true } });
}

async function openOrderCounts(tx: DbTx, zoneIds: string[]): Promise<Map<string, number>> {
  const rows = await tx.order.groupBy({
    by: ["zoneId"],
    where: { zoneId: { in: zoneIds }, status: { notIn: closedStatuses } },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.zoneId, row._count._all]));
}

async function withCounts(tx: DbTx, zones: Zone[]): Promise<ZoneDto[]> {
  const counts = await openOrderCounts(
    tx,
    zones.map((z) => z.id),
  );
  return zones.map((zone) => toZoneDto(zone, counts.get(zone.id) ?? 0));
}

async function listAll(tx: DbTx, includeArchived: boolean): Promise<ZoneDto[]> {
  await defaultZone(tx);
  const zones = await tx.zone.findMany({
    where: includeArchived ? {} : { archivedAt: null },
    orderBy: [{ position: "asc" }, { id: "asc" }],
  });
  return withCounts(tx, zones);
}

/**
 * Locks the zone row so the open-order check and the change it guards happen as one. Code that
 * puts an order into a non-default zone (zone rules, moves) must take `FOR SHARE` on the same row
 * first, or an order could land while the flow changes. Imports into the default zone needn't:
 * its flow never changes.
 */
async function lockZone(tx: DbTx, id: string): Promise<Zone> {
  const [row] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM zones WHERE id = ${id}::uuid FOR UPDATE`;
  if (!row) throw notFound();
  return tx.zone.findUniqueOrThrow({ where: { id } });
}

const labelsNeedPackBeforeQa = () =>
  new AppError("BAD_REQUEST", "errors.zones.labelsNeedPackBeforeQa", {
    stageOrder: "errors.zones.labelsNeedPackBeforeQa",
  });

const nameTaken = () =>
  new AppError("CONFLICT", "errors.zones.nameTaken", { name: "errors.zones.nameTaken" });

/** Names are unique among unarchived zones ignoring case; the partial unique index backs it. */
async function checkName(tx: DbTx, name: string, zoneId?: string) {
  const other = await tx.zone.findFirst({
    where: {
      name: { equals: name, mode: "insensitive" },
      archivedAt: null,
      ...(zoneId ? { id: { not: zoneId } } : {}),
    },
    select: { id: true },
  });
  if (other) throw nameTaken();
}

/** A race the name check lost lands on the partial unique index. */
function uniqueTaken(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    throw nameTaken();
  }
  throw error;
}

export async function listZones(
  db: DbTx,
  actor: Actor,
  { includeArchived }: { includeArchived: boolean },
): Promise<ZoneDto[]> {
  assertCan(actor, "zone.manage");
  return listAll(db, includeArchived);
}

export async function createZone(db: Db, actor: Actor, input: CreateZoneInput): Promise<ZoneDto> {
  assertCan(actor, "zone.manage");
  const { idempotencyKey, ...data } = input;
  if (!isAllowedFlow(data)) throw labelsNeedPackBeforeQa();
  try {
    return await db.$transaction((tx) =>
      withIdempotency(tx, idempotencyKey, "zones.create", actor, async () => {
        await defaultZone(tx);
        await checkName(tx, data.name);
        const last = await tx.zone.aggregate({ _max: { position: true } });
        const position = (last._max.position ?? -1) + 1;
        const zone = toZoneDto(await tx.zone.create({ data: { ...data, position } }), 0);
        await recordAudit(tx, actor, {
          entityType: "Zone",
          entityId: zone.id,
          action: "create",
          after: zone,
        });
        return zone;
      }),
    );
  } catch (error) {
    uniqueTaken(error);
  }
}

/**
 * Renames are always allowed. The flow (stage order, shipping mode) changes only while the zone has
 * no open orders, so no order's flow changes under it, and never for the default zone.
 */
export async function updateZone(
  db: Db,
  actor: Actor,
  { id, ...changes }: UpdateZoneInput,
): Promise<ZoneDto> {
  assertCan(actor, "zone.manage");
  try {
    return await db.$transaction(async (tx) => {
      const zone = await lockZone(tx, id);
      if (zone.archivedAt) throw new AppError("CONFLICT", "errors.zones.archived");
      const flow = {
        stageOrder: changes.stageOrder ?? zone.stageOrder,
        shippingMode: changes.shippingMode ?? zone.shippingMode,
      };
      const flowChanged =
        flow.stageOrder !== zone.stageOrder || flow.shippingMode !== zone.shippingMode;
      if (flowChanged && zone.isDefault) {
        throw new AppError("BAD_REQUEST", "errors.zones.defaultFixed");
      }
      if (!isAllowedFlow(flow)) throw labelsNeedPackBeforeQa();
      const open = (await openOrderCounts(tx, [id])).get(id) ?? 0;
      if (flowChanged && open > 0) {
        throw new AppError("CONFLICT", "errors.zones.hasOpenOrders", undefined, {
          params: { count: open },
        });
      }
      if (changes.name !== undefined) await checkName(tx, changes.name, id);

      const before = toZoneDto(zone, open);
      const after = toZoneDto(
        await tx.zone.update({
          where: { id },
          data: { ...(changes.name !== undefined && { name: changes.name }), ...flow },
        }),
        open,
      );
      await recordAudit(tx, actor, {
        entityType: "Zone",
        entityId: id,
        action: "update",
        before,
        after,
      });
      return after;
    });
  } catch (error) {
    uniqueTaken(error);
  }
}

/** Zones are never deleted. An archived zone keeps its orders' history and frees its name. */
export async function archiveZone(db: Db, actor: Actor, { id }: { id: string }): Promise<ZoneDto> {
  assertCan(actor, "zone.manage");
  return db.$transaction(async (tx) => {
    const zone = await lockZone(tx, id);
    if (zone.isDefault) throw new AppError("BAD_REQUEST", "errors.zones.defaultFixed");
    if (zone.archivedAt) return toZoneDto(zone, 0);
    const open = (await openOrderCounts(tx, [id])).get(id) ?? 0;
    if (open > 0) {
      throw new AppError("CONFLICT", "errors.zones.hasOpenOrders", undefined, {
        params: { count: open },
      });
    }
    // Rules can't target an archived zone (SPEC-zones "Placing orders"); rule saves lock this row
    // FOR SHARE, so none can be added meanwhile.
    const rules = await tx.zoneRule.count({ where: { zoneId: id } });
    if (rules > 0) {
      throw new AppError("CONFLICT", "errors.zones.hasRules", undefined, {
        params: { count: rules },
      });
    }
    const archived = toZoneDto(
      await tx.zone.update({ where: { id }, data: { archivedAt: new Date() } }),
      0,
    );
    await recordAudit(tx, actor, {
      entityType: "Zone",
      entityId: id,
      action: "archive",
      before: toZoneDto(zone, 0),
      after: archived,
    });
    return archived;
  });
}

/** `ids` must be exactly the unarchived zones; archived ones keep their old position. */
export async function reorderZones(
  db: Db,
  actor: Actor,
  { ids }: ReorderZonesInput,
): Promise<ZoneDto[]> {
  assertCan(actor, "zone.manage");
  return db.$transaction(async (tx) => {
    await defaultZone(tx);
    const current = await tx.zone.findMany({
      where: { archivedAt: null },
      select: { id: true, position: true },
    });
    const known = new Set(current.map((zone) => zone.id));
    if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
      throw new AppError("CONFLICT", "errors.conflict");
    }
    const positionOf = new Map(current.map((zone) => [zone.id, zone.position]));
    for (const [position, id] of ids.entries()) {
      const before = positionOf.get(id);
      if (before === position) continue;
      await tx.zone.update({ where: { id }, data: { position } });
      await recordAudit(tx, actor, {
        entityType: "Zone",
        entityId: id,
        action: "reorder",
        before: { position: before ?? null },
        after: { position },
      });
    }
    return listAll(tx, false);
  });
}
