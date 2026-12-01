import type {
  MarkOutOfStockInput,
  PickLine,
  PickLineInput,
  PickLineResult,
  PickView,
  SubstituteInput,
} from "@woolrus/contracts";
import type { Db, DbTx, PickStatus, Prisma } from "@woolrus/db";
import { type ActionVerb, recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { storedResult, withIdempotency } from "../idempotency";
import { createTextNote } from "../notes/service";
import { lineAndPackageNoteCounts } from "../notes/targets";
import { type Actor, assertCan } from "../permissions";
import { claimExpiryMinutes, holdsClaim, isClaimLive, touchClaim } from "../workflow/claims";
import { toOrderDetails } from "../workflow/detail";
import { evaluateGate, loadGateSnapshot } from "../workflow/gates";
import { type LockedOrder, lockUnit } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { displayName } from "../workflow/people";
import { toAttributes } from "../workflow/queries";
import { type LineRow, lineInclude } from "./lines";
import { pickOrder } from "./sort";
import { loadPickUnit, partsOf, type UnitRow, unitPickLines } from "./unit-lines";

// Line picks (SPEC-picking "Pick rules"). Only the claim holder writes an order's lines, and the
// order row lock orders those writes against transitions. So pick writes don't bump Order.version:
// a burst of optimistic taps would otherwise make the picker's own completePicking fail as stale.

export type PickOptions = { now?: Date };

export { type LineRow, lineInclude };

export const activeQuantity = (row: LineRow) =>
  Math.max(row.quantity - row.voids.reduce((sum, v) => sum + v.quantity, 0), 0);

// A line whose product row is gone counts as physical (SPEC-workflow "Schema additions").
export const isWorkLine = (row: LineRow) =>
  (row.product?.physical ?? true) && activeQuantity(row) > 0;

export const isDone = (status: PickStatus) => status === "PICKED" || status === "SUBSTITUTED";

export function toPickLine(row: LineRow, noteCount: number): PickLine {
  return {
    id: row.id,
    name: row.name,
    sku: row.sku,
    imageUrl: row.imageUrl,
    attributes: toAttributes(row.attributes),
    binLocation: row.variation?.binLocation ?? row.product?.binLocation ?? null,
    quantity: activeQuantity(row),
    pickedQuantity: row.pickedQuantity,
    pickStatus: row.pickStatus,
    substitutionNote: row.substitutionNote,
    pickedBy: row.pickedBy ? { name: displayName(row.pickedBy) } : null,
    pickedAt: row.pickedAt,
    noteCount,
  };
}

async function progress(tx: DbTx, orderId: string): Promise<{ done: number; total: number }> {
  const work = (await tx.orderItem.findMany({ where: { orderId }, include: lineInclude })).filter(
    isWorkLine,
  );
  return { done: work.filter((l) => isDone(l.pickStatus)).length, total: work.length };
}

export type LineWrite = Pick<
  Prisma.OrderItemUncheckedUpdateInput,
  "pickStatus" | "pickedQuantity" | "pickedById" | "pickedAt" | "substitutionNote"
>;

/** Locks the order and checks it is in Picking under the actor's live claim. Run inside a transaction. */
export async function lockForPicking(
  tx: DbTx,
  actor: Actor,
  orderId: string,
  now: Date,
): Promise<LockedOrder> {
  // Settings before the order lock: the lock order workflow uses everywhere.
  const expiry = await claimExpiryMinutes(tx);
  // A combined order is picked as one: lock every member, as its transitions do. Its claim is on
  // every member, so the order's own claim answers for the group.
  const { order } = await lockUnit(tx, orderId);
  if (order.status !== "PICKING") throw new AppError("CONFLICT", "errors.picking.notPicking");
  if (!isClaimLive(order, expiry, now) || !holdsClaim(actor, order.claimedById)) {
    throw new AppError("CONFLICT", "errors.picking.claimRequired");
  }
  return order;
}

/**
 * How a write spreads over an aggregated line of a combined order (SPEC-combined-orders "Picking"):
 * the parts in fill order in, each part's write out (null leaves it as it is).
 */
type Plan = (parts: LineRow[], now: Date) => (LineWrite | null)[];

/** For the writes that also add a line note: run once per key, and the note's text. */
type WithNote = { idempotencyKey: string; note: (row: LineRow) => string };

/**
 * Runs one line write: permission, the order lock, the Picking + live-claim checks, then the write,
 * its audit, an optional line note, the claim refresh and the order_changed notify, all in one
 * transaction. With a note the write runs once per `idempotencyKey`; a replay returns the line it
 * wrote as it is now, and the key reused for another line is refused.
 */
async function writeLine(
  db: Db,
  actor: Actor,
  itemId: string,
  op: ActionVerb<"pick">,
  decide: (row: LineRow, now: Date) => LineWrite,
  { now = new Date() }: PickOptions,
  withNote?: WithNote,
  plan?: Plan,
): Promise<PickLineResult> {
  assertCan(actor, "order.pick");
  return db.$transaction(async (tx) => {
    if (!withNote) {
      if (plan) {
        const parts = await aggregateOf(tx, actor, itemId, now);
        if (parts.length > 1) return writePartsIn(tx, actor, parts, op, plan, now);
      }
      return writeLineIn(tx, actor, itemId, op, decide, now);
    }
    const { idempotencyKey: key } = withNote;
    const procedure = `picking.${op}`;
    // A replay is answered before the checks, which may no longer pass (the order moved on).
    let written = await storedResult<{ itemId: string }>(tx, key, procedure, actor);
    if (!written) {
      // The lock comes before the idempotency check too, so a duplicate sent at the same moment
      // waits for the first and then replays it instead of failing on the key.
      const ref = await tx.orderItem.findUnique({
        where: { id: itemId },
        select: { orderId: true },
      });
      if (!ref) throw notFound();
      await lockForPicking(tx, actor, ref.orderId, now);
      written = await withIdempotency(tx, key, procedure, actor, async () => {
        await writeLineIn(tx, actor, itemId, op, decide, now, withNote.note);
        return { itemId };
      });
    }
    if (written.itemId !== itemId) throw new AppError("CONFLICT", "errors.conflict");
    const line = await tx.orderItem.findUniqueOrThrow({
      where: { id: itemId },
      include: lineInclude,
    });
    return lineResult(tx, line.orderId, line);
  });
}

/** `writeLine` inside the caller's transaction, for operations that pick the line themselves (scan). */
export async function writeLineIn(
  tx: DbTx,
  actor: Actor,
  itemId: string,
  op: ActionVerb<"pick">,
  decide: (row: LineRow, now: Date) => LineWrite,
  now: Date,
  note?: (row: LineRow) => string,
): Promise<PickLineResult> {
  assertCan(actor, "order.pick");
  const ref = await tx.orderItem.findUnique({ where: { id: itemId }, select: { orderId: true } });
  if (!ref) throw notFound();
  const order = await lockForPicking(tx, actor, ref.orderId, now);

  // Read after the lock, so a store edit to the line can't slip in between.
  const row = await tx.orderItem.findUniqueOrThrow({
    where: { id: itemId },
    include: lineInclude,
  });
  if (!isWorkLine(row)) throw new AppError("CONFLICT", "errors.picking.lineNotPickable");

  const data = decide(row, now);
  const updated = await tx.orderItem.update({
    where: { id: itemId },
    data,
    include: lineInclude,
  });
  if (note) {
    await createTextNote(tx, actor, { orderId: order.id, orderItemId: itemId, content: note(row) });
  }

  await recordAudit(tx, actor, {
    entityType: "OrderItem",
    entityId: itemId,
    action: `pick.${op}`,
    orderId: order.id,
    before: { pickStatus: row.pickStatus, pickedQuantity: row.pickedQuantity },
    after: { pickStatus: updated.pickStatus, pickedQuantity: updated.pickedQuantity },
    at: now,
  });
  await touchClaim(tx, actor, order.id, { now });
  await notifyOrderChanged(tx, { id: order.id, status: order.status });
  return lineResult(tx, order.id, updated);
}

/**
 * Locks the line's order for picking and returns the line's parts when the order is combined and
 * other members share the line; one part or none otherwise.
 */
async function aggregateOf(tx: DbTx, actor: Actor, itemId: string, now: Date): Promise<UnitRow[]> {
  const ref = await tx.orderItem.findUnique({ where: { id: itemId }, select: { orderId: true } });
  if (!ref) throw notFound();
  const order = await lockForPicking(tx, actor, ref.orderId, now);
  if (order.groupId === null) return [];
  return partsOf(await loadPickUnit(tx, order.id), itemId);
}

/**
 * Writes an aggregated line's parts by `plan`, each with its own audit row on its own order, then
 * refreshes the group's claim and notifies every member. The caller has locked the unit.
 */
async function writePartsIn(
  tx: DbTx,
  actor: Actor,
  parts: UnitRow[],
  op: ActionVerb<"pick">,
  plan: Plan,
  now: Date,
): Promise<PickLineResult> {
  const writes = plan(parts, now);
  for (const [i, part] of parts.entries()) {
    const data = writes[i];
    if (!data) continue;
    const updated = await tx.orderItem.update({ where: { id: part.id }, data });
    await recordAudit(tx, actor, {
      entityType: "OrderItem",
      entityId: part.id,
      action: `pick.${op}`,
      orderId: part.orderId,
      before: { pickStatus: part.pickStatus, pickedQuantity: part.pickedQuantity },
      after: { pickStatus: updated.pickStatus, pickedQuantity: updated.pickedQuantity },
      at: now,
    });
  }
  const first = parts[0] as UnitRow;
  await touchClaim(tx, actor, first.orderId, { now });
  const members = await tx.order.findMany({
    where: { id: { in: [...new Set(parts.map((p) => p.orderId))] } },
    select: { id: true, status: true },
  });
  for (const member of members) await notifyOrderChanged(tx, member);
  const row = await tx.orderItem.findUniqueOrThrow({
    where: { id: first.id },
    include: lineInclude,
  });
  return lineResult(tx, first.orderId, row);
}

/** Fills `quantity` units over the parts: adds lead first, takes away last member first. */
const fillTo =
  (actor: Actor, quantity: number): Plan =>
  (parts, now) => {
    const active = parts.map(activeQuantity);
    if (quantity > active.reduce((a, b) => a + b, 0)) throw tooBig("quantity");
    const next = parts.map((p) => p.pickedQuantity);
    let change = quantity - next.reduce((a, b) => a + b, 0);
    if (change > 0) {
      // Lines still to pick first; a line marked Out of Stock only once those are full.
      for (const status of ["PENDING", "OUT_OF_STOCK"] as const) {
        for (const [i, part] of parts.entries()) {
          if (part.pickStatus !== status) continue;
          const take = Math.min(change, (active[i] ?? 0) - (next[i] ?? 0));
          next[i] = (next[i] ?? 0) + take;
          change -= take;
        }
      }
    } else {
      for (let i = parts.length - 1; i >= 0 && change < 0; i--) {
        const take = Math.min(-change, next[i] ?? 0);
        next[i] = (next[i] ?? 0) - take;
        change += take;
      }
    }
    return parts.map((part, i) => {
      const picked = next[i] ?? 0;
      if (picked === part.pickedQuantity) return null;
      return {
        pickStatus: picked === active[i] ? "PICKED" : "PENDING",
        pickedQuantity: picked,
        pickedById: picked > 0 ? actor.userId : null,
        pickedAt: picked > 0 ? now : null,
        substitutionNote: null,
      };
    });
  };

/** A line as the pick screen shows it, with the order's done/total counts. */
export async function lineResult(tx: DbTx, orderId: string, row: LineRow): Promise<PickLineResult> {
  const { groupId } = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { groupId: true },
  });
  if (groupId !== null) {
    const { lines, done, total } = await unitPickLines(tx, await loadPickUnit(tx, orderId));
    const line = lines.find((l) => l.parts?.some((p) => p.itemId === row.id));
    if (line) return { line, done, total };
  }
  const notes = await lineAndPackageNoteCounts(tx, orderId);
  return {
    line: toPickLine(row, notes.items.get(row.id) ?? 0),
    ...(await progress(tx, orderId)),
  };
}

