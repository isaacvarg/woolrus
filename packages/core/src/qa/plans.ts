import type {
  ListPlansInput,
  QaPlan,
  QaPlans,
  QaResult,
  RateSelectionReason,
  SelectPlanInput,
} from "@woolrus/contracts";
import { RateSelectionNote } from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import type { ProviderId } from "../adapters/shipping/provider";
import { recordAudit } from "../audit";
import { cheapestPurchasable } from "../carriers/compare";
import { parcelShape } from "../carriers/groups";
import { assertPlan } from "../carriers/plan-check";
import {
  choosePlan,
  listPlans as listAllPlans,
  type Plan,
  type PlanPackage,
  type PlanRateSet,
} from "../carriers/plans";
import { parcel, quoteOnlyProviders } from "../carriers/rates";
import { unitOrders } from "../combine/queries";
import { AppError, notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { touchClaim } from "../workflow/claims";
import { notifyOrderChanged } from "../workflow/notify";
import { type QaOptions, qaResult } from "./queries";
import { labelledPackageIds } from "./shipments";
import { lockForQa } from "./verify";

// QA's plans (SPEC-shipment-plans "QA"): the ways to group the boxes without a live label into
// shipments, for the Change dialog, and choosing one. Each shipment ships on its set's cheapest
// purchasable rate, by the same rule (`carriers/plans.ts`) that pre-selects the cheapest plan.

const rateInclude = { service: { select: { label: true } } } as const;

type PlanRate = Prisma.ShippingRateGetPayload<{ include: typeof rateInclude }>;

export type PlanInputs = {
  /** The boxes without a live label, by number. */
  packages: (PlanPackage & { number: number })[];
  /** The rate sets of only those boxes, with their unexpired rates. */
  sets: PlanRateSet<PlanRate>[];
  quoteOnly: ReadonlySet<ProviderId>;
};

/** What the plan rule needs for the order owning the packages (a combined order's lead). */
export async function planInputs(tx: DbTx, ownerId: string, now: Date): Promise<PlanInputs> {
  const rows = await tx.package.findMany({
    where: { orderId: ownerId, discardedAt: null, labelLinks: { none: { live: true } } },
    orderBy: { number: "asc" },
    include: { box: true },
  });
  const ids = rows.map((p) => p.id);
  const [sets, quoteOnly] = await Promise.all([
    ids.length === 0
      ? Promise.resolve([])
      : tx.rateSet.findMany({
          where: {
            orderId: ownerId,
            packages: { some: {}, every: { packageId: { in: ids } } },
          },
          include: {
            packages: { select: { packageId: true } },
            rates: {
              where: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
              include: rateInclude,
            },
          },
        }),
    quoteOnlyProviders(tx),
  ]);
  return {
    packages: rows.map((p) => {
      const size = parcel(p);
      return { id: p.id, number: p.number, ...(size && { shape: parcelShape(size) }) };
    }),
    sets: sets.map((s) => ({
      id: s.id,
      key: s.key,
      packageIds: s.packages.map((m) => m.packageId),
      rates: s.rates,
    })),
    quoteOnly,
  };
}

/** The cheapest plan's total and one label per box's, for the Shipments panel. */
export async function planTotals(tx: DbTx, ownerId: string, now: Date) {
  const { packages, sets, quoteOnly } = await planInputs(tx, ownerId, now);
  if (packages.length === 0) return { cheapestPlanCents: null, oneLabelPerBoxCents: null };
  const choice = choosePlan(packages, sets, quoteOnly);
  return {
    cheapestPlanCents: choice.cheapest?.totalCents ?? null,
    oneLabelPerBoxCents: choice.oneLabelPerBox?.totalCents ?? null,
  };
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join() === [...b].sort().join();

const setIdsOf = (plan: Plan<PlanRate>) => plan.shipments.map((s) => s.set.id);

/** The ids of the rates selected now in `sets`. */
async function selectedRateIds(tx: DbTx, setIds: readonly string[]) {
  const rows = await tx.shippingRate.findMany({
    where: { rateSetId: { in: [...setIds] }, selected: true },
    select: { id: true, rateSetId: true },
  });
  return rows;
}

/**
 * Every plan of the boxes without a live label, cheapest first (up to 8 boxes; above that the 50
 * cheapest plus one label per box), flagging the cheapest, one per box and the one selected now.
 */
export async function listPlans(
  db: DbTx,
  actor: Actor,
  { orderId }: ListPlansInput,
  { now = new Date() }: QaOptions = {},
): Promise<QaPlans> {
  assertCan(actor, "order.read");
  const order = await db.order.findUnique({ where: { id: orderId }, select: { id: true } });
  if (!order) throw notFound();
  const { leadId } = await unitOrders(db, orderId);
  const { packages, sets, quoteOnly } = await planInputs(db, leadId, now);
  if (packages.length === 0) return { plans: [] };
  const plans = listAllPlans(packages, sets, quoteOnly);
  const { cheapest, oneLabelPerBox } = choosePlan(packages, sets, quoteOnly);
  const numbers = new Map(packages.map((p) => [p.id, p.number]));
  const selected = await selectedRateIds(
    db,
    sets.map((s) => s.id),
  );
  const selectedSets = selected.map((r) => r.rateSetId).filter((id) => id !== null);
  return {
    plans: plans.map(
      (plan): QaPlan => ({
        rateSetIds: setIdsOf(plan),
        shipments: plan.shipments.map(({ set, rate }) => ({
          rateSetId: set.id,
          key: set.key,
          packageNumbers: set.packageIds.map((id) => numbers.get(id) ?? 0).sort((a, b) => a - b),
          carrierCode: rate.carrierCode,
          serviceName: rate.service.label ?? rate.serviceName,
          amountCents: rate.amountCents,
        })),
        totalCents: plan.totalCents,
        cheapest: cheapest !== undefined && sameIds(setIdsOf(plan), setIdsOf(cheapest)),
        oneLabelPerBox:
          oneLabelPerBox !== undefined && sameIds(setIdsOf(plan), setIdsOf(oneLabelPerBox)),
        selected: sameIds(setIdsOf(plan), selectedSets),
      }),
    ),
  };
}

/** A note only explains "Other", and is 1–200 characters once trimmed (as for a rate's reason). */
function assertNote(reason: RateSelectionReason | undefined, note: string | undefined) {
  if (note === undefined) return;
  if (reason !== "OTHER") throw new AppError("BAD_REQUEST", "errors.qa.reasonNoteNeedsOther");
  if (!RateSelectionNote.safeParse(note).success) {
    throw new AppError("BAD_REQUEST", "errors.field.invalid");
  }
}

/**
 * Selects a plan: each of `rateSetIds` on its cheapest purchasable rate, every other set of the
 * boxes unselected. The sets must partition the boxes without a live label
 * (`errors.qa.planIncomplete`), none of their boxes may have a live label, and the order must be
 * in QA and claimed by the actor. A reason is only for a plan that isn't the cheapest. Marks the
 * plan as QA's choice, so the groups job no longer replaces it. Audited as `plan.select`; choosing
 * the selected plan again with the same reason changes nothing.
 */
export async function selectPlan(
  db: Db,
  actor: Actor,
  { orderId, rateSetIds, reason, note }: SelectPlanInput,
  { now = new Date() }: QaOptions = {},
): Promise<QaResult> {
  assertCan(actor, "label.purchase");
  assertNote(reason, note);
  return db.$transaction(async (tx) => {
    const order = await lockForQa(tx, actor, orderId, now);
    const { leadId } = await unitOrders(tx, order.id);
    const chosen = await tx.rateSet.findMany({
      where: { id: { in: rateSetIds } },
      select: { id: true, key: true, packages: { select: { packageId: true } } },
    });
    if (chosen.length !== new Set(rateSetIds).size) throw notFound();
    const chosenPackageIds = chosen.flatMap((s) => s.packages.map((m) => m.packageId));
    if ((await labelledPackageIds(tx, chosenPackageIds)).size > 0) {
      throw new AppError("CONFLICT", "errors.qa.packageHasLabel");
    }

    const { packages, sets, quoteOnly } = await planInputs(tx, leadId, now);
    const open = packages.map((p) => p.id);
    // A set of another order, or reaching a discarded box, is "outside" the plan.
    assertPlan(
      open,
      chosen.map((s) => ({ packageIds: s.packages.map((m) => m.packageId) })),
    );
    const shipments = chosen.map((c) => {
      const rate = cheapestPurchasable(sets.find((s) => s.id === c.id)?.rates ?? [], quoteOnly);
      // A set with no purchasable, unexpired rate can't ship.
      if (!rate) throw new AppError("CONFLICT", "errors.qa.planIncomplete");
      return { rate };
    });
    const cheapest = choosePlan(packages, sets, quoteOnly).cheapest;
    const isCheapest = cheapest !== undefined && sameIds(setIdsOf(cheapest), rateSetIds);
    if (reason && isCheapest) throw new AppError("CONFLICT", "errors.qa.reasonNotNeeded");

    const allSetIds = sets.map((s) => s.id);
    const before = await selectedRateIds(tx, allSetIds);
    const rateIds = shipments.map((s) => s.rate.id);
    const planReason = { reason: reason ?? null, note: note?.trim() ?? null };
    const lead = await tx.order.findUniqueOrThrow({
      where: { id: leadId },
      select: { planSelectionReason: true, planSelectionNote: true },
    });
    if (
      sameIds(
        before.map((r) => r.id),
        rateIds,
      ) &&
      lead.planSelectionReason === planReason.reason &&
      lead.planSelectionNote === planReason.note
    ) {
      return qaResult(tx, order.id, { now });
    }

    // Unselect first: one selected rate per set, and (until the contract migration) per package.
    await tx.shippingRate.updateMany({
      where: { rateSetId: { in: allSetIds }, selected: true },
      data: { selected: false, selectionReason: null, selectionNote: null },
    });
    await tx.shippingRate.updateMany({ where: { id: { in: rateIds } }, data: { selected: true } });
    await tx.order.update({
      where: { id: leadId },
      data: {
        planChosenById: actor.userId,
        planChosenAt: now,
        planSelectionReason: planReason.reason,
        planSelectionNote: planReason.note,
      },
    });
    const keyOf = new Map(sets.map((s) => [s.id, s.key]));
    const keys = (ids: readonly (string | null)[]) =>
      ids.map((id) => (id && keyOf.get(id)) ?? "").sort();
    await recordAudit(tx, actor, {
      entityType: "Order",
      entityId: order.id,
      action: "plan.select",
      orderId: order.id,
      before: { keys: keys(before.map((r) => r.rateSetId)) },
      after: {
        keys: keys(rateSetIds),
        rateIds,
        totalCents: shipments.reduce((sum, s) => sum + s.rate.amountCents, 0),
        cheapestPlanCents: cheapest?.totalCents ?? null,
        reason: planReason.reason,
      },
      at: now,
    });
    await touchClaim(tx, actor, order.id, { now });
    await notifyOrderChanged(tx, { id: order.id, status: order.status });
    return qaResult(tx, order.id, { now });
  });
}
