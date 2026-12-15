import type {
  FindReturnInput,
  FoundOrder,
  ReceiveLineInput,
  ReceiveReturnInput,
  ReceiveUnannouncedInput,
  ReturnFindResult,
  ReturnItemCondition,
  ReturnStatus,
  ReturnView,
} from "@woolrus/contracts";
import {
  defaultRestock,
  RECEIVABLE_RETURN_STATUSES,
  RETURN_LOT_MAX,
  RETURN_ORDER_MATCHES,
} from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { uuidv7 } from "../ids";
import { createTextNote } from "../notes/service";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { assertReturnableLines } from "./lines";
import { assertReturnTransition } from "./machine";
import { loadReturn } from "./queries";
import { nextRmaNumber, type ReturnOptions } from "./service";

// Receiving and inspecting a parcel (SPEC-returns "Receive and inspect"). One screen does both:
// Save logs the parcel (`RECEIVED`), Done finishes the inspection (`INSPECTED`).

/**
 * The RMA numbers a scan or typed query could mean: as given and with an `R` in front, so the
 * number works with or without it. Case is ignored by the lookup.
 */
export function rmaCandidates(query: string): string[] {
  const q = query.replace(/\s+/g, "").toUpperCase();
  if (!q) return [];
  return q.startsWith("R") ? [q, `R${q}`] : [`R${q}`];
}

/**
 * A return by its RMA number, in any form (SPEC-returns "RMA number"). With none, the Completed
 * orders a parcel without an RMA number may have come from (SPEC-returns "Receive and inspect").
 */
export async function findReturnable(
  db: Db,
  actor: Actor,
  { q }: FindReturnInput,
): Promise<ReturnFindResult> {
  assertCan(actor, "return.receive");
  const candidates = rmaCandidates(q);
  if (candidates.length === 0) return { return: null, orders: [] };
  const row = await db.returnRequest.findFirst({
    where: {
      OR: candidates.map((rma) => ({ rmaNumber: { equals: rma, mode: "insensitive" as const } })),
    },
    select: {
      id: true,
      rmaNumber: true,
      status: true,
      order: { select: { number: true, customerName: true } },
    },
  });
  if (!row) return { return: null, orders: await findOrders(db, q) };
  return {
    return: {
      id: row.id,
      rmaNumber: row.rmaNumber,
      status: row.status,
      orderNumber: row.order.number,
      customerName: row.order.customerName,
    },
    orders: [],
  };
}

/**
 * Completed orders by number (with or without `#`), part of the customer's name or email, or a
 * tracking number we shipped them with (the label's or one of its packages'). Newest first.
 */
