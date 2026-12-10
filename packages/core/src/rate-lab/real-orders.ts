import {
  type QuotedParcel,
  type RateSelectionReason,
  type RealOrders,
  RealOrdersInput,
  type RealOrdersLaneWeek,
  type RealOrdersOrderCost,
  type RealOrdersPackage,
  type RealOrdersReason,
} from "@woolrus/contracts";
import { type DbTx, Prisma } from "@woolrus/db";
import type { z } from "zod";
import { type Actor, assertCan } from "../permissions";
import { byName, DAY_MS, groupBy } from "./shared";

// Rate Lab's Real orders dashboard (SPEC-rate-lab "Real orders"): bought, not voided labels that
// link to their logged quote, compared with the other quotes of the same fetch. One query loads a
// row per label in the range; the filters and figures are plain sums over those rows, except label
// cost vs. charged, which costs each listed order with all its active labels. Picked-up freight
// bookings (SPEC-freight "Spend") add to carrier share only: there is no quote to compare them with.

const DEFAULT_DAYS = 30;
const OVER_MAX = 50;

/** Parsed dashboard filters. */
export type RealOrdersFilters = z.output<typeof RealOrdersInput>;

/** One active label in the range, with its bought quote and its fetch's cheapest. */
export type RealOrderRow = {
  labelId: string;
  purchasedAt: Date;
  reason: RateSelectionReason | null;
  /** What the label cost: the provider's cost, else the quoted amount. */
  costCents: number;
  quoteId: string;
  fetchId: string;
  amountCents: number;
  cheapest: boolean;
  /** Null when the fetch had no purchasable quote to mark. */
  cheapestCents: number | null;
  carrierId: string;
  serviceId: string;
  country: string;
  state: string | null;
  /** The order's ship-to postal code, else its Woo shipping address's. */
  zip: string | null;
  boxId: string | null;
  /** The boxes as quoted, in label order: outer inches (or the package's own size) and ounces. */
  parcels: QuotedParcel[];
  orderId: string;
  orderNumber: string;
  /** The boxes the label covers, in label order ("Boxes 1+2" for a multi-box label). */
  packageNumbers: number[];
  chargedCents: number;
};

/** One picked-up freight booking in the range, on its pickup date. */
export type FreightSpendRow = {
  bookingId: string;
  pickedUpAt: Date;
  carrierId: string;
  costCents: number;
  currency: string;
  pallets: number;
  country: string;
  state: string | null;
  zip: string | null;
  orderId: string;
  orderNumber: string;
};

export type RealOrderNames = {
  carriers: Map<string, string>;
  services: Map<string, { name: string; carrierId: string }>;
  boxes: Map<string, string>;
};

type Range = { from: Date; to: Date };

/** `from`/`to` are whole UTC days, `to` inclusive; without either, the last 30 days up to `now`. */
function range(input: { from?: string; to?: string }, now: Date): Range {
  const to = input.to ? new Date(Date.parse(input.to) + DAY_MS) : now;
  const from = input.from ? new Date(input.from) : new Date(to.getTime() - DEFAULT_DAYS * DAY_MS);
  return { from, to };
}

async function loadRows(
  db: DbTx,
  { from, to }: Range,
  includeFake: boolean,
): Promise<RealOrderRow[]> {
  return db.$queryRaw<RealOrderRow[]>`
    SELECT l.id AS "labelId", l.purchased_at AS "purchasedAt", l.selection_reason AS "reason",
           COALESCE(l.cost_cents, l.quoted_amount_cents, q.amount_cents)::int AS "costCents",
           q.id AS "quoteId", q.fetch_id AS "fetchId", q.amount_cents AS "amountCents",
           q.cheapest, c.amount_cents AS "cheapestCents",
           q.carrier_id AS "carrierId", q.service_id AS "serviceId",
           f.dest_country AS "country", f.dest_state AS "state",
           NULLIF(COALESCE(o.ship_to, o.shipping_address)->>'postalCode', '') AS "zip",
           -- A multi-box label has no one box (SPEC-shipment-plans "Rate history").
           CASE WHEN f.parcel_count = 1 THEN f.box_id END AS "boxId",
           CASE WHEN f.parcel_count > 1 THEN f.parcels
                ELSE jsonb_build_array(jsonb_build_object(
                  'lengthIn', f.length_in, 'widthIn', f.width_in, 'heightIn', f.height_in,
                  'weightOz', f.weight_oz))
           END AS "parcels",
           o.id AS "orderId", o.number AS "orderNumber", lp.numbers AS "packageNumbers",
           o.shipping_charged_cents AS "chargedCents"
    FROM shipping_labels l
    JOIN rate_quotes q ON q.id = l.rate_quote_id
    JOIN rate_fetches f ON f.id = q.fetch_id
    JOIN LATERAL (
      SELECT array_agg(p.number ORDER BY lp.position)::int[] AS numbers
      FROM shipping_label_packages lp JOIN packages p ON p.id = lp.package_id
      WHERE lp.label_id = l.id
    ) lp ON lp.numbers IS NOT NULL
    JOIN orders o ON o.id = l.order_id
    LEFT JOIN rate_quotes c ON c.fetch_id = f.id AND c.cheapest
    WHERE l.status = 'ACTIVE'
      AND l.purchased_at >= ${from} AND l.purchased_at < ${to}
      ${includeFake ? Prisma.empty : Prisma.sql`AND NOT f.fake`}`;
}

