import type {
  GetReturnInput,
  OrderReturns,
  OrderReturnsInput,
  ReturnView,
} from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import { notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { toNumber } from "../units";
import { displayName, nameFields } from "../workflow/people";
import { lineReturns } from "./lines";

// Reads (SPEC-returns "Reads"). Anyone who can read orders sees an order's returns.

const returnInclude = {
  order: {
    select: {
      number: true,
      customerName: true,
      // The parcel a return label starts from (SPEC-returns "Return labels").
      packages: {
        where: { discardedAt: null },
        orderBy: { number: "asc" },
        take: 1,
        select: { boxId: true, weightOz: true },
      },
    },
  },
  labels: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      status: true,
      provider: true,
      carrierCode: true,
      serviceCode: true,
      trackingNumber: true,
      costCents: true,
      currency: true,
      purchasedAt: true,
      storageKey: true,
      error: true,
    },
  },
  createdBy: { select: nameFields },
  items: {
    orderBy: { id: "asc" },
    include: { orderItem: { select: { name: true, sku: true } } },
  },
} as const satisfies Prisma.ReturnRequestInclude;

type ReturnRow = Prisma.ReturnRequestGetPayload<{ include: typeof returnInclude }>;

function toReturnView(row: ReturnRow): ReturnView {
  const first = row.order.packages[0];
  return {
    id: row.id,
    orderId: row.orderId,
    orderNumber: row.order.number,
    customerName: row.order.customerName,
    rmaNumber: row.rmaNumber,
    status: row.status,
    reason: row.reason,
    prepaidLabel: row.prepaidLabel,
    prepaidReason: row.prepaidReason,
    qualityIssueId: row.qualityIssueId,
    createdBy: row.createdBy ? { name: displayName(row.createdBy) } : null,
    createdAt: row.createdAt,
    receivedAt: row.receivedAt,
    closedAt: row.closedAt,
    closedReason: row.closedReason,
    lines: row.items.map((item) => ({
      id: item.id,
      orderItemId: item.orderItemId,
      name: item.orderItem.name,
      sku: item.orderItem.sku,
      quantity: item.quantity,
      condition: item.condition,
      restock: item.restock,
      lotCode: item.lotCode,
    })),
    labels: row.labels.map(({ storageKey, ...label }) => ({
      ...label,
      downloadable: label.status === "ACTIVE" && storageKey !== null,
    })),
    parcelDefault: first ? { boxId: first.boxId, weightOz: toNumber(first.weightOz) } : null,
  };
}

/** The return as the API shows it; no permission check (callers have made theirs). */
export async function loadReturn(tx: Db | DbTx, returnId: string): Promise<ReturnView> {
  const row = await tx.returnRequest.findUnique({
    where: { id: returnId },
    include: returnInclude,
  });
  if (!row) throw notFound();
  return toReturnView(row);
}

export async function getReturn(db: Db, actor: Actor, { returnId }: GetReturnInput) {
  assertCan(actor, "order.read");
  return loadReturn(db, returnId);
}

/** The order's Returns panel: its returns, newest first, and each store line's returned units. */
export async function orderReturns(
  db: Db,
  actor: Actor,
  { orderId }: OrderReturnsInput,
): Promise<OrderReturns> {
  assertCan(actor, "order.read");
  const order = await db.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!order) throw notFound();
  const [rows, lines] = await Promise.all([
    db.returnRequest.findMany({
      where: { orderId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        rmaNumber: true,
        status: true,
        prepaidLabel: true,
        createdAt: true,
        items: { select: { quantity: true } },
      },
    }),
    lineReturns(db, orderId),
  ]);
  return {
    returns: rows.map(({ items, ...row }) => ({
      ...row,
      units: items.reduce((n, item) => n + item.quantity, 0),
    })),
    lines,
    canStart: order.status === "COMPLETED",
  };
}
