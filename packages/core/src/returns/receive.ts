import type {
  FindReturnInput,
  ReceiveLineInput,
  ReceiveReturnInput,
  ReturnFindResult,
  ReturnItemCondition,
  ReturnStatus,
  ReturnView,
} from "@woolrus/contracts";
import { defaultRestock, RECEIVABLE_RETURN_STATUSES, RETURN_LOT_MAX } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { uuidv7 } from "../ids";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { assertReturnTransition } from "./machine";
import { loadReturn } from "./queries";
import type { ReturnOptions } from "./service";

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

/** A return by its RMA number, in any form (SPEC-returns "RMA number"). */
export async function findReturnable(
  db: Db,
  actor: Actor,
  { q }: FindReturnInput,
): Promise<ReturnFindResult> {
  assertCan(actor, "return.receive");
  const candidates = rmaCandidates(q);
  if (candidates.length === 0) return { return: null };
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
  if (!row) return { return: null };
  return {
    return: {
      id: row.id,
      rmaNumber: row.rmaNumber,
      status: row.status,
      orderNumber: row.order.number,
      customerName: row.order.customerName,
    },
  };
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
