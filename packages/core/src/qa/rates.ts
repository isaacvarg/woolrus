import {
  type QaResult,
  RateSelectionNote,
  type RateSelectionReason,
  type SelectRateInput,
  type SetRateSelectionReasonInput,
} from "@woolrus/contracts";
import type { Db, DbTx, ShippingRate } from "@woolrus/db";
import type { ProviderId } from "../adapters/shipping/provider";
import { recordAudit } from "../audit";
import { cheapestPurchasable } from "../carriers/compare";
import { assertPlan } from "../carriers/plan-check";
import { quoteOnlyProviders } from "../carriers/rates";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { touchClaim } from "../workflow/claims";
import { notifyOrderChanged } from "../workflow/notify";
import { type QaOptions, qaResult } from "./queries";
import { labelledPackageIds, rateSetPackages, selectedRateSets } from "./shipments";
import { lockForQa } from "./verify";

// Rate choice (SPEC-qa "Rate selection"). Like verification, it doesn't bump Order.version.

const snapshot = (rate: { id: string; amountCents: number; serviceName: string }) => ({
  rateId: rate.id,
  amountCents: rate.amountCents,
  serviceName: rate.serviceName,
});

/**
 * A note only explains "Other", and is 1–200 characters once trimmed. The contract checks both;
 * core does too because it's called directly (jobs, scripts) and the column has no limit.
 */
function assertNote(reason: RateSelectionReason | null | undefined, note: string | undefined) {
  if (note === undefined) return;
  if (reason !== "OTHER") throw new AppError("BAD_REQUEST", "errors.qa.reasonNoteNeedsOther");
  if (!RateSelectionNote.safeParse(note).success) {
    throw new AppError("BAD_REQUEST", "errors.field.invalid");
  }
}

/**
 * Locks the rate set's order for a rate choice: in QA, claimed by the actor, and none of the set's
 * packages with a live label. Returns the order, the set's packages and its rates.
 */
async function lockForRateChoice(tx: DbTx, actor: Actor, rateSetId: string, now: Date) {
  const set = await rateSetPackages(tx, rateSetId);
  if (!set) throw notFound();
  const order = await lockForQa(tx, actor, set.orderId, now);
  // Read after the lock, so a refresh or a purchase can't slip in between.
  if ((await labelledPackageIds(tx, set.packageIds)).size > 0) {
    throw new AppError("CONFLICT", "errors.qa.packageHasLabel");
  }
  const rates = await tx.shippingRate.findMany({ where: { rateSetId } });
  return { order, packageIds: set.packageIds, rates, quoteOnly: await quoteOnlyProviders(tx) };
}

/**
 * The selection just made must still be a plan: no package of the order's unlabelled ones in two
 * selected sets, and no selected set reaching a labelled one. A package may still wait for a rate.
 */
async function assertSelectionIsPlan(tx: DbTx, ownerId: string) {
  const packages = await tx.package.findMany({
    where: { orderId: ownerId, discardedAt: null },
    select: { id: true },
  });
  const ids = packages.map((p) => p.id);
  const labelled = await labelledPackageIds(tx, ids);
  const open = ids.filter((id) => !labelled.has(id));
  assertPlan(open, await selectedRateSets(tx, open), { allowUncovered: true });
}

/** A reason is only for a rate that isn't the cheapest one that can be bought, so the data stays clean. */
function assertReasonNeeded(
  rate: ShippingRate,
  rates: ShippingRate[],
  quoteOnly: ReadonlySet<ProviderId>,
) {
  if (cheapestPurchasable(rates, quoteOnly)?.id === rate.id) {
    throw new AppError("CONFLICT", "errors.qa.reasonNotNeeded");
  }
}

/** `assertNote` has already refused a note without OTHER. */
const reasonFields = (reason: RateSelectionReason | null, note: string | undefined) => ({
  selectionReason: reason,
  selectionNote: note?.trim() ?? null,
});

/**
 * Selects `rateId` for the rate set, leaving exactly one selected, with QA's optional reason
 * (SPEC-rate-history "Choice and purchase"); the reason of the rate it replaces is cleared.
 * Refused for an expired rate, a quote-only rate, a rate of another set, a set with a labelled
 * package, a selection that would cover a package twice, or a reason on the cheapest rate. Choosing the selected rate again changes and audits
 * nothing, unless it brings a reason.
 */
