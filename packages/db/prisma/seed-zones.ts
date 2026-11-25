import type { Db, Prisma, WorkflowStatus } from "../src/index";
import { defaultZoneId, upsertProducts } from "./seed-orders";

// Zones dev data (SPEC-zones, #238): a Freight zone (pick → QA → pack, freight shipping), a zone
// rule that sends freight orders there at import, a freight crew user who works only in Freight,
// and a few demo orders in its queues. Dev stack only, like the other demo data. Re-running adds
// what's missing and never resets what someone changed.

export const DEMO_FREIGHT_ZONE = "Freight";
const RULE_NAME = "Freight shipping";
const CREW = { name: "Fran Freight", email: "demo-freight@example.test" } as const;

// Demo order ids sit after the Standard demo orders' 9,000,000+ range.
const ID_BASE = 9_500_000;

type FreightOrder = {
  customer: string;
  status: Extract<WorkflowStatus, "PENDING" | "PICKING" | "QA">;
  lines: [sku: string, quantity: number][];
  ageHours: number;
};

const orders: FreightOrder[] = [
  {
    customer: "Hacienda Mieles",
    status: "PENDING",
    lines: [
      ["WAX-PAIL-5", 8],
      ["WAX-PAIL-LID", 8],
    ],
    ageHours: 5,
  },
  { customer: "Colmena Norte", status: "PENDING", lines: [["WAX-PAIL-5", 12]], ageHours: 26 },
  {
    customer: "Apiario Sol",
    status: "PICKING",
    lines: [
      ["WAX-PAIL-5", 6],
      ["WAX-PAIL-LID", 6],
    ],
    ageHours: 8,
  },
  { customer: "Velas del Valle", status: "QA", lines: [["WAX-PAIL-5", 10]], ageHours: 30 },
];

const productNames: Record<string, string> = {
  "WAX-PAIL-5": "Beeswax pail 5 gal",
  "WAX-PAIL-LID": "Pail lid",
};

const address = (name: string): Prisma.InputJsonObject => ({
  name,
  address1: "500 Industrial Blvd",
  city: "Austin",
  state: "TX",
  postalCode: "78744",
  country: "US",
});

async function upsertFreightZone(db: Db): Promise<string> {
  const existing = await db.zone.findFirst({
    where: { name: DEMO_FREIGHT_ZONE, archivedAt: null },
    select: { id: true },
  });
  if (existing) return existing.id;
  const last = await db.zone.aggregate({ _max: { position: true } });
  const zone = await db.zone.create({
    data: {
      name: DEMO_FREIGHT_ZONE,
      position: (last._max.position ?? 0) + 1,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  return zone.id;
}

/** Shapes of contracts' `ZoneRuleCondition` (this package can't depend on contracts). */
async function upsertFreightRule(db: Db, zoneId: string): Promise<string> {
  const existing = await db.zoneRule.findFirst({
    where: { name: RULE_NAME },
    select: { id: true },
  });
  if (existing) return existing.id;
  const last = await db.zoneRule.aggregate({ _max: { position: true } });
  const rule = await db.zoneRule.create({
    data: {
      name: RULE_NAME,
      position: (last._max.position ?? -1) + 1,
      zoneId,
      conditions: [{ type: "shippingMethod", contains: "Freight" }],
    },
  });
  return rule.id;
}

/** The freight crew: picks, QAs and packs, in Freight only. */
async function upsertCrew(db: Db, zoneId: string): Promise<string> {
  const user = await db.user.upsert({
    where: { email: CREW.email },
    create: {
      ...CREW,
      roles: ["PICKER", "PACKER", "QA"],
      zones: { create: [{ zoneId }] },
    },
    update: {},
  });
  return user.id;
}

/** Adds the zones dev data that's missing. Run after `seedDemoOrders` (it uses its products). */
export async function seedDemoZones(db: Db, { now = new Date() }: { now?: Date } = {}) {
  const zoneId = await upsertFreightZone(db);
  const ruleId = await upsertFreightRule(db, zoneId);
  const crew = await upsertCrew(db, zoneId);
  // Standard must exist first: a database emptied by core's tests gets it back here.
  await defaultZoneId(db);
  const catalog = await upsertProducts(db);

  let created = 0;
  for (const [index, spec] of orders.entries()) {
    const wooOrderId = ID_BASE + index + 1;
    if (await db.order.findUnique({ where: { wooOrderId } })) continue;
    const orderedAt = new Date(now.getTime() - spec.ageHours * 3_600_000);
    const enteredAt = new Date(now.getTime() - 60 * 60_000);
    const picked = spec.status === "QA";
    const path = (["PENDING", "PICKING", "QA"] as const).slice(
      0,
      ["PENDING", "PICKING", "QA"].indexOf(spec.status) + 1,
    );
    await db.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          zoneId,
          zoneSource: "RULE",
          zoneRuleId: ruleId,
          wooOrderId,
          number: String(9501 + index),
          wooStatus: "processing",
          currency: "USD",
          customerName: spec.customer,
          customerEmail: `orders@${spec.customer.split(" ")[0]?.toLowerCase()}.example.test`,
          shippingAddress: address(spec.customer),
          billingAddress: address(spec.customer),
          totalCents: spec.lines.reduce((sum, [, qty]) => sum + qty * 6500, 0),
          shippingMethod: "LTL Freight",
          orderedAt,
          wooModifiedAt: orderedAt,
          syncedAt: orderedAt,
          rawPayload: { demo: true },
          status: spec.status,
          statusChangedAt: enteredAt,
          claimedById: spec.status === "PICKING" ? crew : null,
          claimedAt: spec.status === "PICKING" ? enteredAt : null,
        },
      });
      for (const [lineIndex, [sku, quantity]] of spec.lines.entries()) {
        const product = catalog.get(sku);
        if (!product) throw new Error(`Freight demo order uses unknown SKU ${sku}`);
        await tx.orderItem.create({
          data: {
            orderId: order.id,
            wooLineItemId: ID_BASE + (index + 1) * 100 + lineIndex,
            productId: product.id,
            name: productNames[sku] ?? sku,
            sku,
            quantity,
            unitPriceCents: 6500,
            pickStatus: picked ? "PICKED" : "PENDING",
            pickedQuantity: picked ? quantity : 0,
            pickedAt: picked ? enteredAt : null,
          },
        });
      }
      for (const [step, toStatus] of path.entries()) {
        await tx.orderStageEvent.create({
          data: {
            orderId: order.id,
            fromStatus: step === 0 ? null : (path[step - 1] ?? null),
            toStatus,
            actorId: step === 0 ? null : crew,
            at: step === path.length - 1 ? enteredAt : orderedAt,
          },
        });
      }
    });
    created += 1;
  }
  return created;
}