/** Picks the whole line, or records `quantity` units so far (FR-PICK-02). Replaces Out of Stock or Substituted. */
export function pickLine(
  db: Db,
  actor: Actor,
  { itemId, quantity }: PickLineInput,
  options: PickOptions = {},
): Promise<PickLineResult> {
  return writeLine(
    db,
    actor,
    itemId,
    "pickLine",
    (row, now) => {
      const active = activeQuantity(row);
      const picked = quantity ?? active;
      if (picked > active) {
        throw new AppError("BAD_REQUEST", "errors.validation", { quantity: "errors.field.tooBig" });
      }
      return {
        pickStatus: picked === active ? "PICKED" : "PENDING",
        pickedQuantity: picked,
        pickedById: actor.userId,
        pickedAt: now,
        substitutionNote: null,
      };
    },
    options,
    undefined,
    quantity === undefined
      ? (parts, now) =>
          parts.map((part) => ({
            pickStatus: "PICKED",
            pickedQuantity: activeQuantity(part),
            pickedById: actor.userId,
            pickedAt: now,
            substitutionNote: null,
          }))
      : fillTo(actor, quantity),
  );
}

/** Puts the line back to not picked, forgetting who picked it and any substitution. */
export function unpickLine(
  db: Db,
  actor: Actor,
  { itemId }: { itemId: string },
  options: PickOptions = {},
): Promise<PickLineResult> {
  return writeLine(
    db,
    actor,
    itemId,
    "unpickLine",
    () => ({
      pickStatus: "PENDING",
      pickedQuantity: 0,
      pickedById: null,
      pickedAt: null,
      substitutionNote: null,
    }),
    options,
    undefined,
    // Every order's share of the line goes back.
    (parts) =>
      parts.map((part) =>
        part.pickStatus === "PENDING" && part.pickedQuantity === 0
          ? null
          : {
              pickStatus: "PENDING",
              pickedQuantity: 0,
              pickedById: null,
              pickedAt: null,
              substitutionNote: null,
            },
      ),
  );
}

