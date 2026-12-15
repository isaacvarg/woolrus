import type {
  ReturnLineInput,
  ReturnView,
  StartReturnInput,
  UpdateReturnInput,
} from "@woolrus/contracts";
import { PREPAID_REASON_MAX, RETURN_REASON_MAX } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { lockOrder } from "../workflow/lock";
import { LIVE_LABEL_STATUSES } from "./labels";
import { assertReturnableLines } from "./lines";
import { loadReturn } from "./queries";

// Opening and editing a return (SPEC-returns "Opening a return"). The order row lock serialises
// returns on one order, so RMA numbers are given in turn and two returns can't both take a line's
// last units. Returns don't touch the order's workflow: no claim, no version bump.

export type ReturnOptions = { now?: Date };

const invalid = (field: string, key: "errors.field.required" | "errors.field.tooBig") =>
  new AppError("BAD_REQUEST", "errors.validation", { [field]: key });

type Fields = {
  lines: ReturnLineInput[];
  reason: string;
  prepaidLabel: boolean;
  prepaidReason: string | null;
};

/** The text fields trimmed and checked here too: core is called without the contract's parsing. */
function fieldsOf(input: {
  lines: ReturnLineInput[];
  reason: string;
  prepaidLabel?: boolean;
  prepaidReason?: string;
}): Fields {
  const reason = input.reason.trim();
  if (!reason) throw invalid("reason", "errors.field.required");
  if (reason.length > RETURN_REASON_MAX) throw invalid("reason", "errors.field.tooBig");
  const prepaidLabel = input.prepaidLabel ?? false;
  const prepaidReason = prepaidLabel ? (input.prepaidReason ?? "").trim() : "";
  if (prepaidLabel && !prepaidReason) throw invalid("prepaidReason", "errors.field.required");
  if (prepaidReason.length > PREPAID_REASON_MAX) {
    throw invalid("prepaidReason", "errors.field.tooBig");
  }
  if (input.lines.length === 0) throw invalid("lines", "errors.field.required");
  return { lines: input.lines, reason, prepaidLabel, prepaidReason: prepaidReason || null };
}

/** What the audit row keeps of a return's editable fields. */
const audited = (fields: Fields) => ({
  reason: fields.reason,
  prepaidLabel: fields.prepaidLabel,
  prepaidReason: fields.prepaidReason,
  lines: fields.lines.map((line) => ({ orderItemId: line.orderItemId, quantity: line.quantity })),
});

const PROCEDURE = "returns.start";

