import {
  REFUNDABLE_RETURN_STATUSES,
  RETURN_REASON_MAX,
  type RefundProposal,
  type RefundProposalInput,
  type RefundReturnInput,
  type ReturnView,
} from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { z } from "zod";
import type { RefundLineInput, StoreAdapter } from "../adapters/woocommerce/adapter";
import { StoreError, type StoreErrorKind } from "../adapters/woocommerce/errors";
import { recordAudit } from "../audit";
import { enqueue } from "../enqueue";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { queues } from "../jobs";
import { type Actor, assertCan, returnsActor } from "../permissions";
import { configuredStore } from "../sync/schedule";
import { toCents } from "../units";
import { lockOrder } from "../workflow/lock";
import { assertReturnTransition } from "./machine";
import { loadReturn } from "./queries";

// Refund and restock (SPEC-returns "Refund and restock"). Amounts come from the WooCommerce order as
// sync stored it (`Order.rawPayload`): each line's total and taxes for the returned units, shipping,
// and what's left to refund, less Woolrus's own refunds the stored copy doesn't show yet. Nothing
// reaches the store until the job runs, and WooCommerce checks the amount again then. Restock rides on the refund (`restock_items`), which applies to every line of one call, so
// a refund is at most two WooCommerce calls: the restock lines first, the rest second (with
// shipping when both exist). Each call is a `ReturnRefund` row committed PENDING with its job; the
// `return.refund` job finds a lost response by the reason's marker before it posts, so it never
// refunds twice. When every call has succeeded the return is CLOSED and its restock lines marked.
//
// Reused by close/reject (one 0-amount restock call), refund without return (one call, no restock)
// and retry: `planRefundCalls` + `createRefundRows` build and queue the calls, `runReturnRefundJob`
// makes them.

// ---- Amounts -------------------------------------------------------------------------------------

/** A tax rate's amount: WooCommerce's tax rate id and cents. */
export type TaxCents = { id: number; cents: number };

/** An amount without tax, and its tax per rate. */
export type RefundAmount = { netCents: number; taxes: TaxCents[] };

export const amountTotal = (amount: RefundAmount) =>
  amount.netCents + amount.taxes.reduce((sum, tax) => sum + tax.cents, 0);

/** Woo sends tax amounts with up to 6 decimals ("1.983333"); a missing one is 0. */
const money = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => (v === null || v === undefined || v === "" ? 0 : toCents(String(v))));

const taxesSchema = z
  .array(z.object({ id: z.number().int(), total: money }))
  .nullish()
  .transform((taxes) => (taxes ?? []).map((t) => ({ id: t.id, cents: t.total })));

/** The parts of a WooCommerce order the refund reads, from its raw REST JSON. */
const refundBasisSchema = z.object({
  total: money,
  currency: z.string(),
  line_items: z.array(
    z.object({
      id: z.number().int(),
      quantity: z.number().int(),
      total: money,
      taxes: taxesSchema,
    }),
  ),
  shipping_lines: z
    .array(z.object({ id: z.number().int().optional(), total: money, taxes: taxesSchema }))
    .default([]),
  refunds: z.array(z.object({ id: z.number().int(), total: money })).default([]),
});

export type WooLineAmount = { id: number; quantity: number } & RefundAmount;

export type RefundBasis = {
  currency: string;
  lines: Map<number, WooLineAmount>;
  /** The order's first shipping line (WooCommerce refunds shipping on a line); null without one. */
  shipping: ({ id: number } & RefundAmount) | null;
  /** The order total less every refund the store had made. */
  remainingCents: number;
  /** The ids of those refunds. */
  refundIds: Set<number>;
};

/** Reads what a refund needs from a WooCommerce order's raw REST JSON (`Order.rawPayload`). */
export function refundBasis(raw: unknown): RefundBasis {
  const parsed = refundBasisSchema.safeParse(raw);
  if (!parsed.success) throw new AppError("CONFLICT", "errors.returns.storeOrderMissing");
  const o = parsed.data;
  const [ship] = o.shipping_lines;
  return {
    currency: o.currency,
    lines: new Map(
      o.line_items.map((l) => [
        l.id,
        { id: l.id, quantity: l.quantity, netCents: l.total, taxes: l.taxes },
      ]),
    ),
    shipping:
      ship?.id !== undefined ? { id: ship.id, netCents: ship.total, taxes: ship.taxes } : null,
    // Refund totals are negative.
    remainingCents: o.total + o.refunds.reduce((sum, r) => sum + r.total, 0),
    refundIds: new Set(o.refunds.map((r) => r.id)),
  };
}

