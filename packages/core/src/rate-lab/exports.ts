import {
  parcelDimensions,
  parcelWeightOz,
  type QuotedParcel,
  RealOrdersInput,
} from "@woolrus/contracts";
import type { Db, DbTx } from "@woolrus/db";
import type { z } from "zod";
import type { CsvCell } from "../csv";
import { AppError } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { OZ_PER_LB } from "../units";
import { type FreightSpendRow, quotedParcel, realOrderRows } from "./real-orders";
import { getLabRun } from "./run-detail";
import { groupBy } from "./shared";

// Rate Lab's CSV exports (SPEC-rate-lab "Exports", FR-REP-04): one row per quote, for a run and
// for the Real orders dashboard's filters. The caller streams `rows` through `csvStream`.

export type CsvExport = {
  filename: string;
  header: readonly string[];
  rows: AsyncIterable<readonly CsvCell[]>;
};

/** Real orders' quotes load this many packages at a time while the file streams. */
const PACKAGE_BATCH = 200;

const QUOTE_COLUMNS = [
  "Provider",
  "Carrier",
  "Service",
  "Amount",
  "Currency",
  "Delivery days",
  "Cheapest",
  "Bought",
  "Reason",
] as const;

export const LAB_RUN_CSV_HEADER = ["Run", "Address", "Parcel", ...QUOTE_COLUMNS] as const;
export const REAL_ORDERS_CSV_HEADER = [
  "Order",
  "Package",
  "Purchased at",
  "Lane",
  "Zip",
  "Parcel",
  "Dimensions (in)",
  "Length (in)",
  "Width (in)",
  "Height (in)",
  "Weight (lb)",
  "Weight (oz)",
  ...QUOTE_COLUMNS,
  "Pallets",
] as const;

/** A package's size columns. A multi-box label lists each box's size and has no one length. */
function sizeCells(parcels: QuotedParcel[]): CsvCell[] {
  const one = parcels.length === 1 ? parcels[0] : undefined;
  const weightOz = Math.round(parcelWeightOz(parcels) * 100) / 100;
  return [
    parcelDimensions(parcels),
    one?.lengthIn ?? null,
    one?.widthIn ?? null,
    one?.heightIn ?? null,
    Math.round((weightOz / OZ_PER_LB) * 100) / 100,
    weightOz,
  ];
}

/** A freight booking's size columns: its pallets are not a box. */
const NO_SIZE: CsvCell[] = [null, null, null, null, null, null];

const yesNo = (value: boolean) => (value ? "yes" : "no");
const amount = (cents: number) => cents / 100;
const laneName = (country: string, state: string | null) =>
  state ? `${country}-${state}` : country;
const day = (at: Date) => at.toISOString().slice(0, 10);

/** A run's quotes, combination by combination, cheapest first; `ratelab.use`. */
export async function labRunCsv(db: Db, actor: Actor, input: { id: string }): Promise<CsvExport> {
  const detail = await getLabRun(db, actor, input);
  const cheapest = new Set(detail.insights.picks.flatMap((p) => p.cheapestId ?? []));
  async function* rows() {
    for (const c of detail.combinations) {
      const address = c.address?.title ?? laneName(c.lane.country, c.lane.state);
      for (const q of c.quotes) {
        yield [
          detail.run.id,
          address,
          c.parcel?.title ?? null,
          q.provider,
          q.carrierName,
          q.serviceName,
          amount(q.amountCents),
          q.currency,
          q.deliveryDays,
          yesNo(cheapest.has(q.id)),
          // Rate Lab never buys a label.
          null,
          null,
        ];
      }
    }
  }
  return {
    filename: `rate-lab-run-${day(detail.run.createdAt)}-${detail.run.id.slice(0, 8)}.csv`,
    header: LAB_RUN_CSV_HEADER,
    rows: rows(),
  };
}

/**
 * Every quote of each package the Real orders dashboard reads with these filters, newest package
 * first; `report.read`. QA's reason is on the bought quote's row. A picked-up freight booking
 * (SPEC-freight "Spend") is one row on its pickup date, with its cost and pallets and no quote.
 */
export async function realOrdersCsv(
  db: DbTx,
  actor: Actor,
  input: z.input<typeof RealOrdersInput>,
  { now = new Date() }: { now?: Date } = {},
): Promise<CsvExport> {
  assertCan(actor, "report.read");
  const parsed = RealOrdersInput.safeParse(input);
  if (!parsed.success) throw new AppError("BAD_REQUEST", "errors.validation");
  const { from, to, rows: labels, freight, names } = await realOrderRows(db, parsed.data, now);
  const newest = [...labels].sort(
    (a, b) =>
      b.purchasedAt.getTime() - a.purchasedAt.getTime() || b.labelId.localeCompare(a.labelId),
  );

  const bookings = [...freight].sort(
    (a, b) =>
      b.pickedUpAt.getTime() - a.pickedUpAt.getTime() || b.bookingId.localeCompare(a.bookingId),
  );
  let nextBooking = 0;
  /** The bookings picked up after `at` (all that are left without it) not yet written. */
  function* bookingsAfter(at?: Date) {
    for (; nextBooking < bookings.length; nextBooking++) {
      const f = bookings[nextBooking] as FreightSpendRow;
      if (at && f.pickedUpAt <= at) return;
      yield [
        f.orderNumber,
        null,
        f.pickedUpAt.toISOString(),
        laneName(f.country, f.state),
        f.zip,
        null,
        ...NO_SIZE,
        "FREIGHT",
        names.carriers.get(f.carrierId) ?? null,
        null,
        amount(f.costCents),
        f.currency,
        null,
        null,
        yesNo(true),
        null,
        f.pallets,
      ];
    }
  }

  async function* rows() {
    for (let i = 0; i < newest.length; i += PACKAGE_BATCH) {
      const batch = newest.slice(i, i + PACKAGE_BATCH);
      const quotes = await db.rateQuote.findMany({
        where: { fetchId: { in: batch.map((r) => r.fetchId) } },
        select: {
          id: true,
          fetchId: true,
          provider: true,
          carrierId: true,
          serviceName: true,
          amountCents: true,
          currency: true,
          deliveryDays: true,
          cheapest: true,
          carrier: { select: { name: true, label: true } },
          service: { select: { label: true } },
        },
        orderBy: [{ amountCents: "asc" }, { id: "asc" }],
      });
      const byFetch = groupBy(quotes, (q) => q.fetchId);
      for (const label of batch) {
        yield* bookingsAfter(label.purchasedAt);
        const size = sizeCells(label.parcels.map(quotedParcel));
        for (const q of byFetch.get(label.fetchId) ?? []) {
          const bought = q.id === label.quoteId;
          yield [
            label.orderNumber,
            label.packageNumbers.join("+"),
            label.purchasedAt.toISOString(),
            laneName(label.country, label.state),
            label.zip,
            label.boxId ? (names.boxes.get(label.boxId) ?? null) : null,
            ...size,
            q.provider,
            names.carriers.get(q.carrierId) ?? q.carrier.label ?? q.carrier.name,
            q.service.label ?? q.serviceName,
            amount(q.amountCents),
            q.currency,
            q.deliveryDays,
            yesNo(q.cheapest),
            yesNo(bought),
            bought ? label.reason : null,
            null,
          ];
        }
      }
    }
    yield* bookingsAfter();
  }
  const last = new Date(to.getTime() - 1);
  return {
    filename: `real-orders-${day(from)}-${day(last)}.csv`,
    header: REAL_ORDERS_CSV_HEADER,
    rows: rows(),
  };
}