const tooBig = (field: string) =>
  new AppError("BAD_REQUEST", "errors.validation", { [field]: "errors.field.tooBig" });

/**
 * The line isn't on the shelf: records how many were found (fewer than needed) and why, as an
 * internal line note. Blocks the picked gate until the line is voided, substituted or picked.
 */
export function markOutOfStock(
  db: Db,
  actor: Actor,
  { itemId, foundQuantity, note, idempotencyKey }: MarkOutOfStockInput,
  options: PickOptions = {},
): Promise<PickLineResult> {
  return writeLine(
    db,
    actor,
    itemId,
    "markOutOfStock",
    (row, now) => {
      if (foundQuantity >= activeQuantity(row)) throw tooBig("foundQuantity");
      return {
        pickStatus: "OUT_OF_STOCK",
        pickedQuantity: foundQuantity,
        pickedById: actor.userId,
        pickedAt: now,
        substitutionNote: null,
      };
    },
    options,
    { idempotencyKey, note: () => note },
  );
}

/** Something else went in instead: the line counts as picked, and the swap is noted on it. */
export function substitute(
  db: Db,
  actor: Actor,
  { itemId, substitute: instead, note, idempotencyKey }: SubstituteInput,
  options: PickOptions = {},
): Promise<PickLineResult> {
  const text = instead.trim();
  if (text.length === 0) {
    throw new AppError("BAD_REQUEST", "errors.validation", { substitute: "errors.field.required" });
  }
  if (text.length > 200) throw tooBig("substitute");
  const extra = note?.trim();
  return writeLine(
    db,
    actor,
    itemId,
    "substitute",
    (row, now) => ({
      pickStatus: "SUBSTITUTED",
      pickedQuantity: activeQuantity(row),
      pickedById: actor.userId,
      pickedAt: now,
      substitutionNote: text,
    }),
    options,
    {
      idempotencyKey,
      note: () => (extra ? `Substituted: ${text}\n${extra}` : `Substituted: ${text}`),
    },
  );
}