/** Picked up in the range; the lane is the order's ship-to, else its Woo shipping address. */
async function loadFreight(db: DbTx, { from, to }: Range): Promise<FreightSpendRow[]> {
  return db.$queryRaw<FreightSpendRow[]>`
    SELECT b.id AS "bookingId", b.picked_up_at AS "pickedUpAt", b.carrier_id AS "carrierId",
           b.cost_cents AS "costCents", b.currency,
           (SELECT COUNT(*) FROM packages p
             WHERE p.order_id = o.id AND p.kind = 'PALLET' AND p.discarded_at IS NULL)::int AS "pallets",
           UPPER(COALESCE(o.ship_to, o.shipping_address)->>'country') AS "country",
           NULLIF(UPPER(COALESCE(o.ship_to, o.shipping_address)->>'state'), '') AS "state",
           NULLIF(COALESCE(o.ship_to, o.shipping_address)->>'postalCode', '') AS "zip",
           o.id AS "orderId", o.number AS "orderNumber"
    FROM freight_bookings b
    JOIN orders o ON o.id = b.order_id
    WHERE b.status = 'PICKED_UP'
      AND b.picked_up_at >= ${from} AND b.picked_up_at < ${to}`;
}

async function loadNames(
  db: DbTx,
  rows: RealOrderRow[],
  freight: FreightSpendRow[],
): Promise<RealOrderNames> {
  const [carriers, freightCarriers, services, boxes] = await Promise.all([
    db.shippingCarrier.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.carrierId))] } },
      select: { id: true, name: true, label: true },
    }),
    db.freightCarrier.findMany({
      where: { id: { in: [...new Set(freight.map((f) => f.carrierId))] } },
      select: { id: true, name: true },
    }),
    db.carrierService.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.serviceId))] } },
      select: { id: true, name: true, label: true, carrierId: true },
    }),
    db.box.findMany({
      where: { id: { in: [...new Set(rows.flatMap((r) => (r.boxId ? [r.boxId] : [])))] } },
      select: { id: true, name: true },
    }),
  ]);
  return {
    carriers: new Map([
      ...carriers.map((c) => [c.id, c.label ?? c.name] as const),
      ...freightCarriers.map((c) => [c.id, c.name] as const),
    ]),
    services: new Map(
      services.map((s) => [s.id, { name: s.label ?? s.name, carrierId: s.carrierId }]),
    ),
    boxes: new Map(boxes.map((b) => [b.id, b.name])),
  };
}

/** A logged parcel without the multi-box fetch's other keys (`packageId`, `boxId`). */
export const quotedParcel = (p: QuotedParcel): QuotedParcel => ({
  lengthIn: Number(p.lengthIn),
  widthIn: Number(p.widthIn),
  heightIn: Number(p.heightIn),
  weightOz: Number(p.weightOz),
});

