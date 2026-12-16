import type {
  RepackBlockedLabel,
  RepackInput,
  RepackOrderResult,
  RepackResult,
} from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { packageOwners } from "../combine/queries";
import { AppError } from "../errors";
import { linkIssueToRepack } from "../exceptions/issues";
import { storedResult } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { type VoidLabelOptions, voidLabelStep } from "../qa/labels";
import { liveLabelStatuses } from "../workflow/gates";
import { lockUnit } from "../workflow/lock";
import { repack } from "../workflow/service";
import { byFirstBox, firstBox, labelBoxes } from "./label-links";

// Repack (SPEC-shipping "Repack", FR-SHIP-08, SRS §7.1 #6): void every live label at its provider,
// and only when none is left live move the order back to Packing. Labels are never deleted.
// A combined order repacks as one: its labels are the lead's, and the whole group goes back to
// Packing (SPEC-combined-orders "Shipping and Woo push").

const PROCEDURE = "shipping.repack";
/** Labels a void can be attempted for; a PURCHASING one has nothing to void yet. */
const voidable = ["ACTIVE", "VOID_REQUESTED", "VOID_REJECTED"];
const illegal = "errors.workflow.illegalTransition";

export type RepackOptions = VoidLabelOptions;

const liveLabels = async (db: Db, orderId: string) =>
  byFirstBox(
    await db.shippingLabel.findMany({
      where: { status: { in: [...liveLabelStatuses] }, orderId },
      select: { id: true, status: true, error: true, createdAt: true, ...labelBoxes },
    }),
  );

/**
 * Asks the provider to void every live label of `owner` (the order the labels are on), each on its
 * own, and returns the ones still live with why. Empty means nothing is live any more.
 */
export async function voidLiveLabels(
  db: Db,
  actor: Actor,
  { owner, reason }: { owner: string; reason: string },
  options: VoidLabelOptions,
): Promise<RepackBlockedLabel[]> {
  const failures = new Map<string, string>();
  for (const label of await liveLabels(db, owner)) {
    if (!voidable.includes(label.status)) continue;
    try {
      await voidLabelStep(db, actor, { labelId: label.id, reason }, options);
    } catch (cause) {
      // A rejected void is a status, not an error; anything thrown leaves the label as it was.
      if (!(cause instanceof AppError)) throw cause;
      failures.set(label.id, cause.messageKey);
    }
  }
  return (await liveLabels(db, owner)).map((l) => ({
    labelId: l.id,
    packageNumber: firstBox(l),
    status: l.status,
    error: failures.get(l.id) ?? l.error,
  }));
}

/** Drops every rate set covering these packages (SPEC-shipment-plans), so QA fetches fresh rates. */
export async function clearRates(tx: DbTx, packageIds: string[]): Promise<void> {
  await tx.shippingRate.deleteMany({
    where: { rateSet: { packages: { some: { packageId: { in: packageIds } } } } },
  });
  await tx.package.updateMany({
    where: { id: { in: packageIds } },
    data: { ratesStatus: "NONE", ratesFetchedAt: null },
  });
}

/** Back in Packing, what QA verified in these packages no longer stands. */
export async function clearVerification(tx: DbTx, packageIds: string[]): Promise<void> {
  await tx.packageItem.updateMany({
    where: { packageId: { in: packageIds } },
    data: { qaVerifiedQuantity: 0, qaVerifiedAt: null, qaVerifiedById: null },
  });
}

/**
 * Sends Ready orders back to Packing, 1–10 at a time, each on its own: an order whose void is
 * rejected or doesn't answer stays in Ready and the result names the package and why. Replays
 * return the first answer.
 */
export async function repackOrders(
  db: Db,
  actor: Actor,
  { orderIds, reason, issueId, idempotencyKey }: RepackInput,
  options: RepackOptions = {},
): Promise<RepackResult> {
  assertCan(actor, "order.repack");
  const previous = await db.$transaction((tx) =>
    storedResult<RepackResult>(tx, idempotencyKey, PROCEDURE, actor),
  );
  if (previous) return previous;

  // One run per unit: members of one combined order share its answer.
  const owners = await packageOwners(db, orderIds);
  const units = new Map<string, Promise<RepackOrderResult>>();
  for (const orderId of orderIds) {
    const owner = owners.get(orderId) ?? orderId;
    if (!units.has(owner)) {
      units.set(owner, repackOne(db, actor, orderId, owner, reason, issueId, options));
    }
  }
  const orders = await Promise.all(
    orderIds.map(async (orderId) => ({
      ...(await (units.get(owners.get(orderId) ?? orderId) as Promise<RepackOrderResult>)),
      orderId,
    })),
  );
  const result: RepackResult = { orders };
  await db.idempotentRequest.upsert({
    where: { key: idempotencyKey },
    create: { key: idempotencyKey, procedure: PROCEDURE, userId: actor.userId, response: result },
    update: {},
  });
  return result;
}

/** Repacks `orderId`'s unit; `owner` is the order its packages and labels are on (its lead). */
async function repackOne(
  db: Db,
  actor: Actor,
  orderId: string,
  owner: string,
  reason: string,
  issueId: string | undefined,
  options: RepackOptions,
): Promise<RepackOrderResult> {
  const refuse = (error: string, blocked: RepackBlockedLabel[] = []): RepackOrderResult => ({
    orderId,
    repacked: false,
    error,
    blocked,
  });
  const found = await db.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!found) return refuse("errors.notFound");
  if (found.status !== "READY") return refuse(illegal);

  const blocked = await voidLiveLabels(db, actor, { owner, reason }, options);
  if (blocked.length > 0) return { orderId, repacked: false, error: null, blocked };

  const now = options.now ?? new Date();
  try {
    await db.$transaction(async (tx) => {
      const { order } = await lockUnit(tx, orderId);
      if (order.status !== "READY") throw new AppError("CONFLICT", illegal);
      const packages = await tx.package.findMany({
        where: { orderId: owner },
        select: {
          id: true,
          labelLinks: {
            where: { label: { status: "VOIDED" } },
            orderBy: { label: { createdAt: "asc" } },
            select: { labelId: true },
          },
        },
        orderBy: { number: "asc" },
      });
      const packageIds = packages.map((p) => p.id);
      await clearRates(tx, packageIds);
      await clearVerification(tx, packageIds);
      await repack(tx, actor, { orderId, expectedVersion: order.version, reason }, { now });
      if (issueId) {
        const issue = await tx.qualityIssue.findUnique({
          where: { id: issueId },
          select: { packageId: true },
        });
        const own = packages.find((p) => p.id === issue?.packageId)?.labelLinks[0];
        const labelId =
          own?.labelId ??
          (
            await tx.shippingLabel.findFirst({
              where: { status: "VOIDED", orderId: owner },
              orderBy: { createdAt: "asc" },
              select: { id: true },
            })
          )?.id;
        if (labelId) await linkIssueToRepack(tx, actor, { issueId, labelId }, { now });
      }
    });
  } catch (cause) {
    if (cause instanceof AppError) return refuse(cause.messageKey);
    throw cause;
  }
  return { orderId, repacked: true, error: null, blocked: [] };
}
