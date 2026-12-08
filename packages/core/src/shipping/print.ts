import type { CreateLabelPrintInput, LabelPrintResult, PrintableLabel } from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import { PDFDocument } from "pdf-lib";
import type { ObjectStorage } from "../adapters/storage/storage";
import { recordAudit } from "../audit";
import { packageOwner, packageOwners } from "../combine/queries";
import { AppError, notFound } from "../errors";
import { withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import { boxesOf, firstBox, keptLabelsOf, labelBoxes } from "./label-links";

// Printing labels (SPEC-shipping "Print", FR-SHIP-11, SRS §7.1 #2). Two steps: `createLabelPrint`
// records the print and counts it; the GET route then streams the merged PDF with no side effects,
// so a prefetch can never count a print and printing never changes an order's status.

const PRINTABLE_ORDER = ["READY", "COMPLETED"] as const;
/** A print can be fetched for a day; after that the button must be pressed again. */
export const PRINT_TTL_MS = 24 * 60 * 60_000;

const unprintable = () => new AppError("CONFLICT", "errors.shipping.notPrintable");

/**
 * When each order entered Ready, i.e. QA finished: its latest move to Ready, or its status time
 * if its history has none. A Completed order's status time is when it shipped, hence the history.
 */
async function readyTimes(tx: DbTx, orderIds: string[]): Promise<Map<string, number>> {
  const [orders, events] = await Promise.all([
    tx.order.findMany({
      where: { id: { in: orderIds } },
      select: { id: true, statusChangedAt: true },
    }),
    tx.orderStageEvent.groupBy({
      by: ["orderId"],
      where: { orderId: { in: orderIds }, toStatus: "READY" },
      _max: { at: true },
    }),
  ]);
  const moved = new Map(events.map((e) => [e.orderId, e._max.at]));
  return new Map(orders.map((o) => [o.id, (moved.get(o.id) ?? o.statusChangedAt).getTime()]));
}

/**
 * Records a print of every `ACTIVE` label of `orderIds` (in the order QA finished them, oldest or
 * newest first per `Settings.readyQueueOrder`, then package number), or of `labelIds` (in the given
 * order), and bumps each label's count. Replays return the first answer.
 *
 * Orders print in QA order whatever order they were selected in: QA leaves the boxes on the line in
 * that order, so the labels come off the printer in the order they go on (#277).
 */
export async function createLabelPrint(
  db: Db,
  actor: Actor,
  input: CreateLabelPrintInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<LabelPrintResult> {
  assertCan(actor, "label.print");
  return db.$transaction(async (tx) =>
    withIdempotency(tx, input.idempotencyKey, "shipping.createLabelPrint", actor, async () => {
      const where = {
        status: "ACTIVE" as const,
        storageKey: { not: null },
        order: { status: { in: [...PRINTABLE_ORDER] } },
        packages: { some: { package: { discardedAt: null } } },
      };
      const select = { id: true, orderId: true, ...labelBoxes } as const;

      let ordered: { id: string; orderId: string }[];
      if (input.orderIds) {
        // A combined order's labels are on its lead (SPEC-combined-orders): any member prints them.
        const owners = await packageOwners(tx, input.orderIds);
        const owned = [...new Set(input.orderIds.map((id) => owners.get(id) ?? id))];
        const [ready, settings] = await Promise.all([readyTimes(tx, owned), loadSettings(tx)]);
        const sign = settings.readyQueueOrder === "NEWEST_FIRST" ? -1 : 1;
        // Stable: orders that entered Ready together keep the order they were given in.
        const orderIds = owned.toSorted(
          (a, b) => sign * ((ready.get(a) ?? 0) - (ready.get(b) ?? 0)),
        );
        const labels = await tx.shippingLabel.findMany({
          where: { ...where, orderId: { in: orderIds } },
          select,
        });
        const sorted = labels
          .flatMap((l) => (l.orderId ? [{ id: l.id, orderId: l.orderId, n: firstBox(l) }] : []))
          .sort((a, b) => orderIds.indexOf(a.orderId) - orderIds.indexOf(b.orderId) || a.n - b.n);
        // Every order must be printable and have something to print.
        if (new Set(sorted.map((l) => l.orderId)).size !== orderIds.length) throw unprintable();
        ordered = sorted;
      } else {
        const labelIds = [...new Set(input.labelIds ?? [])];
        const labels = await tx.shippingLabel.findMany({
          where: { ...where, id: { in: labelIds } },
          select,
        });
        if (labels.length !== labelIds.length) throw unprintable();
        const byId = new Map(labels.map((l) => [l.id, l]));
        ordered = labelIds.flatMap((id) => {
          const orderId = byId.get(id)?.orderId;
          return orderId ? [{ id, orderId }] : [];
        });
      }

      const ids = ordered.map((l) => l.id);
      const print = await tx.labelPrint.create({
        data: { createdById: actor.userId, labelIds: ids, createdAt: now },
      });
      await tx.shippingLabel.updateMany({
        where: { id: { in: ids } },
        data: { printCount: { increment: 1 }, lastPrintedAt: now },
      });
      for (const orderId of new Set(ordered.map((l) => l.orderId))) {
        await recordAudit(tx, actor, {
          entityType: "Order",
          entityId: orderId,
          action: "label.print",
          orderId,
          after: {
            printId: print.id,
            labelIds: ids.filter((_, i) => ordered[i]?.orderId === orderId),
          },
          at: now,
        });
      }
      return { printId: print.id, labelCount: ids.length };
    }),
  );
}

/**
 * The merged PDF of a print, for the route handler: `label.print`, and the print must be the
 * actor's and under a day old (404 otherwise, so ids can't be probed). Pages are copied as stored.
 */
export async function labelPrintPdf(
  db: Db,
  actor: Actor,
  storage: Pick<ObjectStorage, "get">,
  printId: string,
  { now = new Date() }: { now?: Date } = {},
): Promise<Uint8Array> {
  assertCan(actor, "label.print");
  const print = await db.labelPrint.findUnique({ where: { id: printId } });
  if (
    !print ||
    print.createdById !== actor.userId ||
    now.getTime() - print.createdAt.getTime() > PRINT_TTL_MS
  ) {
    throw notFound();
  }
  const labels = await db.shippingLabel.findMany({
    where: { id: { in: print.labelIds } },
    select: { id: true, storageKey: true },
  });
  const keys = new Map(labels.map((l) => [l.id, l.storageKey]));

  const merged = await PDFDocument.create();
  for (const id of print.labelIds) {
    const key = keys.get(id);
    if (!key) throw notFound();
    const object = await storage.get(key);
    const source = await PDFDocument.load(await new Response(object.body).arrayBuffer());
    for (const page of await merged.copyPages(source, source.getPageIndices()))
      merged.addPage(page);
  }
  return merged.save();
}

/** An order's active, printable labels with their counts, for the Reprint buttons; `label.print`. */
export async function orderPrintableLabels(
  db: Db,
  actor: Actor,
  { orderId }: { orderId: string },
): Promise<PrintableLabel[]> {
  assertCan(actor, "label.print");
  const labels = await db.shippingLabel.findMany({
    where: {
      status: "ACTIVE",
      storageKey: { not: null },
      ...keptLabelsOf(await packageOwner(db, orderId)),
      order: { status: { in: [...PRINTABLE_ORDER] } },
    },
    select: {
      id: true,
      carrierCode: true,
      serviceCode: true,
      trackingNumber: true,
      printCount: true,
      lastPrintedAt: true,
      ...labelBoxes,
    },
  });
  return labels
    .map((l) => {
      const boxes = boxesOf(l);
      return {
        id: l.id,
        packageNumber: firstBox(l),
        packageNumbers: boxes.map((b) => b.number),
        packages: boxes,
        carrierCode: l.carrierCode,
        serviceCode: l.serviceCode,
        trackingNumber: l.trackingNumber,
        printCount: l.printCount,
        lastPrintedAt: l.lastPrintedAt,
      };
    })
    .sort((a, b) => a.packageNumber - b.packageNumber);
}
