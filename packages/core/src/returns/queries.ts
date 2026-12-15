import type {
  GetReturnInput,
  OrderReturns,
  OrderReturnsInput,
  ReturnView,
} from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import { notFound } from "../errors";
import { type LotRuleSettings, lotRuleProductSelect, needsLot } from "../lumexia/needs-lot";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import { toNumber } from "../units";
import { isSoldAsLine } from "../workflow/floor-lines";
import { displayName, nameFields } from "../workflow/people";
import { lineReturns } from "./lines";

// Reads (SPEC-returns "Reads"). Anyone who can read orders sees an order's returns.

/** What a line's lot fields are read from: its product's lot rule and the lots its boxes hold. */
const lineLotSelect = {
  kitId: true,
  product: { select: lotRuleProductSelect },
  packageItems: {
    where: { package: { discardedAt: null } },
    select: { lots: { where: { lotNumber: { not: null } }, select: { lotNumber: true } } },
  },
} as const satisfies Prisma.OrderItemSelect;

type LineLots = Prisma.OrderItemGetPayload<{ select: typeof lineLotSelect }>;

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
  receivedBy: { select: nameFields },
  refunds: {
    orderBy: { seq: "asc" },
    select: {
      id: true,
      seq: true,
      restockItems: true,
      amountCents: true,
      shippingCents: true,
      status: true,
      wooRefundId: true,
      error: true,
      createdAt: true,
    },
  },
  items: {
    orderBy: { id: "asc" },
    include: {
      orderItem: {
        // The lots its live boxes hold (SPEC-lumexia): one is the receive screen's prefill.
        select: { name: true, sku: true, ...lineLotSelect },
      },
    },
  },
} as const satisfies Prisma.ReturnRequestInclude;

type ReturnRow = Prisma.ReturnRequestGetPayload<{ include: typeof returnInclude }>;

/** A store line whose product needs a lot; a kit's sold-as line never does (its components might). */
const lotTracked = (line: Pick<LineLots, "kitId" | "product">, settings: LotRuleSettings) =>
  !isSoldAsLine(line) && line.product !== null && needsLot(line.product, settings);

/** The one lot number the order's boxes hold for a line, or null for none or several. */
function packedLotCode(line: Pick<LineLots, "packageItems">): string | null {
  const lots = new Set(line.packageItems.flatMap((box) => box.lots.map((lot) => lot.lotNumber)));
  const [only] = lots;
  return lots.size === 1 && only ? only : null;
}

function toReturnView(row: ReturnRow, settings: LotRuleSettings): ReturnView {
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
    receivedBy: row.receivedBy ? { name: displayName(row.receivedBy) } : null,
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
      lotTracked: lotTracked(item.orderItem, settings),
      packedLotCode: packedLotCode(item.orderItem),
    })),
    labels: row.labels.map(({ storageKey, ...label }) => ({
      ...label,
      downloadable: label.status === "ACTIVE" && storageKey !== null,
    })),
    parcelDefault: first ? { boxId: first.boxId, weightOz: toNumber(first.weightOz) } : null,
    refunds: row.refunds,
  };
}

/** The return as the API shows it; no permission check (callers have made theirs). */
export async function loadReturn(tx: Db | DbTx, returnId: string): Promise<ReturnView> {
  const row = await tx.returnRequest.findUnique({
    where: { id: returnId },
    include: returnInclude,
  });
  if (!row) throw notFound();
  return toReturnView(row, await loadSettings(tx));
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
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { status: true, number: true, customerName: true },
  });
  if (!order) throw notFound();
  const [rows, lines, lots, settings] = await Promise.all([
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
    db.orderItem.findMany({
      where: { orderId, wooLineItemId: { not: null } },
      select: { id: true, ...lineLotSelect },
    }),
    loadSettings(db),
  ]);
  const lotsById = new Map(lots.map((line) => [line.id, line]));
  return {
    orderNumber: order.number,
    customerName: order.customerName,
    returns: rows.map(({ items, ...row }) => ({
      ...row,
      units: items.reduce((n, item) => n + item.quantity, 0),
    })),
    lines: lines.map((line) => {
      const lot = lotsById.get(line.orderItemId);
      return {
        ...line,
        lotTracked: lot ? lotTracked(lot, settings) : false,
        packedLotCode: lot ? packedLotCode(lot) : null,
      };
    }),
    canStart: order.status === "COMPLETED",
  };
}