export async function selectRate(
  db: Db,
  actor: Actor,
  { rateSetId, rateId, reason, note }: SelectRateInput,
  { now = new Date() }: QaOptions = {},
): Promise<QaResult> {
  assertCan(actor, "order.qa");
  assertNote(reason, note);
  return db.$transaction(async (tx) => {
    const { order, packageIds, rates, quoteOnly } = await lockForRateChoice(
      tx,
      actor,
      rateSetId,
      now,
    );
    const rate = rates.find((r) => r.id === rateId);
    if (!rate) throw notFound();
    if (rate.expiresAt && rate.expiresAt <= now) {
      throw new AppError("CONFLICT", "errors.qa.rateExpired");
    }
    if (quoteOnly.has(rate.provider)) {
      throw new AppError("CONFLICT", "errors.qa.rateQuoteOnly");
    }
    if (reason) assertReasonNeeded(rate, rates, quoteOnly);

    if (!rate.selected) {
      const previous = rates.find((r) => r.selected);
      // Unselect first: one selected rate per set is a unique index.
      await tx.shippingRate.updateMany({
        where: { rateSetId, selected: true },
        data: { selected: false, selectionReason: null, selectionNote: null },
      });
      await tx.shippingRate.update({
        where: { id: rate.id },
        data: { selected: true, ...reasonFields(reason ?? null, note) },
      });
      if (!previous) await assertSelectionIsPlan(tx, order.id);
      // QA chose: the groups job offers its plans from now on instead of applying them.
      await tx.order.update({
        where: { id: order.id },
        data: { planChosenById: actor.userId, planChosenAt: now },
      });
      await recordAudit(tx, actor, {
        // The timeline targets a rate's box: the set's first package.
        entityType: "Package",
        entityId: packageIds[0] as string,
        action: "rate.select",
        orderId: order.id,
        before: previous ? snapshot(previous) : undefined,
        after: { ...snapshot(rate), reason: reason ?? null, rateSetId, packageIds },
        at: now,
      });
    } else if (
      !reason ||
      !(await saveReason(tx, actor, order.id, packageIds, rate, reason, note, now))
    ) {
      return qaResult(tx, order.id);
    }
    await touchClaim(tx, actor, order.id, { now });
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return qaResult(tx, order.id);
  });
}

/** Stores and audits the reason; false (and nothing written) when it's what's stored already. */
async function saveReason(
  tx: DbTx,
  actor: Actor,
  orderId: string,
  packageIds: readonly string[],
  rate: ShippingRate,
  reason: RateSelectionReason | null,
  note: string | undefined,
  now: Date,
): Promise<boolean> {
  const fields = reasonFields(reason, note);
  if (
    fields.selectionReason === rate.selectionReason &&
    fields.selectionNote === rate.selectionNote
  ) {
    return false;
  }
  await tx.shippingRate.update({ where: { id: rate.id }, data: fields });
  await recordAudit(tx, actor, {
    entityType: "Package",
    entityId: packageIds[0] as string,
    action: "rate.reason",
    orderId,
    before: { rateId: rate.id, reason: rate.selectionReason },
    after: { rateId: rate.id, reason: fields.selectionReason, rateSetId: rate.rateSetId },
    at: now,
  });
  return true;
}

/**
 * Adds, changes or (with null) clears why the set's selected rate isn't the cheapest, without
 * selecting again. Same preconditions as `selectRate`. Audited as `rate.reason`.
 */
export async function setRateSelectionReason(
  db: Db,
  actor: Actor,
  { rateSetId, rateId, reason, note }: SetRateSelectionReasonInput,
  { now = new Date() }: QaOptions = {},
): Promise<QaResult> {
  assertCan(actor, "order.qa");
  assertNote(reason, note);
  return db.$transaction(async (tx) => {
    const { order, packageIds, rates, quoteOnly } = await lockForRateChoice(
      tx,
      actor,
      rateSetId,
      now,
    );
    const rate = rates.find((r) => r.selected);
    if (!rate) throw new AppError("CONFLICT", "errors.qa.noRateSelected");
    // A reason picked for one rate never lands on another selected since.
    if (rate.id !== rateId) throw new AppError("CONFLICT", "errors.qa.rateNoLongerSelected");
    if (reason) assertReasonNeeded(rate, rates, quoteOnly);
    if (!(await saveReason(tx, actor, order.id, packageIds, rate, reason, note, now)))
      return qaResult(tx, order.id);
    await touchClaim(tx, actor, order.id, { now });
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return qaResult(tx, order.id);
  });
}
