import type { CompleteQaOrderInput, OrderDetail } from "@woolrus/contracts";
import type { Db, DbTx, LabelStatus, Order } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { recordAudit } from "../audit";
import { packageOwner, unitOrders } from "../combine/queries";
import { enqueue } from "../enqueue";
import { AppError, type UnmetCondition } from "../errors";
import { uuidv7 } from "../ids";
import { queues } from "../jobs";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import { missingCustomsByPackage } from "../shipping/customs";
import { toOrderDetails } from "../workflow/detail";
import { isFreight, orderFlow } from "../workflow/flow";
import { evaluateGate, type GateSnapshot, loadGateSnapshot } from "../workflow/gates";
import { notifyOrdersChanged } from "../workflow/notify";
import { completeStage, transition } from "../workflow/service";
import { labelCostCents, needsCostConfirmation } from "./cost-guard";
import type { QaOptions } from "./queries";
import { cheapestPlanCents, selectedRateSets } from "./shipments";
import { lockForQa } from "./verify";

// Complete QA (SPEC-qa "Complete QA"): the request checks the preconditions and records the intent
// to buy; the `labels.purchase` job buys (qa/purchase.ts). One way in: the `orders.completeQa` route.

export type PurchasePackage = {
  number: number;
  /** The selected rate, if there is one. */
  rate: { provider: string; expiresAt: Date | null } | null;
  /** Products missing customs data when the package ships abroad. */
  customsMissing?: readonly string[];
  /** The package's live labels, through its label links. */
  labels: readonly { status: LabelStatus; storageKey: string | null }[];
};

/** An ACTIVE label whose PDF is in our storage: nothing left to buy or copy. */
export const isStored = (l: { status: LabelStatus; storageKey: string | null }) =>
  l.status === "ACTIVE" && l.storageKey !== null;

/** Whether the package still needs a label bought (it has no live one). */
export const needsLabel = (pkg: PurchasePackage) => pkg.labels.length === 0;

const key = (name: string): ErrorCode => `errors.qa.${name}` as ErrorCode;

/**
 * What stops Complete QA from starting: the **verified** gate without its label condition (buying
 * them is the point), a purchase already running, and, for each package still to buy, an expired
 * rate or a provider that's off. Pure, so the screen shows the same list the request enforces.
 */
export function purchasePreconditions({
  gate,
  packages,
  enabledProviders,
  now,
}: {
  gate: readonly UnmetCondition[];
  packages: readonly PurchasePackage[];
  enabledProviders: ReadonlySet<string>;
  now: Date;
}): UnmetCondition[] {
  const conditions = gate.filter((u) => u.messageKey !== "errors.workflow.gate.packageNoLabel");
  if (packages.some((p) => p.labels.some((l) => l.status === "PURCHASING"))) {
    conditions.push({ messageKey: key("purchaseInProgress"), params: {} });
  }
  for (const pkg of packages.filter(needsLabel)) {
    if (!pkg.rate) continue; // the gate already says so
    if (pkg.customsMissing?.length) {
      conditions.push({
        messageKey: key("customsIncomplete"),
        params: { package: pkg.number, products: pkg.customsMissing.join(", ") },
      });
    }
    if (pkg.rate.expiresAt && pkg.rate.expiresAt <= now) {
      conditions.push({ messageKey: key("packageRateExpired"), params: { package: pkg.number } });
    }
    if (!enabledProviders.has(pkg.rate.provider)) {
      conditions.push({ messageKey: key("packageProviderOff"), params: { package: pkg.number } });
    }
  }
  return conditions;
}

/**
 * The order's packages (the lead's, in a combined order) with their live labels, read through the
 * label links, and the selected rate of the rate set covering each (SPEC-shipment-plans "QA").
 */
async function packagesToBuy(tx: DbTx, owner: string) {
  const packages = await tx.package.findMany({
    where: { orderId: owner, discardedAt: null },
    orderBy: { number: "asc" },
    select: {
      id: true,
      number: true,
      box: true,
      lengthIn: true,
      widthIn: true,
      heightIn: true,
      weightOz: true,
      labelLinks: {
        where: { live: true },
        select: { label: { select: { status: true, storageKey: true } } },
      },
    },
  });
  const sets = await selectedRateSets(
    tx,
    packages.map((p) => p.id),
  );
  return {
    sets,
    packages: packages.map((p) => ({
      ...p,
      labels: p.labelLinks.map((l) => l.label),
      // The gate refuses a package two sets cover, so the first is the one.
      rate: sets.find((s) => s.packageIds.includes(p.id))?.rate ?? null,
    })),
  };
}