/**
 * The price paid for `units` of a WooCommerce line: its total and each tax ÷ ordered quantity ×
 * units, each rounded to the cent. All of the line gives back exactly its total and taxes.
 */
export function proposeLine(line: WooLineAmount, units: number): RefundAmount {
  const share = (cents: number) =>
    line.quantity > 0 ? Math.round((cents * units) / line.quantity) : 0;
  return {
    netCents: share(line.netCents),
    taxes: line.taxes.map((tax) => ({ id: tax.id, cents: share(tax.cents) })),
  };
}

/**
 * Splits `cents` (at most the full amount) between tax and net in the full amount's proportions,
 * so a lowered refund keeps its tax share. The parts always add up to `cents`.
 */
export function scaleAmount(full: RefundAmount, cents: number): RefundAmount {
  const total = amountTotal(full);
  if (cents >= total) return full;
  if (total <= 0) return { netCents: 0, taxes: full.taxes.map((t) => ({ id: t.id, cents: 0 })) };
  const taxes = full.taxes.map((tax) => ({
    id: tax.id,
    cents: Math.round((tax.cents * cents) / total),
  }));
  return { netCents: cents - taxes.reduce((sum, t) => sum + t.cents, 0), taxes };
}

// ---- The calls -----------------------------------------------------------------------------------

/** One line of a `ReturnRefund.lines` row; shipping is a line with quantity 0. */
export type StoredRefundLine = {
  wooLineItemId: number;
  quantity: number;
  refundCents: number;
  taxes: TaxCents[];
};

export type PlannedRefundLine = {
  wooLineItemId: number;
  quantity: number;
  amount: RefundAmount;
  restock: boolean;
};

export type PlannedRefundCall = {
  seq: number;
  restockItems: boolean;
  amountCents: number;
  shippingCents: number;
  lines: StoredRefundLine[];
};

/**
 * Splits a refund into WooCommerce calls: the restock lines in one with `restock_items` (sent even
 * at 0, to restock), the rest in another, and shipping in the second when both exist. A non-restock
 * line with nothing to refund is left out. Empty when there is nothing to refund or restock.
 */
export function planRefundCalls(
  lines: readonly PlannedRefundLine[],
  shipping: ({ wooLineItemId: number } & RefundAmount) | null,
): PlannedRefundCall[] {
  const stored = (line: PlannedRefundLine): StoredRefundLine => ({
    wooLineItemId: line.wooLineItemId,
    quantity: line.quantity,
    refundCents: line.amount.netCents,
    taxes: line.amount.taxes,
  });
  const restock = mergeByLine(lines.filter((l) => l.restock).map(stored));
  const others = mergeByLine(
    lines.filter((l) => !l.restock && amountTotal(l.amount) > 0).map(stored),
  );
  const shipLine =
    shipping && amountTotal(shipping) > 0
      ? {
          wooLineItemId: shipping.wooLineItemId,
          quantity: 0,
          refundCents: shipping.netCents,
          taxes: shipping.taxes,
        }
      : null;

  const groups: { restockItems: boolean; lines: StoredRefundLine[] }[] = [];
  if (restock.length > 0) groups.push({ restockItems: true, lines: restock });
  if (others.length > 0 || (shipLine && restock.length === 0)) {
    groups.push({ restockItems: false, lines: others });
  }
  const last = groups.at(-1);
  if (shipLine && last) last.lines.push(shipLine);

  return groups.map((group, index) => {
    const ship = group.lines.find((l) => l === shipLine);
    return {
      seq: index + 1,
      restockItems: group.restockItems,
      amountCents: group.lines.reduce(
        (sum, l) => sum + l.refundCents + l.taxes.reduce((s, t) => s + t.cents, 0),
        0,
      ),
      shippingCents: ship ? ship.refundCents + ship.taxes.reduce((s, t) => s + t.cents, 0) : 0,
      lines: group.lines,
    };
  });
}