/**
 * Recomputes a line's pick state after its active quantity changed (a void or an unvoid). The
 * contract with `exceptions`, which calls it in the same transaction and checks its own
 * permission, so there's no claim check here.
 */
export async function reconcilePick(tx: DbTx, itemId: string): Promise<void> {
  const row = await tx.orderItem.findUniqueOrThrow({ where: { id: itemId }, include: lineInclude });
  const active = activeQuantity(row);
  const pickedQuantity =
    row.pickStatus === "SUBSTITUTED" ? active : Math.min(row.pickedQuantity, active);
  let pickStatus = row.pickStatus;
  // The missing units were voided: what was found (or picked so far) is all that's needed. A pending
  // line with nothing picked stays pending, even when nothing of it is left to pick.
  if (
    pickedQuantity === active &&
    (pickStatus === "OUT_OF_STOCK" || (pickStatus === "PENDING" && active > 0))
  ) {
    pickStatus = "PICKED";
  }
  // A void was undone: the line needs more units again.
  if (pickStatus === "PICKED" && pickedQuantity < active) pickStatus = "PENDING";
  if (pickStatus === row.pickStatus && pickedQuantity === row.pickedQuantity) return;
  // Line QA (pick → QA → pack) can't count more units than are left picked (hand-written CHECK).
  // Units already checked stay checked, so a line verified in full stays verified.
  const qaVerifiedQuantity = Math.min(row.qaVerifiedQuantity, pickedQuantity);
  await tx.orderItem.update({
    where: { id: itemId },
    data: { pickStatus, pickedQuantity, qaVerifiedQuantity },
  });
}

