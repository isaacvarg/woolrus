import type { Db, FreightBookingStatus, Prisma, WorkflowStatus } from "../src/index";
import { DDS_FREIGHT, seedFreightCarriers } from "./seed-freight";
import { upsertProducts } from "./seed-orders";
import { DEMO_FREIGHT_ZONE } from "./seed-zones";

// Freight dev data (SPEC-freight, #251): a Scheduler who books in the Freight zone, and packed
// freight orders on pallets in each booking state, so the Freight board shows needs quote, re-quote
// and booked rows and Recently picked up has one. Dev stack only. Run after `seedDemoZones` (it
// needs the Freight zone). Re-running adds what's missing and never resets what someone changed.

const SCHEDULER = { name: "Sasha Scheduler", email: "demo-scheduler@example.test" } as const;

// After the zones demo orders' 9,500,000+ range.
const ID_BASE = 9_600_000;
const UNIT_CENTS = 6500;

type Pallet = {
  size: [length: number, width: number, height: number];
  lb: number;
  /** [line index, units] on this pallet. */
  items: [line: number, quantity: number][];
  printed: boolean;
};

type Booking =
  | { status: "NEEDS_QUOTE"; requote?: false }
  /** Booked once, then a pallet changed: the old carrier, cost and BOL stay as a starting point. */
  | { status: "NEEDS_QUOTE"; requote: true; costCents: number; bol: string }
  | { status: "BOOKED"; costCents: number; bol: string; pickupInDays: number }
  | { status: "PICKED_UP"; costCents: number; bol: string; pickedUpHoursAgo: number };

type DemoFreightOrder = {
  customer: string;
  lines: [sku: string, quantity: number][];
  pallets: Pallet[];
  booking: Booking;
  ageHours: number;
};

const orders: DemoFreightOrder[] = [
  {
    customer: "Miel Dorada",
    lines: [
      ["WAX-PAIL-5", 16],
      ["WAX-PAIL-LID", 16],
    ],
    pallets: [
      { size: [48, 40, 50], lb: 640, items: [[0, 10]], printed: false },
      {
        size: [48, 40, 36],
        lb: 420,
        items: [
          [0, 6],
          [1, 16],
        ],
        printed: false,
      },
    ],
    booking: { status: "NEEDS_QUOTE" },
    ageHours: 20,
  },
  {
    customer: "Abejas Unidas",
    lines: [["WAX-PAIL-5", 24]],
    pallets: [
      { size: [48, 40, 50], lb: 600, items: [[0, 10]], printed: false },
      { size: [48, 40, 50], lb: 600, items: [[0, 10]], printed: false },
      { size: [48, 40, 24], lb: 250, items: [[0, 4]], printed: false },
    ],
    booking: { status: "NEEDS_QUOTE", requote: true, costCents: 51_000, bol: "DDS-889120" },
    ageHours: 44,
  },
  {
    customer: "Cera Pura",
    lines: [
      ["WAX-PAIL-5", 10],
      ["WAX-PAIL-LID", 10],
    ],
    pallets: [
      {
        size: [48, 40, 48],
        lb: 700,
        items: [
          [0, 10],
          [1, 10],
        ],
        printed: true,
      },
    ],
    booking: { status: "BOOKED", costCents: 42_500, bol: "DDS-889044", pickupInDays: 1 },
    ageHours: 50,
  },
  {
    customer: "Panal Grande",
    lines: [["WAX-PAIL-5", 12]],
    pallets: [
      { size: [48, 40, 50], lb: 640, items: [[0, 8]], printed: true },
      { size: [48, 40, 30], lb: 330, items: [[0, 4]], printed: true },
    ],
    booking: { status: "PICKED_UP", costCents: 61_000, bol: "DDS-888710", pickedUpHoursAgo: 26 },
    ageHours: 96,
  },
];

