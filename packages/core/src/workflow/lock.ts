import type { DbTx, Order } from "@woolrus/db";
import { AppError, notFound } from "../errors";

/** The workflow columns of an order row held with `FOR UPDATE` until the transaction ends. */
export type LockedOrder = Pick<
  Order,
  | "id"
  | "status"
  | "version"
  | "claimedById"
  | "claimedAt"
  | "heldFromStatus"
  | "zoneId"
  | "groupId"
>;

const columns = `id, status::text AS status, version, claimed_by_id AS "claimedById",
  claimed_at AS "claimedAt", held_from_status::text AS "heldFromStatus", zone_id AS "zoneId",
  group_id AS "groupId"`;

export async function lockOrder(tx: DbTx, orderId: string): Promise<LockedOrder> {
  const [row] = await tx.$queryRawUnsafe<LockedOrder[]>(
    `SELECT ${columns} FROM orders WHERE id = $1::uuid FOR UPDATE`,
    orderId,
  );
  if (!row) throw notFound();
  return row;
}

/** Locks rows in id order, so two batches over the same orders can't deadlock. Missing ids are absent. */
export async function lockOrders(tx: DbTx, orderIds: readonly string[]): Promise<LockedOrder[]> {
  return tx.$queryRawUnsafe<LockedOrder[]>(
    `SELECT ${columns} FROM orders WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [...orderIds],
  );
}

/** The live combined order a unit of work is, held with `FOR UPDATE` like its members. */
export type LockedGroup = { id: string; version: number; leadOrderId: string };

/**
 * One unit of work on the floor (SPEC-combined-orders "Group-aware workflow"): an order alone, or
 * every member of its combined order. `members` is the order alone, or the lead first, then by order
 * date.
 */
export type LockedUnit = {
  /** The order asked for. */
  order: LockedOrder;
  members: LockedOrder[];
  group: LockedGroup | null;
};

const stale = () => new AppError("CONFLICT", "errors.workflow.stale");

/**
 * Locks the order and, when it is in a combined order, every member and then the group row: the
 * members in id order, as `lockOrders` (and so `combineOrders`) does, so nothing deadlocks. A group
 * that gained or lost members between the first read and the locks is refused as stale.
 */
export async function lockUnit(tx: DbTx, orderId: string): Promise<LockedUnit> {
  const ref = await tx.order.findUnique({ where: { id: orderId }, select: { groupId: true } });
  if (!ref) throw notFound();
  if (ref.groupId === null) {
    const order = await lockOrder(tx, orderId);
    // Combined since the read: the combine bumped the version, so the caller's screen is stale.
    if (order.groupId !== null) throw stale();
    return { order, members: [order], group: null };
  }

  const groupId = ref.groupId;
  const memberIds = await groupMemberIds(tx, groupId);
  const locked = await lockOrders(tx, [...new Set([orderId, ...memberIds])]);
  const [group] = await tx.$queryRaw<(LockedGroup & { dissolved: boolean })[]>`
    SELECT id, version, lead_order_id AS "leadOrderId", dissolved_at IS NOT NULL AS dissolved
    FROM order_groups WHERE id = ${groupId}::uuid FOR UPDATE`;
  const now = await groupMemberIds(tx, groupId);
  if (
    !group ||
    group.dissolved ||
    locked.some((o) => o.groupId !== groupId) ||
    now.length !== memberIds.length ||
    now.some((id) => !memberIds.includes(id))
  ) {
    throw stale();
  }
  const order = locked.find((o) => o.id === orderId) ?? notFoundThrow();
  const byId = new Map(locked.map((o) => [o.id, o]));
  return {
    order,
    members: now.map((id) => byId.get(id) ?? notFoundThrow()),
    group: { id: group.id, version: group.version, leadOrderId: group.leadOrderId },
  };
}

/**
 * Locks the first unit `candidate` offers (an id read without a row lock, skipping `tried`) that
 * still `qualifies` once locked; null when none does within a few tries. The unit's rows are taken
 * in id order with SKIP LOCKED, so a unit another transaction is working on is passed over rather
 * than waited for. Locking the candidate row on its own first would hold a lead before members with
 * lower ids, against the id order every other unit lock takes, and so could deadlock. A unit that
 * changed under the read (taken, moved on, regrouped) is passed over for the next candidate.
 */
export async function lockFirstUnit(
  tx: DbTx,
  candidate: (tried: readonly string[]) => Promise<string | null>,
  qualifies: (unit: LockedUnit) => boolean,
  tries = 5,
): Promise<LockedUnit | null> {
  const tried: string[] = [];
  for (let i = 0; i < tries; i++) {
    const id = await candidate(tried);
    if (id === null) return null;
    tried.push(id);
    const unitIds = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM orders WHERE id = ${id}::uuid
        OR group_id = (SELECT group_id FROM orders WHERE id = ${id}::uuid)`;
    const free = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM orders WHERE id = ANY(${unitIds.map((r) => r.id)}::uuid[])
      ORDER BY id FOR UPDATE SKIP LOCKED`;
    if (free.length < unitIds.length) continue;
    try {
      const unit = await lockUnit(tx, id);
      if (qualifies(unit)) return unit;
    } catch (error) {
      // Regrouped or gone since the read: neither aborts the transaction, so try the next one.
      if (!(error instanceof AppError) || !["CONFLICT", "NOT_FOUND"].includes(error.kind)) {
        throw error;
      }
    }
  }
  return null;
}

/** The live members of a combined order: the lead first, then by order date. */
async function groupMemberIds(tx: DbTx, groupId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM orders o JOIN order_groups g ON g.id = o.group_id
    WHERE o.group_id = ${groupId}::uuid
    ORDER BY o.id = g.lead_order_id DESC, o.ordered_at, o.id`;
  return rows.map((r) => r.id);
}

function notFoundThrow(): never {
  throw notFound();
}