/** The pick screen for one order (SPEC-picking "Reads"). */
export async function getPickView(
  db: DbTx,
  actor: Actor,
  { orderId }: { orderId: string },
  { now = new Date() }: PickOptions = {},
): Promise<PickView> {
  assertCan(actor, "order.read");
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { items: { include: lineInclude } },
  });
  if (!order) throw notFound();

  const [[detail], notes, snapshot, membership] = await Promise.all([
    toOrderDetails(db, [order], { now }),
    lineAndPackageNoteCounts(db, orderId),
    loadGateSnapshot(db, orderId),
    // At most one row: an order is in one open batch at a time (the partial unique index).
    db.pickBatchOrder.findFirst({
      where: { orderId, removedAt: null, batch: { closedAt: null } },
      select: { slot: true, batch: { select: { id: true, number: true } } },
    }),
  ]);
  if (!detail) throw notFound();

  const unit = order.groupId === null ? null : await loadPickUnit(db, orderId);
  if (unit && unit.groupId !== null) {
    // A combined order: every member's lines on one screen (SPEC-combined-orders "Picking").
    const physical = unit.rows.filter((row) => row.product?.physical ?? true);
    const { lines, done, total } = await unitPickLines(db, unit);
    return {
      order: detail,
      customerNote: order.customerNote,
      lines,
      voidedLines: physical.filter((row) => !isWorkLine(row)).length,
      done,
      total,
      unmet: evaluateGate("picked", snapshot),
      batch: membership ? { ...membership.batch, slot: membership.slot } : null,
    };
  }

  const physical = order.items.filter((row) => row.product?.physical ?? true);
  const work = physical.filter(isWorkLine);
  const lines = pickOrder(work.map((row) => toPickLine(row, notes.items.get(row.id) ?? 0)));
  return {
    order: detail,
    customerNote: order.customerNote,
    lines,
    voidedLines: physical.length - work.length,
    done: lines.filter((l) => isDone(l.pickStatus)).length,
    total: lines.length,
    unmet: evaluateGate("picked", snapshot),
    batch: membership ? { ...membership.batch, slot: membership.slot } : null,
  };
}