/**
 * One entry per order line: rows split by lot or condition are summed (units, cents, each tax).
 * WooCommerce keys a refund's lines by id, so a second entry with the same id would replace the first.
 */
function mergeByLine(lines: readonly StoredRefundLine[]): StoredRefundLine[] {
  const merged = new Map<number, StoredRefundLine>();
  for (const line of lines) {
    const seen = merged.get(line.wooLineItemId);
    if (!seen) {
      merged.set(line.wooLineItemId, { ...line, taxes: line.taxes.map((t) => ({ ...t })) });
      continue;
    }
    seen.quantity += line.quantity;
    seen.refundCents += line.refundCents;
    for (const tax of line.taxes) {
      const same = seen.taxes.find((t) => t.id === tax.id);
      if (same) same.cents += tax.cents;
      else seen.taxes.push({ ...tax });
    }
  }
  return [...merged.values()];
}

/** The marker that ends a refund's reason in WooCommerce: `[Woolrus R10234-1/1]`. */
export const refundMarker = (rmaNumber: string, seq: number) => `[Woolrus ${rmaNumber}/${seq}]`;

/** The reason WooCommerce gets: the admin's reason and the marker. */
export const refundReason = (reason: string, rmaNumber: string, seq: number) =>
  `${reason} ${refundMarker(rmaNumber, seq)}`;

/**
 * Writes the calls as PENDING `ReturnRefund` rows and queues a `return.refund` job for each, on
 * the caller's transaction (so a row never exists without its job, nor a job without its row).
 */
export async function createRefundRows(
  tx: DbTx,
  actor: Actor,
  returnId: string,
  reason: string,
  calls: readonly PlannedRefundCall[],
): Promise<string[]> {
  const ids: string[] = [];
  for (const call of calls) {
    const row = await tx.returnRefund.create({
      data: {
        returnId,
        seq: call.seq,
        restockItems: call.restockItems,
        amountCents: call.amountCents,
        shippingCents: call.shippingCents,
        lines: call.lines as unknown as Prisma.InputJsonValue,
        reason,
        createdById: actor.userId,
      },
      select: { id: true },
    });
    await enqueue(tx, queues.returnRefund, { refundId: row.id });
    ids.push(row.id);
  }
  return ids;
}

// ---- Proposal and refund -------------------------------------------------------------------------

export const returnSelect = {
  id: true,
  orderId: true,
  rmaNumber: true,
  status: true,
  order: { select: { rawPayload: true } },
  refunds: { select: { id: true } },
  items: {
    orderBy: { id: "asc" },
    select: {
      id: true,
      quantity: true,
      condition: true,
      restock: true,
      orderItem: { select: { name: true, sku: true, wooLineItemId: true } },
    },
  },
} as const satisfies Prisma.ReturnRequestSelect;

export type RefundableReturn = Prisma.ReturnRequestGetPayload<{ select: typeof returnSelect }>;

type LineProposal = {
  item: RefundableReturn["items"][number];
  wooLineItemId: number;
  amount: RefundAmount;
};

export type Proposal = {
  basis: RefundBasis;
  lines: LineProposal[];
  shippingMaxCents: number;
  refundableCents: number;
};

/**
 * What each line may refund, from the stored WooCommerce order, and what's still refundable: its
 * remainder less this order's refunds Woolrus has queued or made that the stored copy doesn't show.
 */
export async function propose(db: Db | DbTx, ret: RefundableReturn): Promise<Proposal> {
  const basis = refundBasis(ret.order.rawPayload);
  const lines = ret.items.map((item): LineProposal => {
    const wooLineItemId = item.orderItem.wooLineItemId;
    const line = wooLineItemId === null ? undefined : basis.lines.get(wooLineItemId);
    if (!line || wooLineItemId === null) {
      throw new AppError("CONFLICT", "errors.returns.storeOrderMissing");
    }
    const amount =
      item.condition === "NOT_RECEIVED"
        ? scaleAmount(proposeLine(line, item.quantity), 0)
        : proposeLine(line, item.quantity);
    return { item, wooLineItemId, amount };
  });
  const ours = await db.returnRefund.findMany({
    where: { status: { not: "FAILED" }, return: { orderId: ret.orderId } },
    select: { amountCents: true, wooRefundId: true },
  });
  const unseen = ours
    .filter((r) => r.wooRefundId === null || !basis.refundIds.has(r.wooRefundId))
    .reduce((sum, r) => sum + r.amountCents, 0);
  return {
    basis,
    lines,
    shippingMaxCents: basis.shipping ? amountTotal(basis.shipping) : 0,
    refundableCents: Math.max(basis.remainingCents - unseen, 0),
  };
}