const productNames: Record<string, string> = {
  "WAX-PAIL-5": "Beeswax pail 5 gal",
  "WAX-PAIL-LID": "Pail lid",
};

const address = (name: string): Prisma.InputJsonObject => ({
  name,
  address1: "1200 Commerce St",
  city: "Dallas",
  state: "TX",
  postalCode: "75202",
  country: "US",
});

const HOUR = 3_600_000;

/** The Scheduler books freight in Freight only. */
async function upsertScheduler(db: Db, zoneId: string): Promise<string> {
  const user = await db.user.upsert({
    where: { email: SCHEDULER.email },
    create: { ...SCHEDULER, roles: ["SCHEDULER"], zones: { create: [{ zoneId }] } },
    update: {},
  });
  return user.id;
}

/** The unarchived DDS carrier, seeded if missing. */
async function ddsCarrier(db: Db) {
  await seedFreightCarriers(db, { production: false });
  return db.freightCarrier.findFirstOrThrow({
    where: { name: { equals: DDS_FREIGHT.name, mode: "insensitive" }, archivedAt: null },
  });
}

/** Adds the freight dev data that's missing. Returns how many orders it created. */
export async function seedDemoFreight(db: Db, { now = new Date() }: { now?: Date } = {}) {
  const zone = await db.zone.findFirst({
    where: { name: DEMO_FREIGHT_ZONE, archivedAt: null },
    select: { id: true },
  });
  if (!zone) throw new Error("seedDemoFreight needs the Freight zone: run seedDemoZones first");
  const scheduler = await upsertScheduler(db, zone.id);
  const crew = await db.user.findUnique({
    where: { email: "demo-freight@example.test" },
    select: { id: true },
  });
  // Whoever marks it picked up is an Admin in the app; any one will do here.
  const admin = await db.user.findFirst({
    where: { roles: { has: "ADMIN" }, active: true },
    select: { id: true },
  });
  const carrier = await ddsCarrier(db);
  const catalog = await upsertProducts(db);

  let created = 0;
  for (const [index, spec] of orders.entries()) {
    const wooOrderId = ID_BASE + index + 1;
    if (await db.order.findUnique({ where: { wooOrderId } })) continue;
    const { booking } = spec;
    const pickedUp = booking.status === "PICKED_UP";
    const status: WorkflowStatus = pickedUp ? "COMPLETED" : "READY";
    const orderedAt = new Date(now.getTime() - spec.ageHours * HOUR);
    const packedAt = new Date(orderedAt.getTime() + 4 * HOUR);
    const pickedUpAt = pickedUp ? new Date(now.getTime() - booking.pickedUpHoursAgo * HOUR) : null;
    const worker = crew?.id ?? null;

    await db.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          zoneId: zone.id,
          zoneSource: "RULE",
          wooOrderId,
          number: String(9601 + index),
          wooStatus: pickedUp ? "completed" : "processing",
          currency: "USD",
          customerName: spec.customer,
          customerEmail: `orders@${spec.customer.split(" ")[0]?.toLowerCase()}.example.test`,
          shippingAddress: address(spec.customer),
          billingAddress: address(spec.customer),
          totalCents: spec.lines.reduce((sum, [, qty]) => sum + qty * UNIT_CENTS, 0),
          shippingMethod: "LTL Freight",
          orderedAt,
          wooModifiedAt: orderedAt,
          syncedAt: orderedAt,
          rawPayload: { demo: true },
          status,
          statusChangedAt: pickedUpAt ?? packedAt,
          completedAt: pickedUpAt,
          wooPushStatus: pickedUp ? "SUCCEEDED" : "NOT_NEEDED",
          wooPushedAt: pickedUpAt,
        },
      });

      // Picked, QA-verified before packing, then packed onto the pallets.
      const items: string[] = [];
      for (const [lineIndex, [sku, quantity]] of spec.lines.entries()) {
        const product = catalog.get(sku);
        if (!product) throw new Error(`Freight demo order uses unknown SKU ${sku}`);
        const item = await tx.orderItem.create({
          data: {
            orderId: order.id,
            wooLineItemId: ID_BASE + (index + 1) * 100 + lineIndex,
            productId: product.id,
            name: productNames[sku] ?? sku,
            sku,
            quantity,
            unitPriceCents: UNIT_CENTS,
            pickStatus: "PICKED",
            pickedQuantity: quantity,
            pickedById: worker,
            pickedAt: orderedAt,
            qaVerifiedQuantity: quantity,
            qaVerifiedAt: orderedAt,
            qaVerifiedById: worker,
          },
        });
        items.push(item.id);
      }
      for (const [palletIndex, pallet] of spec.pallets.entries()) {
        const printedAt = pallet.printed ? packedAt : null;
        const row = await tx.package.create({
          data: {
            orderId: order.id,
            number: palletIndex + 1,
            kind: "PALLET",
            lengthIn: pallet.size[0],
            widthIn: pallet.size[1],
            heightIn: pallet.size[2],
            weightOz: pallet.lb * 16,
            placardPrintedAt: printedAt,
            // Printed placards are on the pallets, as `freightRequirePlacards` would insist.
            placardAppliedAt: printedAt,
            placardAppliedById: printedAt ? worker : null,
          },
        });
        for (const [line, quantity] of pallet.items) {
          const orderItemId = items[line];
          if (!orderItemId) throw new Error(`Freight demo pallet uses unknown line ${line}`);
          await tx.packageItem.create({
            data: { packageId: row.id, orderItemId, quantity, packedById: worker, packedAt },
          });
        }
      }
      if (spec.pallets.every((p) => p.printed)) {
        await tx.freightPaperwork.create({
          data: { orderId: order.id, invoicePrintedAt: packedAt, printedById: null },
        });
      }

      const path: WorkflowStatus[] = ["PENDING", "PICKING", "QA", "PACKING", "READY"];
      if (pickedUp) path.push("COMPLETED");
      for (const [step, toStatus] of path.entries()) {
        await tx.orderStageEvent.create({
          data: {
            orderId: order.id,
            fromStatus: step === 0 ? null : (path[step - 1] ?? null),
            toStatus,
            actorId: step === 0 ? null : toStatus === "COMPLETED" ? null : worker,
            at: toStatus === "COMPLETED" && pickedUpAt ? pickedUpAt : packedAt,
          },
        });
      }

      // The DDS template has no placeholders, so its draft is the template itself.
      const bookedAt = new Date(packedAt.getTime() + 2 * HOUR);
      const bookingStatus: FreightBookingStatus = booking.status;
      const booked = "bol" in booking;
      const note =
        pickedUp && pickedUpAt
          ? await tx.note.create({
              data: {
                orderId: order.id,
                content: DDS_FREIGHT.noteTemplate,
                visibility: "CUSTOMER",
                pushedToWooAt: pickedUpAt,
                createdAt: pickedUpAt,
              },
            })
          : null;
      await tx.freightBooking.create({
        data: {
          orderId: order.id,
          status: bookingStatus,
          currency: "USD",
          requoteNeeded: booking.status === "NEEDS_QUOTE" && booking.requote === true,
          ...(booked
            ? {
                carrierId: carrier.id,
                costCents: booking.costCents,
                bolNumber: booking.bol,
                bookedById: scheduler,
                bookedAt,
                noteDraft: DDS_FREIGHT.noteTemplate,
              }
            : {}),
          pickupDate:
            booking.status === "BOOKED"
              ? new Date(now.getTime() + booking.pickupInDays * 24 * HOUR)
              : pickedUpAt,
          noteId: note?.id ?? null,
          pickedUpAt,
          pickedUpById: pickedUp ? (admin?.id ?? null) : null,
        },
      });
    });
    created += 1;
  }
  return created;
}