async function findOrders(db: Db, query: string): Promise<FoundOrder[]> {
  const text = query.trim();
  const compact = text.replace(/\s+/g, "");
  const number = compact.replace(/^#/, "");
  const tracking = { equals: compact, mode: "insensitive" as const };
  return db.order.findMany({
    where: {
      status: "COMPLETED",
      OR: [
        { number: { equals: number, mode: "insensitive" } },
        { customerName: { contains: text, mode: "insensitive" } },
        { customerEmail: { contains: compact, mode: "insensitive" } },
        {
          shippingLabels: {
            some: {
              OR: [
                { trackingNumber: tracking },
                { packages: { some: { trackingNumber: tracking } } },
              ],
            },
          },
        },
      ],
    },
    orderBy: [{ completedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
    take: RETURN_ORDER_MATCHES,
    select: { id: true, number: true, customerName: true, customerEmail: true, completedAt: true },
  });
}

type Row = {
  orderItemId: string;
  quantity: number;
  condition: ReturnItemCondition | null;
  restock: boolean;
  lotCode: string | null;
};

/** The rows as stored: restock defaulted from the condition, a blank lot cleared. */
function rowsOf(lines: readonly ReceiveLineInput[]): Row[] {
  return lines.map((line) => {
    const lotCode = line.lotCode?.trim() ?? "";
    if (lotCode.length > RETURN_LOT_MAX) {
      throw new AppError("BAD_REQUEST", "errors.validation", { lotCode: "errors.field.tooBig" });
    }
    // Restock is a choice about a looked-at unit; until then it stays off.
    const restock =
      line.condition === null ? false : (line.restock ?? defaultRestock(line.condition));
    if (restock && line.condition === "NOT_RECEIVED") {
      throw new AppError("BAD_REQUEST", "errors.returns.notReceivedRestock");
    }
    return {
      orderItemId: line.orderItemId,
      quantity: line.quantity,
      condition: line.condition,
      restock,
      lotCode: lotCode || null,
    };
  });
}

const unitsByLine = (rows: readonly { orderItemId: string; quantity: number }[]) => {
  const units = new Map<string, number>();
  for (const row of rows)
    units.set(row.orderItemId, (units.get(row.orderItemId) ?? 0) + row.quantity);
  return units;
};

/** Each order line's rows add up to its units on the return: a split never adds or drops one. */
function assertSameUnits(before: readonly Row[], after: readonly Row[]) {
  const expected = unitsByLine(before);
  const given = unitsByLine(after);
  const same =
    expected.size === given.size &&
    [...expected].every(([orderItemId, units]) => given.get(orderItemId) === units);
  if (!same) throw new AppError("BAD_REQUEST", "errors.returns.receivedLines");
}

const rowKey = (row: Row) =>
  [row.orderItemId, row.quantity, row.condition, row.restock, row.lotCode].join("|");

const PROCEDURE = "returns.receive";

/**
 * Records what came back: each order line as one or more rows of units in one condition, with
 * restock and lot. Sets `receivedAt`/`receivedById` the first time. `done` needs every condition
 * and moves the return to `INSPECTED`; otherwise it is `RECEIVED`.
 */
export async function receiveReturn(
  db: Db,
  actor: Actor,
  input: ReceiveReturnInput,
  { now = new Date() }: ReturnOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.receive");
  const rows = rowsOf(input.lines);
  const done = input.done ?? false;
  if (done && rows.some((row) => row.condition === null)) {
    throw new AppError("BAD_REQUEST", "errors.returns.conditionMissing");
  }

  try {
    return await db.$transaction(async (tx) => {
      const { returnId } = await withIdempotency(tx, input.idempotencyKey, PROCEDURE, actor, () =>
        receive(tx, actor, input.returnId, rows, done, now),
      );
      return loadReturn(tx, returnId);
    });
  } catch (error) {
    const winner = await raceWinner<{ returnId: string }>(
      db,
      input.idempotencyKey,
      PROCEDURE,
      actor,
    );
    if (winner) return loadReturn(db, winner.returnId);
    throw error;
  }
}

async function receive(
  tx: DbTx,
  actor: Actor,
  returnId: string,
  rows: Row[],
  done: boolean,
  now: Date,
): Promise<{ returnId: string }> {
  const found = await tx.returnRequest.findUnique({
    where: { id: returnId },
    select: { orderId: true },
  });
  if (!found) throw notFound();
  // The order lock serialises everything that changes the order's returns.
  await lockOrder(tx, found.orderId);
  const current = await tx.returnRequest.findUniqueOrThrow({
    where: { id: returnId },
    select: {
      rmaNumber: true,
      status: true,
      receivedAt: true,
      receivedById: true,
      refunds: { select: { id: true }, take: 1 },
      items: {
        orderBy: { id: "asc" },
        select: {
          orderItemId: true,
          quantity: true,
          condition: true,
          restock: true,
          lotCode: true,
          inspectedAt: true,
          inspectedById: true,
        },
      },
    },
  });
  if (!RECEIVABLE_RETURN_STATUSES.includes(current.status)) {
    throw new AppError("CONFLICT", "errors.returns.notReceivable");
  }
  // Refunded without return: its lines are Not received and the refund is under way.
  if (current.refunds.length > 0) throw new AppError("CONFLICT", "errors.returns.refundStarted");
  const to: ReturnStatus = done ? "INSPECTED" : "RECEIVED";
  if (current.status !== to) assertReturnTransition(current.status, to);
  assertSameUnits(current.items, rows);

  // Rows are replaced; one the receiver didn't change keeps who inspected it and when.
  const unchanged = new Map(current.items.map((item) => [rowKey(item), item]));
  await tx.returnItem.deleteMany({ where: { returnId } });
  // Ids a millisecond apart, so the rows read back (by id) in the order the receiver gave them.
  const base = Date.now();
  await tx.returnItem.createMany({
    data: rows.map((row, index) => {
      const kept = row.condition === null ? undefined : unchanged.get(rowKey(row));
      const inspected = row.condition !== null;
      return {
        id: uuidv7(base + index),
        returnId,
        ...row,
        inspectedAt: kept?.inspectedAt ?? (inspected ? now : null),
        inspectedById: kept ? kept.inspectedById : inspected ? actor.userId : null,
      };
    }),
  });
  await tx.returnRequest.update({
    where: { id: returnId },
    data: {
      status: to,
      ...(current.receivedAt ? {} : { receivedAt: now, receivedById: actor.userId }),
    },
  });

  const linesBefore = current.items.map(({ inspectedAt: _, inspectedById: __, ...row }) => row);
  const changed =
    current.status !== to ||
    linesBefore.length !== rows.length ||
    linesBefore.some((row, index) => rowKey(row) !== rowKey(rows[index] as Row));
  if (changed) {
    await recordAudit(tx, actor, {
      entityType: "ReturnRequest",
      entityId: returnId,
      orderId: found.orderId,
      action: done ? "return.inspect" : "return.receive",
      before: { rmaNumber: current.rmaNumber, status: current.status, lines: linesBefore },
      after: { rmaNumber: current.rmaNumber, status: to, lines: rows },
      at: now,
    });
  }
  return { returnId };
}

const UNANNOUNCED_PROCEDURE = "returns.receiveUnannounced";

/** The reason an unannounced return carries (SPEC-returns "Receive and inspect"). */
export const UNANNOUNCED_REASON = "Arrived without an RMA";

/**
 * A parcel that came without an RMA number: creates the return on the Completed order with the
 * order's next RMA number, status `UNANNOUNCED`, created and received by the receiver, and every
 * row inspected. The units per line follow `startReturn`'s rules; a line may come as several rows.
 */
export async function receiveUnannounced(
  db: Db,
  actor: Actor,
  input: ReceiveUnannouncedInput,
  { now = new Date() }: ReturnOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.receive");
  const rows = rowsOf(input.lines);
  // Core is called without the contract's parsing: a row with no condition isn't looked at.
  if (rows.some((row) => row.condition === null)) {
    throw new AppError("BAD_REQUEST", "errors.returns.conditionMissing");
  }
  const note = input.note?.trim() ?? "";

  try {
    return await db.$transaction(async (tx) => {
      const { returnId } = await withIdempotency(
        tx,
        input.idempotencyKey,
        UNANNOUNCED_PROCEDURE,
        actor,
        () => createUnannounced(tx, actor, input.orderId, rows, note, now),
      );
      return loadReturn(tx, returnId);
    });
  } catch (error) {
    const winner = await raceWinner<{ returnId: string }>(
      db,
      input.idempotencyKey,
      UNANNOUNCED_PROCEDURE,
      actor,
    );
    if (winner) return loadReturn(db, winner.returnId);
    throw error;
  }
}

async function createUnannounced(
  tx: DbTx,
  actor: Actor,
  orderId: string,
  rows: Row[],
  note: string,
  now: Date,
): Promise<{ returnId: string }> {
  const order = await lockOrder(tx, orderId);
  if (order.status !== "COMPLETED") {
    throw new AppError("CONFLICT", "errors.returns.orderNotCompleted");
  }
  const lines = [...unitsByLine(rows)].map(([orderItemId, quantity]) => ({
    orderItemId,
    quantity,
  }));
  await assertReturnableLines(tx, orderId, lines);

  const rmaNumber = await nextRmaNumber(tx, orderId);
  const returnId = uuidv7();
  await tx.returnRequest.create({
    data: {
      id: returnId,
      orderId,
      rmaNumber,
      status: "UNANNOUNCED",
      reason: UNANNOUNCED_REASON,
      createdById: actor.userId,
      createdAt: now,
      receivedAt: now,
      receivedById: actor.userId,
    },
  });
  // Ids a millisecond apart, so the rows read back (by id) in the order the receiver gave them.
  const base = Date.now();
  await tx.returnItem.createMany({
    data: rows.map((row, index) => ({
      id: uuidv7(base + index),
      returnId,
      ...row,
      inspectedAt: now,
      inspectedById: actor.userId,
    })),
  });
  if (note) {
    await createTextNote(tx, actor, { orderId, returnId, content: note });
    await notifyOrderChanged(tx, { id: orderId, status: order.status });
  }
  await recordAudit(tx, actor, {
    entityType: "ReturnRequest",
    entityId: returnId,
    orderId,
    action: "return.unannounced",
    after: { rmaNumber, status: "UNANNOUNCED", reason: UNANNOUNCED_REASON, lines: rows },
    at: now,
  });
  return { returnId };
}