function assertRefundable(ret: RefundableReturn): void {
  if (!REFUNDABLE_RETURN_STATUSES.includes(ret.status)) {
    throw new AppError("CONFLICT", "errors.returns.illegalTransition", undefined, {
      params: { from: ret.status, to: "CLOSED" },
    });
  }
  if (ret.refunds.length > 0) throw new AppError("CONFLICT", "errors.returns.refundStarted");
}

/** The refund dialog's amounts (SPEC-returns decision 14): price paid plus tax, shipping 0. */
export async function refundProposal(
  db: Db,
  actor: Actor,
  { returnId }: RefundProposalInput,
): Promise<RefundProposal> {
  assertCan(actor, "return.manage");
  const ret = await db.returnRequest.findUnique({ where: { id: returnId }, select: returnSelect });
  if (!ret) throw notFound();
  assertRefundable(ret);
  const proposal = await propose(db, ret);
  return {
    returnId,
    currency: proposal.basis.currency,
    lines: proposal.lines.map(({ item, amount }) => ({
      returnItemId: item.id,
      name: item.orderItem.name,
      sku: item.orderItem.sku,
      quantity: item.quantity,
      condition: item.condition,
      restock: item.restock,
      proposedCents: amountTotal(amount),
    })),
    shippingMaxCents: proposal.shippingMaxCents,
    refundableCents: proposal.refundableCents,
  };
}

const PROCEDURE = "returns.refund";

export const formatMax = (cents: number, currency: string) =>
  `${(cents / 100).toFixed(2)} ${currency}`;

/**
 * Refunds an inspected return: checks the amounts against the proposal and the order's remainder,
 * then commits its WooCommerce calls as PENDING rows with their jobs. The return closes when the
 * jobs have all succeeded.
 */