/** The middle value, or the rounded mean of the two middle ones. */
export function medianCents(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return Math.round(((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2);
}

const sum = (values: readonly number[]) => values.reduce((total, v) => total + v, 0);

/** The Monday (UTC) of the week `at` falls in. */
function weekOf(at: Date): string {
  const day = (at.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}

const overspend = (row: RealOrderRow) =>
  row.cheapest || row.cheapestCents === null ? 0 : Math.max(0, row.amountCents - row.cheapestCents);

function choice(rows: RealOrderRow[]): RealOrders["choice"] {
  const picked = rows.filter((r) => !r.cheapest);
  const byReason: RealOrdersReason[] = [...groupBy(picked, (r) => r.reason)].map(
    ([reason, group]) => ({
      reason,
      packages: group.length,
      overspendCents: sum(group.map(overspend)),
    }),
  );
  byReason.sort(
    (a, b) =>
      b.overspendCents - a.overspendCents || (a.reason ?? "~").localeCompare(b.reason ?? "~"),
  );
  return {
    packages: rows.length,
    onCheapest: rows.length - picked.length,
    notCheapest: picked.length,
    overspendCents: sum(picked.map(overspend)),
    byReason,
  };
}

const bySpend = (
  a: { spendCents: number; name: string },
  b: { spendCents: number; name: string },
) => b.spendCents - a.spendCents || a.name.localeCompare(b.name);

function laneCost(rows: RealOrderRow[]): RealOrdersLaneWeek[] {
  const lanes = groupBy(rows, (r) => `${r.country}|${r.state ?? ""}|${weekOf(r.purchasedAt)}`);
  return [...lanes.values()]
    .map((group) => {
      const first = group[0] as RealOrderRow;
      const costs = group.map((r) => r.costCents);
      return {
        country: first.country,
        state: first.state,
        week: weekOf(first.purchasedAt),
        packages: group.length,
        medianCents: medianCents(costs),
        meanCents: Math.round(sum(costs) / costs.length),
      };
    })
    .sort(
      (a, b) =>
        a.country.localeCompare(b.country) ||
        (a.state ?? "").localeCompare(b.state ?? "") ||
        a.week.localeCompare(b.week),
    );
}

/**
 * What each order's active package labels cost in all, whatever their date, link or filters: an
 * order's shipping charge pays for all of it, so comparing a part would read as profit. A label
 * bought on a fake provider's quote cost nothing real, so it counts only with `includeFake`.
 */
async function orderLabelCosts(
  db: DbTx,
  orderIds: string[],
  includeFake: boolean,
): Promise<Map<string, number>> {
  if (orderIds.length === 0) return new Map();
  const totals = await db.$queryRaw<{ orderId: string; costCents: number }[]>`
    SELECT l.order_id AS "orderId",
           SUM(COALESCE(l.cost_cents, l.quoted_amount_cents, q.amount_cents, 0))::int AS "costCents"
    FROM shipping_labels l
    LEFT JOIN rate_quotes q ON q.id = l.rate_quote_id
    WHERE l.order_id = ANY(${orderIds}::uuid[]) AND l.status = 'ACTIVE'
      ${includeFake ? Prisma.empty : Prisma.sql`AND (q.id IS NULL OR NOT q.fake)`}
    GROUP BY l.order_id`;
  return new Map(totals.map((t) => [t.orderId, t.costCents]));
}

/** Per order the filters picked, all its label cost against what it charged for shipping. */
function costVsCharged(
  rows: RealOrderRow[],
  labelCosts: Map<string, number>,
): RealOrders["costVsCharged"] {
  const orders: RealOrdersOrderCost[] = [...groupBy(rows, (r) => r.orderId)].map(
    ([orderId, group]) => {
      const first = group[0] as RealOrderRow;
      return {
        orderId,
        number: first.orderNumber,
        costCents: labelCosts.get(orderId) ?? 0,
        chargedCents: first.chargedCents,
      };
    },
  );
  const over = orders
    .filter((o) => o.costCents > o.chargedCents)
    .sort((a, b) => b.costCents - b.chargedCents - (a.costCents - a.chargedCents));
  return {
    orders: orders.length,
    costCents: sum(orders.map((o) => o.costCents)),
    chargedCents: sum(orders.map((o) => o.chargedCents)),
    overCount: over.length,
    over: over.slice(0, OVER_MAX),
  };
}

async function alternatives(
  db: DbTx,
  rows: RealOrderRow[],
  names: RealOrderNames,
  limit: number,
): Promise<RealOrdersPackage[]> {
  const newest = [...rows]
    .sort(
      (a, b) =>
        b.purchasedAt.getTime() - a.purchasedAt.getTime() || b.labelId.localeCompare(a.labelId),
    )
    .slice(0, limit);
  const quotes = await db.rateQuote.findMany({
    where: { fetchId: { in: newest.map((r) => r.fetchId) } },
    include: {
      carrier: { select: { name: true, label: true } },
      service: { select: { label: true } },
    },
    orderBy: [{ amountCents: "asc" }, { id: "asc" }],
  });
  const byFetch = groupBy(quotes, (q) => q.fetchId);
  return newest.map((row) => ({
    labelId: row.labelId,
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    packageNumbers: row.packageNumbers,
    purchasedAt: row.purchasedAt,
    country: row.country,
    state: row.state,
    reason: row.reason,
    boxName: row.boxId ? (names.boxes.get(row.boxId) ?? null) : null,
    parcels: row.parcels.map(quotedParcel),
    quotes: (byFetch.get(row.fetchId) ?? []).map((q) => ({
      id: q.id,
      carrierName: names.carriers.get(q.carrierId) ?? q.carrier.label ?? q.carrier.name,
      serviceName: q.service.label ?? q.serviceName,
      amountCents: q.amountCents,
      deliveryDays: q.deliveryDays,
      quoteOnly: q.quoteOnly,
      cheapest: q.cheapest,
      bought: q.id === row.quoteId,
    })),
  }));
}

function options(
  rows: { country: string; state: string | null }[],
  names: RealOrderNames,
): RealOrders["options"] {
  const lanes = new Map(
    rows.flatMap((r) =>
      r.state ? [[`${r.country}|${r.state}`, { country: r.country, state: r.state }]] : [],
    ),
  );
  return {
    carriers: [...names.carriers].map(([id, name]) => ({ id, name })).sort(byName),
    services: [...names.services]
      .map(([id, s]) => ({ id, name: s.name, carrierId: s.carrierId }))
      .sort(byName),
    countries: [...new Set(rows.map((r) => r.country))].sort(),
    states: [...lanes.values()].sort(
      (a, b) => a.country.localeCompare(b.country) || a.state.localeCompare(b.state),
    ),
    boxes: [...names.boxes].map(([id, name]) => ({ id, name })).sort(byName),
  };
}

/**
 * The labels and picked-up freight bookings the dashboard reads, before (`all`, `allFreight`) and
 * after (`rows`, `freight`) its filters, with their names. Callers check `report.read`; the CSV
 * export shares it so both read the same shipments. A freight booking has no service or box, so
 * either filter leaves freight out.
 */
export async function realOrderRows(db: DbTx, filters: RealOrdersFilters, now: Date) {
  const { from, to } = range(filters, now);
  const [all, allFreight] = await Promise.all([
    loadRows(db, { from, to }, filters.includeFake),
    loadFreight(db, { from, to }),
  ]);
  const names = await loadNames(db, all, allFreight);
  const onLane = (r: { carrierId: string; country: string; state: string | null }) =>
    (!filters.carrierId || r.carrierId === filters.carrierId) &&
    (!filters.country || r.country === filters.country) &&
    (!filters.state || r.state === filters.state);
  const rows = all.filter(
    (r) =>
      onLane(r) &&
      (!filters.serviceId || r.serviceId === filters.serviceId) &&
      (!filters.boxId || r.boxId === filters.boxId),
  );
  const freight = filters.serviceId || filters.boxId ? [] : allFreight.filter(onLane);
  return { from, to, all, rows, allFreight, freight, names };
}

/** Parcel carriers by their labels, freight carriers by their bookings, largest spend first. */
function byCarrier(
  rows: RealOrderRow[],
  freight: FreightSpendRow[],
  names: RealOrderNames,
): RealOrders["byCarrier"] {
  const parcels = [...groupBy(rows, (r) => r.carrierId)].map(([carrierId, group]) => ({
    carrierId,
    name: names.carriers.get(carrierId) ?? "",
    freight: false,
    shipments: group.length,
    packages: group.length,
    pallets: 0,
    spendCents: sum(group.map((r) => r.costCents)),
  }));
  const pallets = [...groupBy(freight, (f) => f.carrierId)].map(([carrierId, group]) => ({
    carrierId,
    name: names.carriers.get(carrierId) ?? "",
    freight: true,
    shipments: group.length,
    packages: 0,
    pallets: sum(group.map((f) => f.pallets)),
    spendCents: sum(group.map((f) => f.costCents)),
  }));
  return [...parcels, ...pallets].sort(bySpend);
}

/**
 * The Real orders dashboard (`report.read`): what QA chose against the cheapest, carrier and service
 * share, lane cost per week, label cost against shipping charged, and each package's alternatives.
 */
export async function realOrders(
  db: DbTx,
  actor: Actor,
  input: z.input<typeof RealOrdersInput>,
  { now = new Date() }: { now?: Date } = {},
): Promise<RealOrders> {
  // `report.read` alone (SPEC-rate-lab "Permissions"), as the CSV export and the PDF report check it.
  assertCan(actor, "report.read");
  const filters = RealOrdersInput.parse(input);
  const { from, to, all, rows, allFreight, freight, names } = await realOrderRows(db, filters, now);

  return {
    from,
    to,
    choice: choice(rows),
    byCarrier: byCarrier(rows, freight, names),
    byService: [...groupBy(rows, (r) => r.serviceId)]
      .map(([id, group]) => {
        const counts = { packages: group.length, spendCents: sum(group.map((r) => r.costCents)) };
        const service = names.services.get(id);
        return {
          serviceId: id,
          carrierName: (service && names.carriers.get(service.carrierId)) ?? "",
          name: service?.name ?? "",
          ...counts,
        };
      })
      .sort(bySpend),
    laneCost: laneCost(rows),
    costVsCharged: costVsCharged(
      rows,
      await orderLabelCosts(db, [...new Set(rows.map((r) => r.orderId))], filters.includeFake),
    ),
    alternatives: {
      total: rows.length,
      packages: await alternatives(db, rows, names, filters.alternativesLimit),
    },
    options: options([...all, ...allFreight], names),
  };
}