/** Opens an `APPROVED` return on a Completed order and gives it the order's next RMA number. */
export async function startReturn(
  db: Db,
  actor: Actor,
  input: StartReturnInput,
  { now = new Date() }: ReturnOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  const fields = fieldsOf(input);

  try {
    return await db.$transaction(async (tx) => {
      // The id only: a stored view's dates would come back as strings on a replay.
      const { returnId } = await withIdempotency(tx, input.idempotencyKey, PROCEDURE, actor, () =>
        open(tx, actor, input.orderId, input.issueId ?? null, fields, now),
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

async function open(
  tx: DbTx,
  actor: Actor,
  orderId: string,
  issueId: string | null,
  fields: Fields,
  now: Date,
): Promise<{ returnId: string }> {
  const order = await lockOrder(tx, orderId);
  if (order.status !== "COMPLETED") {
    throw new AppError("CONFLICT", "errors.returns.orderNotCompleted");
  }
  if (issueId) await assertReturnableIssue(tx, orderId, issueId);
  await assertReturnableLines(tx, orderId, fields.lines);

  const rmaNumber = await nextRmaNumber(tx, orderId);
  const row = await tx.returnRequest.create({
    data: {
      orderId,
      rmaNumber,
      status: "APPROVED",
      reason: fields.reason,
      prepaidLabel: fields.prepaidLabel,
      prepaidReason: fields.prepaidReason,
      qualityIssueId: issueId,
      createdById: actor.userId,
      createdAt: now,
      items: {
        create: fields.lines.map((line) => ({
          orderItemId: line.orderItemId,
          quantity: line.quantity,
        })),
      },
    },
    select: { id: true },
  });
  await recordAudit(tx, actor, {
    entityType: "ReturnRequest",
    entityId: row.id,
    orderId,
    action: "return.start",
    after: { rmaNumber, qualityIssueId: issueId, ...audited(fields) },
    at: now,
  });
  return { returnId: row.id };
}

/**
 * `R<order number>-<n>`, n counting the order's returns from 1 (SPEC-returns "RMA number"). Call
 * under the order lock, so two returns can't take the same number.
 */
export async function nextRmaNumber(tx: DbTx, orderId: string): Promise<string> {
  const [{ number }, count] = await Promise.all([
    tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { number: true } }),
    tx.returnRequest.count({ where: { orderId } }),
  ]);
  return `R${number}-${count + 1}`;
}

/** A return starts only from a customer-reported issue of the same order. */
async function assertReturnableIssue(tx: DbTx, orderId: string, issueId: string) {
  const issue = await tx.qualityIssue.findUnique({
    where: { id: issueId },
    select: { orderId: true, customerReported: true },
  });
  if (!issue || issue.orderId !== orderId || !issue.customerReported) {
    throw new AppError("BAD_REQUEST", "errors.returns.issueNotReturnable");
  }
}

/** Before the parcel comes, an admin may change what's coming back and who pays for it. */
const EDITABLE = new Set(["APPROVED", "LABEL_SENT"]);

/** Replaces the lines, reason and prepaid choice of an `APPROVED` or `LABEL_SENT` return. */
export async function updateReturn(
  db: Db,
  actor: Actor,
  input: UpdateReturnInput,
  { now = new Date() }: ReturnOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  const fields = fieldsOf(input);

  return db.$transaction(async (tx) => {
    const found = await tx.returnRequest.findUnique({
      where: { id: input.returnId },
      select: { orderId: true },
    });
    if (!found) throw notFound();
    await lockOrder(tx, found.orderId);
    const current = await tx.returnRequest.findUniqueOrThrow({
      where: { id: input.returnId },
      select: {
        rmaNumber: true,
        status: true,
        reason: true,
        prepaidLabel: true,
        prepaidReason: true,
        items: { select: { orderItemId: true, quantity: true }, orderBy: { id: "asc" } },
        refunds: { select: { id: true }, take: 1 },
      },
    });
    if (!EDITABLE.has(current.status)) {
      throw new AppError("CONFLICT", "errors.returns.notEditable");
    }
    if (current.refunds.length > 0) throw new AppError("CONFLICT", "errors.returns.refundStarted");
    await assertReturnableLines(tx, found.orderId, fields.lines, input.returnId);
    if (current.prepaidLabel && !fields.prepaidLabel) {
      const live = await tx.shippingLabel.count({
        where: { returnId: input.returnId, status: { in: LIVE_LABEL_STATUSES } },
      });
      if (live > 0) throw new AppError("CONFLICT", "errors.returns.voidLabelFirst");
    }

    await tx.returnItem.deleteMany({ where: { returnId: input.returnId } });
    await tx.returnRequest.update({
      where: { id: input.returnId },
      data: {
        reason: fields.reason,
        prepaidLabel: fields.prepaidLabel,
        prepaidReason: fields.prepaidReason,
        items: {
          create: fields.lines.map((line) => ({
            orderItemId: line.orderItemId,
            quantity: line.quantity,
          })),
        },
      },
    });
    await recordAudit(tx, actor, {
      entityType: "ReturnRequest",
      entityId: input.returnId,
      orderId: found.orderId,
      action: "return.update",
      before: { rmaNumber: current.rmaNumber, ...audited({ ...current, lines: current.items }) },
      after: { rmaNumber: current.rmaNumber, ...audited(fields) },
      at: now,
    });
    return loadReturn(tx, input.returnId);
  });
}