export async function refundReturn(
  db: Db,
  actor: Actor,
  input: RefundReturnInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  const reason = input.reason.trim();
  if (!reason) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.required" });
  }
  if (reason.length > RETURN_REASON_MAX) {
    throw new AppError("BAD_REQUEST", "errors.validation", { reason: "errors.field.tooBig" });
  }
  const shippingCents = input.shippingCents ?? 0;

  try {
    return await db.$transaction(async (tx) => {
      const { returnId } = await withIdempotency(
        tx,
        input.idempotencyKey,
        PROCEDURE,
        actor,
        async () => {
          const found = await tx.returnRequest.findUnique({
            where: { id: input.returnId },
            select: { orderId: true },
          });
          if (!found) throw notFound();
          // Two refunds of one order can't both take its last refundable cents.
          await lockOrder(tx, found.orderId);
          const ret = await tx.returnRequest.findUniqueOrThrow({
            where: { id: input.returnId },
            select: returnSelect,
          });
          assertRefundable(ret);
          const proposal = await propose(tx, ret);
          const calls = plan(proposal, input.lines, shippingCents);
          const total = calls.reduce((sum, call) => sum + call.amountCents, 0);
          if (total > proposal.refundableCents) {
            throw new AppError("CONFLICT", "errors.returns.overRefund", undefined, {
              params: { max: formatMax(proposal.refundableCents, proposal.basis.currency) },
            });
          }
          await createRefundRows(tx, actor, ret.id, reason, calls);
          await recordAudit(tx, actor, {
            entityType: "ReturnRequest",
            entityId: ret.id,
            orderId: ret.orderId,
            action: "return.refund",
            after: {
              rmaNumber: ret.rmaNumber,
              amountCents: total,
              shippingCents,
              reason,
              calls: calls.map((c) => ({ seq: c.seq, restockItems: c.restockItems })),
            },
            at: now,
          });
          return { returnId: ret.id };
        },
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

/** Checks the admin's amounts against the proposal and turns them into calls. */
export function plan(
  proposal: Proposal,
  input: RefundReturnInput["lines"],
  shippingCents: number,
): PlannedRefundCall[] {
  const asked = new Map(input.map((line) => [line.returnItemId, line.amountCents]));
  if (asked.size !== input.length || asked.size !== proposal.lines.length) {
    throw new AppError("BAD_REQUEST", "errors.returns.refundLines");
  }
  const over = () =>
    new AppError("CONFLICT", "errors.returns.overRefund", undefined, {
      params: { max: formatMax(proposal.refundableCents, proposal.basis.currency) },
    });
  const lines = proposal.lines.map(({ item, wooLineItemId, amount }): PlannedRefundLine => {
    const cents = asked.get(item.id);
    if (cents === undefined) throw new AppError("BAD_REQUEST", "errors.returns.refundLines");
    if (cents > amountTotal(amount)) throw over();
    return {
      wooLineItemId,
      quantity: item.quantity,
      amount: scaleAmount(amount, cents),
      restock: item.restock,
    };
  });
  const { shipping } = proposal.basis;
  if (shippingCents > proposal.shippingMaxCents) throw over();
  const calls = planRefundCalls(
    lines,
    shipping && shippingCents > 0
      ? { wooLineItemId: shipping.id, ...scaleAmount(shipping, shippingCents) }
      : null,
  );
  if (calls.length === 0) throw new AppError("CONFLICT", "errors.returns.nothingToRefund");
  return calls;
}

// ---- The job -------------------------------------------------------------------------------------

/** Kinds worth another try: the store may be back soon. Everything else needs a person. */
const transientKinds: readonly StoreErrorKind[] = ["unreachable", "rateLimited", "badResponse"];

export type ReturnRefundResult =
  | { outcome: "skipped" }
  | { outcome: "succeeded"; wooRefundId: number; closed: boolean }
  | { outcome: "failed"; messageKey: ErrorCode };

/** The message key a failed call shows: a refusal names the refund, the rest the store's error. */
const failureKey = (error: StoreError): ErrorCode =>
  error.kind === "rejected" ? "errors.returns.refundDeclined" : error.messageKey;

/**
 * Makes one WooCommerce refund call (`return.refund`): a refund already carrying the call's marker
 * is ours from an earlier try, so it is taken instead of posting again. A transient store failure
 * is rethrown for pg-boss to retry; a refusal, or the last attempt, ends the row FAILED.
 */
export async function makeReturnRefund(
  db: Db,
  store: StoreAdapter | null,
  { refundId }: { refundId: string },
  { finalAttempt = false, now = new Date() }: { finalAttempt?: boolean; now?: Date } = {},
): Promise<ReturnRefundResult> {
  const row = await db.returnRefund.findUnique({
    where: { id: refundId },
    select: {
      status: true,
      seq: true,
      restockItems: true,
      amountCents: true,
      lines: true,
      reason: true,
      return: {
        select: {
          id: true,
          rmaNumber: true,
          orderId: true,
          order: { select: { wooOrderId: true } },
        },
      },
    },
  });
  if (row?.status !== "PENDING") return { outcome: "skipped" };
  await db.returnRefund.update({ where: { id: refundId }, data: { attempts: { increment: 1 } } });
  const ret = row.return;
  const marker = refundMarker(ret.rmaNumber, row.seq);

  let wooRefundId: number;
  try {
    if (!store) throw new StoreError("unauthorized", "WooCommerce isn't configured");
    const wooOrderId = ret.order.wooOrderId;
    const earlier = (await store.listRefunds(wooOrderId)).find((r) => r.reason.endsWith(marker));
    wooRefundId = earlier
      ? earlier.id
      : (
          await store.createRefund(wooOrderId, {
            amountCents: row.amountCents,
            reason: refundReason(row.reason, ret.rmaNumber, row.seq),
            // Only with money: WooCommerce asks the gateway even for 0, and a gateway that
            // can't refund (cash on delivery) would refuse a restock-only call.
            apiRefund: row.amountCents > 0,
            restockItems: row.restockItems,
            lineItems: (row.lines as unknown as StoredRefundLine[]).map(
              (line): RefundLineInput => ({
                id: line.wooLineItemId,
                quantity: line.quantity,
                refundCents: line.refundCents,
                taxes: line.taxes,
              }),
            ),
          })
        ).id;
  } catch (error) {
    // Anything but a store failure is a bug or the database: retry it, and end FAILED on the last.
    if (!(error instanceof StoreError) && !finalAttempt) throw error;
    const messageKey: ErrorCode =
      error instanceof StoreError ? failureKey(error) : "errors.internal";
    if (error instanceof StoreError && transientKinds.includes(error.kind) && !finalAttempt) {
      await db.returnRefund.update({ where: { id: refundId }, data: { error: messageKey } });
      throw error;
    }
    await db.$transaction(async (tx) => {
      await tx.returnRefund.update({
        where: { id: refundId },
        data: { status: "FAILED", error: messageKey },
      });
      await recordAudit(tx, returnsActor, {
        entityType: "ReturnRequest",
        entityId: ret.id,
        orderId: ret.orderId,
        action: "return.refund.failed",
        after: { rmaNumber: ret.rmaNumber, seq: row.seq, error: messageKey },
        at: now,
      });
    });
    return { outcome: "failed", messageKey };
  }

  const closed = await db.$transaction(async (tx) => {
    await lockOrder(tx, ret.orderId);
    await tx.returnRefund.update({
      where: { id: refundId },
      data: { status: "SUCCEEDED", wooRefundId, error: null },
    });
    return closeIfRefunded(tx, ret.id, now);
  });
  return { outcome: "succeeded", wooRefundId, closed };
}

/**
 * Closes the return once every refund row has succeeded: `CLOSED`, `closedAt`, and `restockedAt`
 * on its restock lines when a restock call went through. False while a call is still to come.
 * Call under the order lock.
 */
export async function closeIfRefunded(tx: DbTx, returnId: string, now: Date): Promise<boolean> {
  const ret = await tx.returnRequest.findUniqueOrThrow({
    where: { id: returnId },
    select: {
      status: true,
      rmaNumber: true,
      orderId: true,
      refunds: {
        select: { status: true, restockItems: true, amountCents: true, wooRefundId: true },
      },
    },
  });
  if (ret.refunds.length === 0) return false;
  if (ret.status === "CLOSED" || ret.status === "REJECTED") {
    // Ended by an admin (close.ts), its restock call the only one left to go through (other calls
    // may have failed): mark the lines once it has.
    if (ret.refunds.some((r) => r.restockItems && r.status === "SUCCEEDED")) {
      await markRestocked(tx, returnId, now);
    }
    return true;
  }
  if (ret.refunds.some((r) => r.status !== "SUCCEEDED")) return false;
  assertReturnTransition(ret.status, "CLOSED");
  await tx.returnRequest.update({
    where: { id: returnId },
    data: { status: "CLOSED", closedAt: now },
  });
  if (ret.refunds.some((r) => r.restockItems)) await markRestocked(tx, returnId, now);
  await recordAudit(tx, returnsActor, {
    entityType: "ReturnRequest",
    entityId: returnId,
    orderId: ret.orderId,
    action: "return.refunded",
    before: { status: ret.status },
    after: {
      rmaNumber: ret.rmaNumber,
      status: "CLOSED",
      amountCents: ret.refunds.reduce((sum, r) => sum + r.amountCents, 0),
      wooRefundIds: ret.refunds.map((r) => r.wooRefundId),
    },
    at: now,
  });
  return true;
}

/** Marks a return's restock lines back on the shelf (`restockedAt`), once. */
export const markRestocked = (tx: DbTx, returnId: string, now: Date) =>
  tx.returnItem.updateMany({
    where: { returnId, restock: true, restockedAt: null },
    data: { restockedAt: now },
  });

/** The worker's entry point: the configured store, then `makeReturnRefund`. */
export async function runReturnRefundJob(
  db: Db,
  payload: { refundId: string },
  options: { finalAttempt?: boolean } = {},
): Promise<ReturnRefundResult> {
  return makeReturnRefund(db, await configuredStore(db), payload, options);
}