/** The packages and providers `purchasePreconditions` reads: the lead's, in a combined order. */
async function loadPurchaseInputs(tx: DbTx, orderId: string) {
  const owner = await packageOwner(tx, orderId);
  const [{ packages }, accounts, customsMissing] = await Promise.all([
    packagesToBuy(tx, owner),
    tx.shippingProviderAccount.findMany({ where: { enabled: true }, select: { provider: true } }),
    missingCustomsByPackage(tx, owner),
  ]);
  return {
    packages: packages.map((p) => ({
      number: p.number,
      rate: p.rate,
      customsMissing: customsMissing.get(p.number),
      labels: p.labels,
    })),
    enabledProviders: new Set<string>(accounts.map((a) => a.provider)),
  };
}

/** The unmet preconditions of Complete QA for an order, as the screen and the request see them. */
export async function purchaseConditions(
  tx: DbTx,
  orderId: string,
  now: Date,
  gateSnapshot?: GateSnapshot,
): Promise<UnmetCondition[]> {
  const [inputs, snapshot] = await Promise.all([
    loadPurchaseInputs(tx, orderId),
    gateSnapshot ?? loadGateSnapshot(tx, orderId),
  ]);
  return purchasePreconditions({ gate: evaluateGate("verified", snapshot), now, ...inputs });
}

export type CompleteQaInput = {
  orderId: string;
  expectedVersion: number;
  /** The user answered the cost guard's "Buy anyway?". */
  confirmCost?: boolean;
};

/**
 * Complete QA. In a freight zone it only makes the move, through the zone's QA gate: to Ready, or
 * to Packing when QA comes before packing. No purchase and no cost guard (SPEC-zones). With every package's label bought and stored,
 * it only moves the order to Ready. Otherwise it records a `PURCHASING` label for each selected
 * rate set covering packages without one (a shipment: SPEC-shipment-plans "QA"), with a link row
 * per box, queues `labels.purchase` and returns at once: the job buys the labels and makes the
 * move. A combined order buys one set of labels, on the lead's packages, and the job moves the
 * whole group (SPEC-combined-orders "QA, rates and labels").
 */
export async function completeQaWithLabels(
  db: Db,
  actor: Actor,
  { orderId, expectedVersion, confirmCost = false }: CompleteQaInput,
  { now = new Date() }: QaOptions = {},
): Promise<Order> {
  assertCan(actor, "order.qa");
  assertCan(actor, "label.purchase");
  return db.$transaction(async (tx) => {
    const order = await lockForQa(tx, actor, orderId, now);
    if (order.version !== expectedVersion) throw new AppError("CONFLICT", "errors.workflow.stale");
    // Freight buys nothing: the move only, to Ready, or to Packing when QA comes first.
    if (isFreight(await orderFlow(tx, orderId))) {
      return completeStage(tx, actor, { orderId, expectedVersion, kind: "completeQa" }, { now });
    }

    const unmet = await purchaseConditions(tx, orderId, now);
    if (unmet.length > 0) {
      throw new AppError("CONFLICT", "errors.workflow.gateFailed", undefined, { unmet });
    }

    const { leadId: owner, orderIds: members, groupId } = await unitOrders(tx, orderId);
    const { packages, sets } = await packagesToBuy(tx, owner);
    if (packages.every((p) => p.labels.length > 0 && p.labels.every(isStored))) {
      // The retry after a final move that didn't happen: nothing to buy.
      return transition(
        tx,
        actor,
        { orderId, expectedVersion, to: "READY", kind: "completeQa" },
        { now },
      );
    }

    const [labelCost, settings, charged] = await Promise.all([
      labelCostCents(tx, owner),
      loadSettings(tx),
      tx.order.findMany({
        where: { id: { in: members } },
        select: { shippingChargedCents: true },
      }),
    ]);
    // One label carries every member, so it's weighed against what they paid for shipping together.
    const chargedCents = charged.reduce((sum, o) => sum + o.shippingChargedCents, 0);
    const guard = {
      ratio: settings.labelCostConfirmRatio,
      freeCents: settings.labelCostConfirmFreeCents,
    };
    if (!confirmCost && needsCostConfirmation(labelCost, chargedCents, guard)) {
      throw new AppError("CONFLICT", "errors.qa.costConfirmRequired", undefined, {
        params: { labelCostCents: labelCost, chargedCents },
      });
    }

    const toBuy = packages.filter((p) => p.labels.length === 0);
    const unlabelled = new Set(toBuy.map((p) => p.id));
    // The purchase conditions refused any box without a selected set, so these cover `toBuy`.
    const shipments = sets.filter((set) => set.packageIds.every((id) => unlabelled.has(id)));
    const plan = await tx.order.findUniqueOrThrow({
      where: { id: owner },
      select: { planSelectionReason: true, planSelectionNote: true },
    });
    for (const { packageIds, rate } of shipments) {
      const [first, ...others] = packageIds;
      // The old form (`packageId` = the first box) until the contract migration: a trigger adds
      // the first box's link; the others are linked here, in the same transaction.
      const label = await tx.shippingLabel.create({
        data: {
          packageId: first,
          orderId: owner,
          status: "PURCHASING",
          provider: rate.provider,
          idempotencyKey: uuidv7(),
          carrierId: rate.carrierId,
          serviceId: rate.serviceId,
          carrierCode: rate.carrierCode,
          serviceCode: rate.serviceCode,
          quotedAmountCents: rate.amountCents,
          // Set with the intent, so a failed or reconciled purchase still says what it was bought
          // from (SPEC-rate-history decision 1). Null for rates older than the quote log.
          rateQuoteId: rate.quoteId,
          // A pricier plan's reason covers every shipment in it; otherwise the rate's own.
          selectionReason: plan.planSelectionReason ?? rate.selectionReason,
          selectionNote: plan.planSelectionReason ? plan.planSelectionNote : rate.selectionNote,
          currency: rate.currency,
          purchasedById: actor.userId,
        },
      });
      if (others.length > 0) {
        await tx.shippingLabelPackage.createMany({
          data: others.map((packageId, i) => ({ labelId: label.id, packageId, position: i + 2 })),
        });
      }
    }

    // What was bought against the cheapest plan: labels already live count in both.
    const keptCents = labelCost - shipments.reduce((sum, s) => sum + s.rate.amountCents, 0);
    const cheapest = await cheapestPlanCents(tx, owner, toBuy, now);
    await tx.order.update({
      where: { id: owner },
      data: {
        chosenPlanCents: labelCost,
        cheapestPlanCents: cheapest === null ? null : keptCents + cheapest,
      },
    });

    await tx.order.updateMany({
      where: { id: { in: members } },
      data: { version: { increment: 1 }, claimedAt: now },
    });
    if (groupId) {
      await tx.orderGroup.update({ where: { id: groupId }, data: { version: { increment: 1 } } });
    }
    const updated = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    await recordAudit(tx, actor, {
      entityType: "Order",
      entityId: orderId,
      action: "labels.purchaseRequested",
      orderId,
      after: {
        packages: toBuy.map((p) => p.number),
        shipments: shipments.map((set) => set.key),
        costConfirmed: confirmCost && needsCostConfirmation(labelCost, chargedCents, guard),
        labelCostCents: labelCost,
        chargedCents,
      },
      at: now,
    });
    if (actor.userId !== null) {
      await enqueue(
        tx,
        queues.labelsPurchase,
        { orderId: owner, requestedById: actor.userId },
        { singletonKey: owner },
      );
    }
    await notifyOrdersChanged(
      tx,
      members.map((id) => ({ id, status: order.status })),
    );
    return updated;
  });
}

/** The `orders.completeQa` handler: Complete QA, answered as the order's API shape. */
export async function completeQaOrder(
  db: Db,
  actor: Actor,
  { id, expectedVersion, confirmCost }: CompleteQaOrderInput,
): Promise<OrderDetail> {
  const order = await completeQaWithLabels(db, actor, {
    orderId: id,
    expectedVersion,
    confirmCost,
  });
  const [detail] = await toOrderDetails(db, [order]);
  return detail as OrderDetail;
}
