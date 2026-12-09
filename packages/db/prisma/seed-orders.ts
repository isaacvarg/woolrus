import {
  type Db,
  type DbTx,
  type PickStatus,
  Prisma,
  type QualityIssueSeverity,
  type QualityIssueStatus,
  type QualityIssueType,
  type ShippingProviderId,
  type WorkflowStatus,
} from "../src/index";

// Demo orders for the dev stack (SPEC-workflow "Dev data"), so queues and order pages can be used
// before store-sync exists. Never run in production: seed.ts skips this when NODE_ENV=production.
// Ids live in a reserved range (9,000,000+) so they can't collide with real WooCommerce ids, and
// re-running skips orders that already exist instead of resetting what someone did to them.

const ID_BASE = 9_000_000;

type DemoProduct = {
  sku: string;
  name: string;
  bin: string;
  /** Ounces; none on one product, so a suggested batch with it reads "weight incomplete". */
  weightOz?: number;
  /** Length, width, height in inches; none on one product, so the box suggestion shows "unknown". */
  dims?: [number, number, number];
  physical?: boolean;
  /** What a scanner reads off the label (FR-PICK-06); the rest match by SKU. */
  barcode?: string;
  /** Customs data (SPEC-shipping "Customs"); none leaves the product's declaration incomplete. */
  customs?: { hsCode: string; countryOfOrigin: string; description: string };
};

const products: DemoProduct[] = [
  {
    sku: "WOOL-MER-RED",
    name: "Merino yarn, Red",
    bin: "A-01-1",
    weightOz: 3.5,
    dims: [4, 4, 3],
    barcode: "0700000000011",
  },
  {
    sku: "WOOL-MER-NAVY",
    name: "Merino yarn, Navy",
    bin: "A-01-2",
    weightOz: 3.5,
    dims: [4, 4, 3],
    barcode: "0700000000028",
  },
  {
    sku: "WOOL-ALP-CRM",
    name: "Alpaca blend, Cream",
    bin: "A-02-1",
    weightOz: 3.5,
    dims: [5, 5, 3],
  },
  {
    sku: "NDL-CIRC-5",
    name: "Circular needles 5 mm",
    bin: "B-01-1",
    weightOz: 1.2,
    dims: [12, 1, 1],
    barcode: "0700000000035",
  },
  {
    sku: "NDL-DPN-4",
    name: "Double-pointed needles 4 mm",
    bin: "B-01-2",
    weightOz: 0.8,
    dims: [7, 1, 1],
  },
  {
    sku: "KIT-BEANIE",
    name: "Beanie kit",
    bin: "C-03-1",
    weightOz: 9,
    dims: [8, 6, 3],
    barcode: "0700000000042",
  },
  // No dimensions: a box can't be suggested for an order with it.
  { sku: "BOOK-WINTER", name: "Pattern book: Winter Knits", bin: "D-01-1", weightOz: 14 },
  // Sold in the store but never handled on the floor: it only raises priority.
  { sku: "RUSH-ORDER", name: "Rush Order", bin: "", weightOz: 0, physical: false },
  // The two Canadian Ready orders (SPEC-shipping "Dev data"): one product with customs data, one without.
  {
    sku: "SCARF-CA-HS",
    name: "Alpaca scarf",
    bin: "E-01-1",
    weightOz: 6,
    dims: [10, 6, 2],
    customs: { hsCode: "6117.10", countryOfOrigin: "PE", description: "Knitted alpaca scarf" },
  },
  { sku: "SCARF-CA-NOHS", name: "Wool hat", bin: "E-01-2", weightOz: 5, dims: [9, 7, 3] },
  // Bulky and measured (SPEC-packing A1): it only fits the Large box, so a smaller box trips NO_FIT.
  {
    sku: "DYE-PAIL-5",
    name: "Dye pail 5 gal",
    bin: "F-01-1",
    weightOz: 48,
    dims: [7, 7, 8],
    barcode: "0700000000059",
  },
  // Suggested batches dev data (SPEC-picking A1): about 45 lb a pail, so a few fill a 200 lb cart.
  {
    sku: "WAX-PAIL-5",
    name: "Beeswax pail 5 gal",
    bin: "F-02-1",
    weightOz: 720,
    dims: [12, 12, 15],
  },
  { sku: "WAX-PAIL-LID", name: "Pail lid", bin: "F-02-2", weightOz: 16, dims: [12, 12, 1] },
  // Never weighed in the store.
  { sku: "MARKERS-10", name: "Stitch markers, 10 pack", bin: "B-02-1", dims: [4, 3, 1] },
  // Matched by the seeded "Samples" pick group (SPEC-picking A2 "Dev data"), on Inés Serrano's order.
  { sku: "YARN-SMP", name: "Yarn sample card", bin: "B-02-2", weightOz: 0.5, dims: [6, 4, 1] },
];

/** How far the floor got with an order's lines and packages, independent of its status. */
type Progress = "none" | "picked" | "packed" | "verified" | "labeled";

type DemoOrder = {
  customer: string;
  status: WorkflowStatus;
  /** Lines as [sku, quantity]. */
  lines: [string, number][];
  progress: Progress;
  ageHours: number;
  /** Minutes since the order entered its current status. */
  inStageMinutes: number;
  method?: string;
  /** ON_HOLD / CANCELLED: the stage it left, and why. */
  from?: WorkflowStatus;
  reason?: string;
  /** Void this many units of the first line. */
  voidFirst?: number;
  /** Voids on lines by index (exceptions dev data); `resolved` marks one as handled. */
  voids?: { line: number; quantity: number; resolved?: boolean }[];
  /** Quality issues (exceptions dev data). */
  issues?: DemoIssue[];
  /** The street line, when not the default; one with "Street" gets corrected by the fake ShipStation. */
  street?: string;
  /** Ship-to line 2; `FAIL-BUY-<n>` makes the fake carrier refuse package n (SPEC-qa "Dev data"). */
  address2?: string;
  /** One package per physical line instead of a single package. */
  splitPackages?: boolean;
  /** The ship-to country (an ISO code), when not the US. */
  country?: string;
  /** Activity dev data (SPEC-order-activity "Dev data"): picked in this demo batch with the others. */
  batch?: number;
  /** Its first box was weighed twice. */
  reweigh?: boolean;
  /** QA refused two scans on it. */
  qaMisses?: boolean;
  /** Sent back from Ready to Packing once, then through QA again. */
  repacked?: boolean;
  /**
   * Its alike boxes are quoted as shipments of 2+ too, cheapest plan selected, as `rates.groups`
   * leaves them (SPEC-shipment-plans; with the fake providers only).
   */
  plans?: boolean;
};

type DemoIssue = {
  type: QualityIssueType;
  severity: QualityIssueSeverity;
  description: string;
  stage: "PICKING" | "PACKING" | "QA" | "SHIPPING" | "CUSTOMER";
  status?: QualityIssueStatus;
  customerReported?: boolean;
  /** An internal note on the issue. */
  note?: string;
  resolution?: string;
};

// biome-ignore format: one order per line reads as a table
const orders: DemoOrder[] = [
  // Pending
  { customer: "Ana López", status: "PENDING", lines: [["WOOL-MER-RED", 4], ["RUSH-ORDER", 1]], progress: "none", ageHours: 1, inStageMinutes: 60 },
  { customer: "Bruno Díaz", status: "PENDING", lines: [["KIT-BEANIE", 1]], progress: "none", ageHours: 2, inStageMinutes: 120, method: "USPS Priority Mail Express" },
  { customer: "Carla Ruiz", status: "PENDING", lines: [["BOOK-WINTER", 1], ["NDL-CIRC-5", 2]], progress: "none", ageHours: 74, inStageMinutes: 74 * 60 },
  { customer: "Diego Fernández", status: "PENDING", lines: [["WOOL-ALP-CRM", 6]], progress: "none", ageHours: 5, inStageMinutes: 300 },
  { customer: "Elena Morales", status: "PENDING", lines: [["WOOL-MER-NAVY", 2], ["NDL-DPN-4", 1]], progress: "none", ageHours: 8, inStageMinutes: 480 },
  { customer: "Felipe Ortega", status: "PENDING", lines: [["KIT-BEANIE", 2], ["WOOL-MER-RED", 1]], progress: "none", ageHours: 0.5, inStageMinutes: 30 },
  { customer: "Grace Kim", status: "PENDING", lines: [["NDL-CIRC-5", 1]], progress: "none", ageHours: 20, inStageMinutes: 1200 },
  { customer: "Hugo Martín", status: "PENDING", lines: [["WOOL-MER-NAVY", 10]], progress: "none", ageHours: 3, inStageMinutes: 180 },
  // Picking: the first three are fully picked and can be completed.
  { customer: "Isabel Navarro", status: "PICKING", lines: [["WOOL-MER-RED", 2]], progress: "picked", ageHours: 6, inStageMinutes: 25 },
  { customer: "James Carter", status: "PICKING", lines: [["KIT-BEANIE", 1], ["RUSH-ORDER", 1]], progress: "picked", ageHours: 4, inStageMinutes: 15 },
  { customer: "Karla Vega", status: "PICKING", lines: [["BOOK-WINTER", 1]], progress: "picked", ageHours: 9, inStageMinutes: 40 },
  { customer: "Luis Herrera", status: "PICKING", lines: [["WOOL-ALP-CRM", 3], ["NDL-DPN-4", 1]], progress: "none", ageHours: 7, inStageMinutes: 95 },
  { customer: "María Castro", status: "PICKING", lines: [["NDL-CIRC-5", 2]], progress: "none", ageHours: 10, inStageMinutes: 10 },
  // Packing: two packed and ready for QA, three picked but not boxed (one with a voided unit, one needing two boxes).
  { customer: "Nora Jiménez", status: "PACKING", lines: [["WOOL-MER-NAVY", 3]], progress: "packed", ageHours: 12, inStageMinutes: 20, batch: 1, reweigh: true },
  { customer: "Óscar Ramos", status: "PACKING", lines: [["KIT-BEANIE", 1], ["NDL-CIRC-5", 1]], progress: "packed", ageHours: 11, inStageMinutes: 35, method: "UPS 2nd Day Air Express", batch: 1 },
  { customer: "Paula Gil", status: "PACKING", lines: [["WOOL-MER-RED", 3], ["BOOK-WINTER", 1]], progress: "picked", ageHours: 14, inStageMinutes: 50, voidFirst: 1 },
  { customer: "Quentin Moore", status: "PACKING", lines: [["WOOL-ALP-CRM", 2]], progress: "picked", ageHours: 15, inStageMinutes: 70 },
  // Picked, not boxed: a line of 6 that needs two boxes.
  { customer: "Ricardo Núñez", status: "PACKING", lines: [["WOOL-ALP-CRM", 6], ["NDL-CIRC-5", 1]], progress: "picked", ageHours: 13, inStageMinutes: 60 },
  // QA: two verified and labeled, two waiting for verification.
  { customer: "Rosa Delgado", status: "QA", lines: [["NDL-DPN-4", 2]], progress: "labeled", ageHours: 18, inStageMinutes: 15 },
  { customer: "Samuel Torres", status: "QA", lines: [["WOOL-MER-NAVY", 1], ["WOOL-MER-RED", 1]], progress: "labeled", ageHours: 19, inStageMinutes: 30 },
  { customer: "Teresa Flores", status: "QA", lines: [["KIT-BEANIE", 3]], progress: "packed", ageHours: 22, inStageMinutes: 45, street: "15 Elm Street", qaMisses: true },
  // QA to complete: a one-package order, and a two-package one whose second label the fake carrier refuses.
  { customer: "Vicente Arias", status: "QA", lines: [["WOOL-MER-RED", 2]], progress: "packed", ageHours: 8, inStageMinutes: 10 },
  { customer: "Wendy Bravo", status: "QA", lines: [["KIT-BEANIE", 1], ["NDL-CIRC-5", 1]], progress: "packed", ageHours: 9, inStageMinutes: 12, splitPackages: true, address2: "FAIL-BUY-2" },
  { customer: "Ulises Reyes", status: "QA", lines: [["BOOK-WINTER", 2]], progress: "packed", ageHours: 23, inStageMinutes: 90 },
  // Ready
  { customer: "Valeria Soto", status: "READY", lines: [["WOOL-ALP-CRM", 4]], progress: "labeled", ageHours: 26, inStageMinutes: 60 },
  { customer: "William Brooks", status: "READY", lines: [["NDL-CIRC-5", 1], ["RUSH-ORDER", 1]], progress: "labeled", ageHours: 5, inStageMinutes: 20 },
  { customer: "Ximena Cruz", status: "READY", lines: [["WOOL-MER-RED", 2]], progress: "labeled", ageHours: 30, inStageMinutes: 120, repacked: true },
  // Completed
  { customer: "Yolanda Peña", status: "COMPLETED", lines: [["KIT-BEANIE", 1]], progress: "labeled", ageHours: 50, inStageMinutes: 24 * 60 },
  { customer: "Zoe Alvarez", status: "COMPLETED", lines: [["WOOL-MER-NAVY", 5]], progress: "labeled", ageHours: 60, inStageMinutes: 30 * 60 },
  { customer: "Adrián Silva", status: "COMPLETED", lines: [["BOOK-WINTER", 1], ["NDL-DPN-4", 1]], progress: "labeled", ageHours: 96, inStageMinutes: 72 * 60 },
  // On hold and cancelled
  { customer: "Beatriz Molina", status: "ON_HOLD", lines: [["WOOL-MER-RED", 2]], progress: "none", ageHours: 28, inStageMinutes: 200, from: "PENDING", reason: "Customer asked to change the shipping address" },
  { customer: "César Rojas", status: "ON_HOLD", lines: [["WOOL-ALP-CRM", 1], ["KIT-BEANIE", 1]], progress: "picked", ageHours: 34, inStageMinutes: 400, from: "PACKING", reason: "Beanie kit box damaged, waiting for a replacement" },
  { customer: "Daniela Vargas", status: "CANCELLED", lines: [["NDL-CIRC-5", 3]], progress: "none", ageHours: 40, inStageMinutes: 1000, from: "PENDING", reason: "Duplicate order" },
  // Exceptions dev data: voids and issues (SPEC-exceptions "Dev data"). Paula Gil's order above is the
  // partial void (1 of 3, unresolved).
  { customer: "Fabiola Reyes", status: "PACKING", lines: [["WOOL-MER-RED", 2], ["NDL-CIRC-5", 1]], progress: "picked", ageHours: 16, inStageMinutes: 55, issues: [{ type: "DAMAGED_ITEM", severity: "CRITICAL", description: "Needles snapped in the bin", stage: "PACKING", note: "Photo taken, rest of the bin needs a check" }] },
  { customer: "Gonzalo Pardo", status: "PACKING", lines: [["WOOL-ALP-CRM", 2]], progress: "picked", ageHours: 21, inStageMinutes: 80, voids: [{ line: 0, quantity: 2 }] },
  { customer: "Hilda Cano", status: "COMPLETED", lines: [["KIT-BEANIE", 3]], progress: "labeled", ageHours: 120, inStageMinutes: 96 * 60, voids: [{ line: 0, quantity: 1, resolved: true }], issues: [{ type: "WRONG_ITEM", severity: "MAJOR", description: "Customer received a Navy beanie kit", stage: "CUSTOMER", customerReported: true }] },
  { customer: "Ignacio Lara", status: "COMPLETED", lines: [["BOOK-WINTER", 1]], progress: "labeled", ageHours: 130, inStageMinutes: 100 * 60, issues: [{ type: "LABELING_ERROR", severity: "MINOR", description: "Label printed upside down", stage: "SHIPPING", status: "RESOLVED", resolution: "Reprinted and re-taped" }] },
  // Shipping dev data (SPEC-shipping "Dev data"): package 2's void is rejected by the fake provider, and a
  // Canadian order with customs data next to one without. Tracking stays off (wooTrackingEnabled defaults false).
  { customer: "Jimena Ortiz", status: "READY", lines: [["KIT-BEANIE", 1], ["NDL-CIRC-5", 1]], progress: "labeled", ageHours: 27, inStageMinutes: 45, splitPackages: true, address2: "VOID-REJECT-2" },
  { customer: "Kevin Lund", status: "READY", lines: [["SCARF-CA-HS", 2]], progress: "labeled", ageHours: 29, inStageMinutes: 50, country: "CA" },
  { customer: "Lucia Maple", status: "READY", lines: [["SCARF-CA-NOHS", 1]], progress: "labeled", ageHours: 31, inStageMinutes: 55, country: "CA" },
  // Suggested batches dev data (SPEC-picking A1 "Dev data"): with Ana's and Felipe's orders above, red
  // merino is on four Pending orders and the beanie kit on three, so the queue shows a multi-order card.
  // Added last: demo order ids follow list position.
  { customer: "Mateo Rivas", status: "PENDING", lines: [["WOOL-MER-RED", 3], ["KIT-BEANIE", 1]], progress: "none", ageHours: 4, inStageMinutes: 240 },
  { customer: "Nora Salas", status: "PENDING", lines: [["WOOL-MER-RED", 1], ["NDL-CIRC-5", 1]], progress: "none", ageHours: 6, inStageMinutes: 360 },
  // Five pails, three with a lid: at the default 200 lb limit their card stops at four (A1 "Dev data"), and
  // the unweighed stitch markers ride along on red merino's card as "weight incomplete".
  { customer: "Omar Quiroga", status: "PENDING", lines: [["WAX-PAIL-5", 1], ["WAX-PAIL-LID", 1]], progress: "none", ageHours: 30, inStageMinutes: 30 * 60 },
  { customer: "Pilar Ibáñez", status: "PENDING", lines: [["WAX-PAIL-5", 1], ["WAX-PAIL-LID", 1]], progress: "none", ageHours: 29, inStageMinutes: 29 * 60 },
  { customer: "Ramón Esteve", status: "PENDING", lines: [["WAX-PAIL-5", 1], ["WAX-PAIL-LID", 1]], progress: "none", ageHours: 28, inStageMinutes: 28 * 60 },
  { customer: "Sara Bello", status: "PENDING", lines: [["WAX-PAIL-5", 1]], progress: "none", ageHours: 27, inStageMinutes: 27 * 60 },
  { customer: "Tomás Gallo", status: "PENDING", lines: [["WAX-PAIL-5", 1]], progress: "none", ageHours: 26, inStageMinutes: 26 * 60 },
  { customer: "Olga Paredes", status: "PENDING", lines: [["WOOL-MER-RED", 2], ["MARKERS-10", 1]], progress: "none", ageHours: 2.5, inStageMinutes: 150 },
  // A sample card on a Pending order, so the seeded "Samples" pick group has an order (SPEC-picking A2).
  { customer: "Inés Serrano", status: "PENDING", lines: [["YARN-SMP", 2], ["WOOL-MER-NAVY", 1]], progress: "none", ageHours: 3.5, inStageMinutes: 210 },
  // A pail with something else, so switching the seeded "Pails" group to "Only these items" moves this
  // order to the catch-all while the five pails-only orders above stay (SPEC-picking A3 "Dev data").
  { customer: "Víctor Lara", status: "PENDING", lines: [["DYE-PAIL-5", 1], ["BOOK-WINTER", 1]], progress: "none", ageHours: 3, inStageMinutes: 180 },
  // Shipment plans (SPEC-shipment-plans, #348): three alike boxes in QA. No carrier takes more than two
  // boxes on one label (MAX-BOXES-2), so the cheapest plan ships boxes 1+2 together and box 3 alone.
  { customer: "Yago Benítez", status: "QA", lines: [["WOOL-MER-RED", 1], ["WOOL-MER-NAVY", 1], ["WOOL-ALP-CRM", 1]], progress: "packed", ageHours: 7, inStageMinutes: 8, splitPackages: true, address2: "MAX-BOXES-2", plans: true },
];

const flow: WorkflowStatus[] = ["PENDING", "PICKING", "PACKING", "QA", "READY", "COMPLETED"];

/** The statuses an order went through, in order, ending at its current one. */
function pathOf(order: DemoOrder): WorkflowStatus[] {
  if (order.status === "ON_HOLD" || order.status === "CANCELLED") {
    const from = order.from ?? "PENDING";
    return [...flow.slice(0, flow.indexOf(from) + 1), order.status];
  }
  const path = flow.slice(0, flow.indexOf(order.status) + 1);
  // A repack sends a Ready order back to Packing; it goes through QA again.
  return order.repacked ? [...path, "PACKING", "QA", "READY"] : path;
}

/**
 * The rules that give the queues meaningful priority before store-sync exists. Conditions use the
 * shapes of contracts' `PriorityRuleCondition` (this package can't depend on contracts).
 */
const demoRules: { name: string; condition: Prisma.InputJsonObject; priority: number }[] = [
  {
    name: "Rush Order",
    condition: { type: "lineItem", match: "sku", value: "RUSH-ORDER" },
    priority: 2,
  },
  {
    name: "Express shipping",
    condition: { type: "shippingMethod", contains: "Express" },
    priority: 1,
  },
  { name: "Waiting 2+ days", condition: { type: "orderAge", minHours: 48 }, priority: 1 },
];

/** What `demoRules` compute, set inline so the orders are right without core's recompute. */
function priorityOf(order: DemoOrder): number {
  if (order.lines.some(([sku]) => sku === "RUSH-ORDER")) return 2;
  if (order.method?.toLowerCase().includes("express") || order.ageHours >= 48) return 1;
  return 0;
}

const address = (
  name: string,
  street = "742 Evergreen Terrace",
  address2?: string,
  country = "US",
): Prisma.InputJsonObject => ({
  name,
  address1: street,
  ...(address2 ? { address2 } : {}),
  city: country === "CA" ? "Toronto" : "Austin",
  state: country === "CA" ? "ON" : "TX",
  postalCode: country === "CA" ? "M5V 2T6" : "78701",
  country,
});

/** Stacks seeded before dimensions existed get them on the next seed. */
const dimensionColumns = (p: DemoProduct) =>
  p.dims ? { lengthIn: p.dims[0], widthIn: p.dims[1], heightIn: p.dims[2] } : {};

export async function upsertProducts(
  db: Db,
): Promise<Map<string, { id: string; physical: boolean }>> {
  const bySku = new Map<string, { id: string; physical: boolean }>();
  for (const [i, p] of products.entries()) {
    const physical = p.physical ?? true;
    const row = await db.product.upsert({
      where: { wooProductId: ID_BASE + i + 1 },
      create: {
        wooProductId: ID_BASE + i + 1,
        type: physical ? "simple" : "virtual",
        name: p.name,
        sku: p.sku,
        priceCents: physical ? 1800 : 1500,
        weightOz: p.weightOz ?? null,
        ...dimensionColumns(p),
        binLocation: p.bin || null,
        physical,
        barcode: p.barcode ?? null,
        hsCode: p.customs?.hsCode ?? null,
        countryOfOrigin: p.customs?.countryOfOrigin ?? null,
        customsDescription: p.customs?.description ?? null,
        rawPayload: { demo: true },
        syncedAt: new Date(),
      },
      // Demo stacks seeded before barcodes existed get them on the next seed.
      update: { ...(p.barcode ? { barcode: p.barcode } : {}), ...dimensionColumns(p) },
    });
    bySku.set(p.sku, { id: row.id, physical: row.physical });
  }
  return bySku;
}

type DemoService = { carrierId: string; serviceId: string };

/** Both provider accounts, disabled, as Settings → Shipping would create them on first read. */
async function upsertProviderAccounts(db: Db): Promise<void> {
  for (const provider of ["SHIPSTATION", "BRIDGE_SOURCE"] as const) {
    await db.shippingProviderAccount.upsert({
      where: { provider },
      create: { provider },
      update: {},
    });
  }
}

type FakeService = {
  code: string;
  name: string;
  domestic: boolean;
  baseCents: number;
  perOzCents: number;
  days: number;
  guaranteed?: boolean;
};
type FakeCatalog = {
  provider: ShippingProviderId;
  providerData: Prisma.InputJsonObject;
  carriers: { externalId: string; code: string; name: string; services: FakeService[] }[];
};

// What core's fake providers (adapters/shipping/fake.ts) list and quote, for SHIPPING_PROVIDERS=fake.
// This package can't depend on core, so carriers/demo-shipping.test.ts holds these to the fakes.
// biome-ignore format: one service per line reads as a table
const fakeCatalogs: FakeCatalog[] = [
  {
    provider: "SHIPSTATION",
    providerData: {},
    carriers: [
      { externalId: "se-demo-ground", code: "demo_ground", name: "Demo Ground", services: [
        { code: "demo_ground", name: "Demo Ground", domestic: true, baseCents: 450, perOzCents: 12, days: 5 },
        { code: "demo_ground_saver", name: "Demo Ground Saver", domestic: true, baseCents: 395, perOzCents: 14, days: 7 },
      ] },
      { externalId: "se-demo-express", code: "demo_express", name: "Demo Express", services: [
        { code: "demo_express", name: "Demo Express", domestic: true, baseCents: 1250, perOzCents: 20, days: 2, guaranteed: true },
        { code: "demo_express_intl", name: "Demo Express International", domestic: false, baseCents: 3200, perOzCents: 40, days: 6 },
      ] },
    ],
  },
  {
    provider: "BRIDGE_SOURCE",
    providerData: { packageTypeCode: "CUSTOM" },
    carriers: [
      { externalId: "DEMOGND", code: "demo_ground", name: "Demo Ground", services: [
        { code: "GND", name: "Demo Ground", domestic: true, baseCents: 430, perOzCents: 13, days: 5 },
        { code: "GNDECO", name: "Demo Ground Economy", domestic: true, baseCents: 410, perOzCents: 13, days: 8 },
      ] },
      { externalId: "DEMOEXP", code: "demo_express", name: "Demo Express", services: [
        { code: "EXP", name: "Demo Express", domestic: true, baseCents: 1290, perOzCents: 18, days: 2, guaranteed: true },
        { code: "EXPINTL", name: "Demo Express International", domestic: false, baseCents: 3050, perOzCents: 42, days: 6 },
      ] },
    ],
  },
];

export type FakeServiceRow = DemoService & {
  provider: ShippingProviderId;
  carrierExternalId: string;
  carrierCode: string;
  service: FakeService;
};

/**
 * The fakes' carriers and services as a sync stores them, with the domestic ones on. Re-running
 * keeps whatever was switched since.
 */
export async function upsertFakeCatalogs(db: Db): Promise<FakeServiceRow[]> {
  const rows: FakeServiceRow[] = [];
  for (const { provider, providerData, carriers } of fakeCatalogs) {
    for (const { externalId, code, name, services } of carriers) {
      const carrier = await db.shippingCarrier.upsert({
        where: { provider_externalId: { provider, externalId } },
        create: { provider, externalId, code, name, enabled: true },
        // Demo stacks seeded when the code was the external id get the carrier's code.
        update: { code },
      });
      for (const service of services) {
        const row = await db.carrierService.upsert({
          where: { carrierId_code: { carrierId: carrier.id, code: service.code } },
          create: {
            carrierId: carrier.id,
            code: service.code,
            name: service.name,
            domestic: service.domestic,
            international: !service.domestic,
            enabled: service.domestic,
            providerData,
          },
          update: {},
        });
        if (service.domestic) {
          rows.push({
            provider,
            carrierExternalId: externalId,
            carrierCode: carrier.code,
            carrierId: carrier.id,
            serviceId: row.id,
            service,
          });
        }
      }
    }
  }
  return rows;
}

/** A demo ship-from, so Refresh rates works once a fake provider is turned on. */
export const demoShipFrom = {
  name: "Woolrus Warehouse",
  phone: "512-555-0100",
  address1: "100 Dock Rd",
  city: "Austin",
  state: "TX",
  postalCode: "78702",
  country: "US",
};

/** Core's FAKE_SHIPMENT_SURCHARGE_CENTS: inside each base price, paid once per shipment. */
const FAKE_SHIPMENT_SURCHARGE_CENTS = 200;

/** How long a rate without its own expiry is good for (core's RATE_TTL_HOURS). */
const RATE_TTL_HOURS = 24;
const providerOrder: ShippingProviderId[] = ["SHIPSTATION", "BRIDGE_SOURCE"];

/**
 * What each fake quotes for a package of `weightOz` (or one shipment of boxes this heavy: the
 * surcharge once, then each box's share), cheapest first, as core's rate fetch stores it. `drift`
 * scales a service's price, for history from before today's prices (Rate Lab's dev runs).
 */
export function fakeRates(
  services: FakeServiceRow[],
  weightOz: number | number[],
  shipmentId: string,
  now: Date,
  drift: (row: FakeServiceRow) => number = () => 1,
) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return services
    .map((row) => {
      const { provider, carrierExternalId, carrierCode, carrierId, serviceId, service } = row;
      const boxes = typeof weightOz === "number" ? [weightOz] : weightOz;
      const price = boxes.reduce(
        (sum, oz) =>
          sum +
          service.baseCents -
          FAKE_SHIPMENT_SURCHARGE_CENTS +
          service.perOzCents * Math.ceil(oz),
        FAKE_SHIPMENT_SURCHARGE_CENTS,
      );
      const amountCents = Math.round(price * drift(row));
      // ShipStation quotes with a rate id and a delivery estimate; Bridge Source with neither.
      const shipStation = provider === "SHIPSTATION";
      return {
        provider,
        carrierId,
        serviceId,
        providerRateId: shipStation
          ? `se-rate:${carrierExternalId}:${service.code}:${amountCents}`
          : null,
        providerShipmentId: shipStation ? shipmentId : null,
        carrierCode,
        serviceCode: service.code,
        serviceName: service.name,
        amountCents,
        currency: "USD",
        deliveryDays: shipStation ? service.days : null,
        estimatedDeliveryAt: shipStation
          ? new Date(day.getTime() + service.days * 86_400_000)
          : null,
        guaranteed: service.guaranteed ?? false,
        trackable: true,
        fetchedAt: now,
        expiresAt: new Date(now.getTime() + RATE_TTL_HOURS * 3_600_000),
      };
    })
    .sort(
      (a, b) =>
        a.amountCents - b.amountCents ||
        (a.deliveryDays ?? Number.POSITIVE_INFINITY) -
          (b.deliveryDays ?? Number.POSITIVE_INFINITY) ||
        providerOrder.indexOf(a.provider) - providerOrder.indexOf(b.provider) ||
        a.serviceName.localeCompare(b.serviceName),
    )
    .map((rate, i) => ({ ...rate, selected: i === 0 }));
}

/** What the fake ShipStation's address check answers: any "Street" becomes "St". */
export function fakeShipTo(original: Prisma.InputJsonObject, now: Date) {
  const street = String(original.address1);
  const fixed = street.replace(/\bStreet\b/g, "St");
  const corrected = fixed !== street;
  return {
    shipTo: corrected ? { ...original, address1: fixed } : original,
    shipToOriginal: original,
    shipToStatus: corrected ? ("CORRECTED" as const) : ("VERIFIED" as const),
    shipToMessages: corrected ? ["Street abbreviated."] : [],
    shipToCheckedAt: now,
  };
}

/**
 * How demo packages past Packing get their rates: from both fakes (SHIPPING_PROVIDERS=fake), or
 * one placeholder USPS rate on verified packages otherwise.
 */
type DemoShipping = { fake: FakeServiceRow[] } | { placeholder: DemoService };

/** The carrier and service the placeholder demo rates point at, without the fake providers. */
async function upsertDemoService(db: Db): Promise<DemoService> {
  const carrier = await db.shippingCarrier.upsert({
    where: { provider_externalId: { provider: "SHIPSTATION", externalId: "demo-usps" } },
    create: {
      provider: "SHIPSTATION",
      externalId: "demo-usps",
      code: "usps",
      name: "USPS",
      enabled: true,
    },
    update: {},
  });
  const service = await db.carrierService.upsert({
    where: { carrierId_code: { carrierId: carrier.id, code: "usps_ground_advantage" } },
    create: {
      carrierId: carrier.id,
      code: "usps_ground_advantage",
      name: "USPS Ground Advantage",
      domestic: true,
      international: false,
      enabled: true,
    },
    update: {},
  });
  return { carrierId: carrier.id, serviceId: service.id };
}

/**
 * The default zone's id. The zones migration creates Standard; a database emptied since (core's
 * tests truncate every table) gets it back here, as core's `defaultZone` does.
 */
export async function defaultZoneId(db: Db | DbTx): Promise<string> {
  const zone = await db.zone.findFirst({ where: { isDefault: true }, select: { id: true } });
  if (zone) return zone.id;
  await db.$executeRaw`INSERT INTO zones (id, name, position, stage_order, shipping_mode, is_default, updated_at)
    VALUES (gen_random_uuid(), 'Standard', 0, 'PICK_PACK_QA', 'CARRIER_LABELS', true, now())
    ON CONFLICT DO NOTHING`;
  return (await db.zone.findFirstOrThrow({ where: { isDefault: true }, select: { id: true } })).id;
}

async function createDemoOrder(
  tx: DbTx,
  index: number,
  spec: DemoOrder,
  catalog: Map<string, { id: string; physical: boolean }>,
  boxId: string | null,
  shipping: DemoShipping,
  people: DemoPeople,
  now: Date,
): Promise<void> {
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const orderedAt = hoursAgo(spec.ageHours);
  const enteredAt = new Date(now.getTime() - spec.inStageMinutes * 60_000);
  const path = pathOf(spec);
  const picked = spec.progress !== "none";

  const order = await tx.order.create({
    data: {
      zoneId: await defaultZoneId(tx),
      wooOrderId: ID_BASE + index + 1,
      number: String(9001 + index),
      wooStatus:
        spec.status === "COMPLETED"
          ? "completed"
          : spec.status === "CANCELLED"
            ? "cancelled"
            : "processing",
      currency: "USD",
      customerName: spec.customer,
      customerEmail: `${spec.customer.split(" ")[0]?.toLowerCase()}@example.test`,
      shippingAddress: address(spec.customer, spec.street, spec.address2, spec.country),
      billingAddress: address(spec.customer, spec.street, spec.address2, spec.country),
      totalCents: spec.lines.reduce((sum, [, qty]) => sum + qty * 1800, 0),
      shippingMethod: spec.method ?? "Flat rate",
      orderedAt,
      wooModifiedAt: orderedAt,
      syncedAt: orderedAt,
      rawPayload: { demo: true },
      status: spec.status,
      statusChangedAt: enteredAt,
      priority: priorityOf(spec),
      holdReason: spec.status === "ON_HOLD" ? (spec.reason ?? null) : null,
      heldFromStatus: spec.status === "ON_HOLD" ? (spec.from ?? null) : null,
      completedAt: spec.status === "COMPLETED" ? enteredAt : null,
    },
  });

  const physicalLines: { id: string; active: number }[] = [];
  // What the activity dev data acts on (SPEC-order-activity "Dev data").
  const issueRows: {
    id: string;
    type: QualityIssueType;
    severity: QualityIssueSeverity;
    stage: string;
  }[] = [];
  const boxes: { id: string; number: number; items: { id: string; quantity: number }[] }[] = [];
  for (const [lineIndex, [sku, quantity]] of spec.lines.entries()) {
    const product = catalog.get(sku);
    if (!product) throw new Error(`Demo order uses unknown SKU ${sku}`);
    const voided =
      (lineIndex === 0 ? (spec.voidFirst ?? 0) : 0) +
      (spec.voids ?? []).filter((v) => v.line === lineIndex).reduce((n, v) => n + v.quantity, 0);
    const active = quantity - voided;
    const pickStatus: PickStatus = picked && product.physical ? "PICKED" : "PENDING";
    const item = await tx.orderItem.create({
      data: {
        orderId: order.id,
        wooLineItemId: ID_BASE + (index + 1) * 100 + lineIndex,
        productId: product.id,
        name: products.find((p) => p.sku === sku)?.name ?? sku,
        sku,
        quantity,
        unitPriceCents: 1800,
        pickStatus,
        pickedQuantity: pickStatus === "PICKED" ? active : 0,
        pickedAt: pickStatus === "PICKED" ? enteredAt : null,
      },
    });
    if (voided > 0) {
      await tx.itemVoid.create({
        data: {
          orderId: order.id,
          orderItemId: item.id,
          quantity: voided,
          reason: "Damaged skein",
          stage: "PICKING",
          voidedAt: enteredAt,
        },
      });
    }
    for (const v of spec.voids?.filter((x) => x.line === lineIndex) ?? []) {
      await tx.itemVoid.create({
        data: {
          orderId: order.id,
          orderItemId: item.id,
          quantity: v.quantity,
          reason: "Out of stock",
          stage: "PICKING",
          voidedAt: enteredAt,
          ...(v.resolved
            ? {
                resolution: "REFUNDED" as const,
                resolutionNotes: "Refunded in WooCommerce",
                resolvedAt: now,
              }
            : {}),
        },
      });
    }
    if (product.physical) physicalLines.push({ id: item.id, active });
  }

  for (const issue of spec.issues ?? []) {
    const resolved = (issue.status ?? "OPEN") !== "OPEN";
    const row = await tx.qualityIssue.create({
      data: {
        orderId: order.id,
        type: issue.type,
        severity: issue.severity,
        description: issue.description,
        discoveredStage: issue.stage,
        customerReported: issue.customerReported ?? false,
        status: issue.status ?? "OPEN",
        resolutionNotes: resolved ? (issue.resolution ?? null) : null,
        resolvedAt: resolved ? now : null,
        createdAt: enteredAt,
      },
    });
    issueRows.push({ id: row.id, type: issue.type, severity: issue.severity, stage: issue.stage });
    if (issue.note) {
      await tx.note.create({
        data: { orderId: order.id, qualityIssueId: row.id, content: issue.note },
      });
    }
  }

  if (spec.progress === "packed" || spec.progress === "verified" || spec.progress === "labeled") {
    const verified = spec.progress !== "packed";
    const groups = spec.splitPackages ? physicalLines.map((line) => [line]) : [physicalLines];
    for (const [groupIndex, group] of groups.entries()) {
      const number = groupIndex + 1;
      const pkg = await tx.package.create({
        // Without a box (none seeded), the override dimensions satisfy the packed gate instead.
        data: {
          orderId: order.id,
          number,
          boxId,
          weightOz: 24,
          ...(boxId ? {} : { lengthIn: 10, widthIn: 8, heightIn: 4 }),
        },
      });
      const box = { id: pkg.id, number, items: [] as { id: string; quantity: number }[] };
      boxes.push(box);
      for (const line of group) {
        const packed = await tx.packageItem.create({
          data: {
            packageId: pkg.id,
            orderItemId: line.id,
            quantity: line.active,
            packedAt: enteredAt,
            qaVerifiedAt: verified ? enteredAt : null,
          },
        });
        box.items.push({ id: packed.id, quantity: line.active });
      }
      // Packing → QA fetched rates for every package that got that far.
      const rated = "fake" in shipping && ["QA", "READY", "COMPLETED"].includes(spec.status);
      let bought = {
        provider: "SHIPSTATION" as ShippingProviderId,
        carrierCode: "usps",
        serviceCode: "usps_ground_advantage",
        costCents: 650,
      };
      if (rated && "fake" in shipping) {
        await tx.package.update({
          where: { id: pkg.id },
          data: { ratesStatus: "READY", ratesFetchedAt: now },
        });
        const rateSetId = await singleRateSet(tx, order, box, "READY", now);
        const rates = fakeRates(shipping.fake, 24, `se-shp-demo-${index + 1}-${number}`, now);
        await tx.shippingRate.createMany({ data: rates.map((r) => ({ ...r, rateSetId })) });
        const [cheapest] = rates;
        if (cheapest) bought = { ...cheapest, costCents: cheapest.amountCents };
        await tx.order.update({
          where: { id: order.id },
          data: fakeShipTo(address(spec.customer, spec.street, spec.address2, spec.country), now),
        });
      } else if (verified && "placeholder" in shipping) {
        await tx.shippingRate.create({
          data: {
            rateSetId: await singleRateSet(tx, order, box, "NONE", null),
            provider: "SHIPSTATION",
            ...shipping.placeholder,
            providerRateId: `demo-rate-${index + 1}-${number}`,
            carrierCode: "usps",
            serviceCode: "usps_ground_advantage",
            serviceName: "USPS Ground Advantage",
            amountCents: 650,
            currency: "USD",
            selected: true,
          },
        });
      }
      if (spec.progress === "labeled") {
        const trackingNumber = `9400100000000000${String(index + 1).padStart(6, "0")}${number === 1 ? "" : number}`;
        await tx.shippingLabel.create({
          data: {
            orderId: order.id,
            status: "ACTIVE",
            provider: bought.provider,
            idempotencyKey:
              number === 1 ? `demo-label-${index + 1}` : `demo-label-${index + 1}-${number}`,
            trackingNumber,
            carrierCode: bought.carrierCode,
            serviceCode: bought.serviceCode,
            costCents: bought.costCents,
            currency: "USD",
            purchasedAt: enteredAt,
            packages: { create: { packageId: pkg.id, position: 1, trackingNumber } },
          },
        });
      }
    }
  }

  if (spec.plans && "fake" in shipping) {
    await seedDemoPlans(tx, order.id, boxes, shipping.fake, `se-shp-demo-${index + 1}`, now);
  }

  // History: the import into Pending, then each move, spread evenly up to the current status. The
  // floor's moves carry who made them, so the activity summary has people to show.
  const steps = path.length;
  const span = enteredAt.getTime() - orderedAt.getTime();
  const moves = path.map((to, step) => ({
    from: step === 0 ? null : (path[step - 1] ?? null),
    to,
    at:
      step === steps - 1
        ? enteredAt
        : step === 0
          ? orderedAt
          : new Date(orderedAt.getTime() + (span * step) / (steps - 1)),
  }));
  const mover = (from: WorkflowStatus | null, to: WorkflowStatus) =>
    to === "PICKING" || (to === "PACKING" && from === "PICKING")
      ? people.picker
      : to === "PACKING" || to === "QA"
        ? people.packer
        : to === "READY"
          ? people.qa
          : null;
  for (const [step, move] of moves.entries()) {
    await tx.orderStageEvent.create({
      data: {
        orderId: order.id,
        fromStatus: move.from,
        toStatus: move.to,
        actorId: mover(move.from, move.to),
        reason: step === steps - 1 && spec.reason ? spec.reason : null,
        at: move.at,
      },
    });
  }

  await seedDemoActivity(tx, {
    order: order.id,
    spec,
    moves,
    physicalLines,
    boxes,
    issueRows,
    people,
    now,
    enteredAt,
  });
}

/** A box's single-package rate set (SPEC-shipment-plans), as a rate fetch writes it; returns its id. */
async function singleRateSet(
  tx: DbTx,
  order: { id: string; rateGeneration: number },
  box: { id: string; number: number },
  ratesStatus: "NONE" | "READY",
  fetchedAt: Date | null,
): Promise<string> {
  const set = await tx.rateSet.create({
    data: {
      orderId: order.id,
      generation: order.rateGeneration,
      key: String(box.number),
      ratesStatus,
      fetchedAt,
      packages: { create: { packageId: box.id } },
    },
    select: { id: true },
  });
  return set.id;
}

/**
 * The groupings of an order's alike boxes as `rates.groups` writes them: a set for every 2+ boxes,
 * each priced as the fakes quote that shipment. A set over `MAX-BOXES-<n>` gets no rate (FAILED,
 * no error), as every service refuses it. Then the cheapest plan is selected, as the job does.
 */
async function seedDemoPlans(
  tx: DbTx,
  orderId: string,
  boxes: { id: string; number: number }[],
  services: FakeServiceRow[],
  shipmentId: string,
  now: Date,
): Promise<void> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
  const line2 = String((order.shipTo as Prisma.JsonObject | null)?.address2 ?? "");
  const maxBoxes = Number(/MAX-BOXES-(\d+)/.exec(line2)?.[1] ?? Number.POSITIVE_INFINITY);
  await tx.rateSet.updateMany({
    where: { orderId },
    data: { ratesStatus: "READY", fetchedAt: now },
  });
  // Every set of 2+ boxes, in the job's order (alike sets copy one quote, so the price is the same).
  for (let mask = 1; mask < 2 ** boxes.length; mask++) {
    const members = boxes.filter((_, i) => mask & (2 ** i));
    if (members.length < 2) continue;
    const key = members.map((b) => b.number).join("+");
    const rates =
      members.length > maxBoxes
        ? []
        : fakeRates(
            services,
            members.map(() => 24),
            `${shipmentId}-${key}`,
            now,
          );
    await tx.rateSet.create({
      data: {
        orderId,
        generation: order.rateGeneration,
        key,
        ratesStatus: rates.length > 0 ? "READY" : "FAILED",
        fetchedAt: now,
        packages: { create: members.map((b) => ({ packageId: b.id })) },
        rates: { create: rates.map((rate) => ({ ...rate, selected: false })) },
      },
    });
  }

  // The plan rule (core's choosePlan): each set on its cheapest rate QA can buy, the cheapest total
  // wins, fewer labels on a tie. Bridge Source sells only with booking switched on.
  const bridge = await tx.shippingProviderAccount.findUnique({
    where: { provider: "BRIDGE_SOURCE" },
  });
  const bridgeBooks =
    (bridge?.config as { bookingEnabled?: unknown } | null)?.bookingEnabled === true;
  const sets = await tx.rateSet.findMany({
    where: { orderId },
    include: { packages: true, rates: { orderBy: { amountCents: "asc" } } },
  });
  const quoted = sets.flatMap((set) => {
    const rate = set.rates.find((r) => r.provider !== "BRIDGE_SOURCE" || bridgeBooks);
    return rate ? [{ key: set.key, members: set.packages.map((p) => p.packageId), rate }] : [];
  });
  const singleOf = (box: { number: number }) => quoted.find((q) => q.key === String(box.number));
  const plans = [
    boxes.map(singleOf),
    ...quoted
      .filter((q) => q.members.length > 1)
      .sort((x, y) => x.key.localeCompare(y.key))
      .map((group) => [group, ...boxes.filter((b) => !group.members.includes(b.id)).map(singleOf)]),
  ]
    .filter((plan) => plan.every(Boolean))
    .map((plan) => ({
      rateIds: plan.map((q) => q?.rate.id as string),
      total: plan.reduce((sum, q) => sum + (q?.rate.amountCents ?? 0), 0),
    }))
    .sort((x, y) => x.total - y.total || x.rateIds.length - y.rateIds.length);
  const [best] = plans;
  if (best) {
    await tx.shippingRate.updateMany({
      where: { rateSet: { orderId }, selected: true },
      data: { selected: false },
    });
    await tx.shippingRate.updateMany({
      where: { id: { in: best.rateIds } },
      data: { selected: true },
    });
  }
  await tx.order.update({ where: { id: orderId }, data: { plansStatus: "READY" } });
}

type DemoMove = { from: WorkflowStatus | null; to: WorkflowStatus; at: Date };

/** The floor's demo users, who did the seeded work. */
type DemoPeople = { picker: string; packer: string; qa: string };

const demoPeople = [
  { key: "picker", name: "Rita Picker", email: "demo-picker@example.test", roles: ["PICKER"] },
  { key: "packer", name: "Pablo Packer", email: "demo-packer@example.test", roles: ["PACKER"] },
  { key: "qa", name: "Quinn Checker", email: "demo-qa@example.test", roles: ["QA"] },
] as const;

async function upsertDemoPeople(db: Db): Promise<DemoPeople> {
  const ids: Partial<DemoPeople> = {};
  for (const { key, name, email, roles } of demoPeople) {
    const user = await db.user.upsert({
      where: { email },
      // Every new user gets the default zone (SPEC-zones "Zone access"), or they see no queue.
      create: {
        name,
        email,
        roles: [...roles],
        zones: { create: [{ zoneId: await defaultZoneId(db) }] },
      },
      update: {},
    });
    ids[key] = user.id;
  }
  return ids as DemoPeople;
}

/**
 * Audit rows and scan misses in each stay, from the stage people (SPEC-order-activity "Dev data"):
 * picks (one batch), boxes added and weighed (one reweigh), QA verifications (two refused scans on
 * one order), a repack's second packing round, and each issue's report.
 */
async function seedDemoActivity(
  tx: DbTx,
  {
    order,
    spec,
    moves,
    physicalLines,
    boxes,
    issueRows,
    people,
    now,
    enteredAt,
  }: {
    order: string;
    spec: DemoOrder;
    moves: DemoMove[];
    physicalLines: { id: string; active: number }[];
    boxes: { id: string; number: number; items: { id: string; quantity: number }[] }[];
    issueRows: {
      id: string;
      type: QualityIssueType;
      severity: QualityIssueSeverity;
      stage: string;
    }[];
    people: DemoPeople;
    now: Date;
    enteredAt: Date;
  },
): Promise<void> {
  const audit = (
    actorId: string | null,
    entityType: string,
    entityId: string,
    action: string,
    at: Date,
    change: { before?: Prisma.InputJsonObject; after?: Prisma.InputJsonObject } = {},
  ) =>
    tx.auditEvent.create({
      data: { actorId, entityType, entityId, orderId: order, action, at, ...change },
    });
  let packingRound = 0;
  for (const [step, move] of moves.entries()) {
    const start = move.at.getTime();
    const end = (moves[step + 1]?.at ?? now).getTime();
    /** A moment `f` of the way through this stay. */
    const at = (f: number) => new Date(start + Math.max(1, (end - start) * f));
    if (move.to === "PICKING" && spec.progress !== "none") {
      if (spec.batch) {
        const together = orders.filter((o) => o.batch === spec.batch).length;
        await audit(
          people.picker,
          "PickBatch",
          `demo-batch-${spec.batch}`,
          "pickBatch.create",
          at(0),
          {
            after: {
              number: spec.batch,
              orders: Array.from({ length: together }, (_, i) => `demo-${i}`),
            },
          },
        );
      }
      for (const [k, line] of physicalLines.entries()) {
        if (line.active === 0) continue;
        await audit(
          people.picker,
          "OrderItem",
          line.id,
          "pick.pickLine",
          at((k + 1) / (physicalLines.length + 1)),
          {
            before: { pickedQuantity: 0 },
            after: { pickedQuantity: line.active },
          },
        );
      }
    }
    if (move.to === "PACKING" && boxes.length > 0) {
      packingRound += 1;
      for (const box of boxes) {
        if (packingRound === 1) {
          await audit(people.packer, "Package", box.id, "package.add", at(0.2), {
            after: { number: box.number },
          });
          if (spec.reweigh && box.number === 1) {
            await audit(people.packer, "Package", box.id, "package.setWeight", at(0.5), {
              before: { weightOz: null },
              after: { weightOz: 26 },
            });
          }
          await audit(people.packer, "Package", box.id, "package.setWeight", at(0.7), {
            before: { weightOz: spec.reweigh && box.number === 1 ? 26 : null },
            after: { weightOz: 24 },
          });
        } else {
          // The repack: the box reopened and weighed again.
          await audit(people.packer, "Package", box.id, "package.setWeight", at(0.5), {
            before: { weightOz: 24 },
            after: { weightOz: 25 },
          });
        }
      }
    }
    if (move.to === "QA") {
      if (spec.qaMisses) {
        await tx.scanMiss.createMany({
          data: [
            {
              orderId: order,
              stage: "QA",
              kind: "NOT_ON_ORDER",
              code: "0700000000028",
              productName: "Merino yarn, Navy",
              actorId: people.qa,
              at: at(0.3),
            },
            {
              orderId: order,
              stage: "QA",
              kind: "UNKNOWN_CODE",
              code: "4006381333931",
              actorId: people.qa,
              at: at(0.5),
            },
          ],
        });
      }
      const verified = spec.progress === "verified" || spec.progress === "labeled";
      const done = moves[step + 1] !== undefined;
      if (verified || done) {
        for (const box of boxes) {
          for (const [k, item] of box.items.entries()) {
            await audit(
              people.qa,
              "PackageItem",
              item.id,
              "packageItem.verify",
              at(0.6 + k * 0.05),
              {
                before: { verifiedQuantity: 0, quantity: item.quantity },
                after: { verifiedQuantity: item.quantity, quantity: item.quantity },
              },
            );
          }
        }
      }
    }
  }
  const reporter: Record<string, string | null> = {
    PICKING: people.picker,
    PACKING: people.packer,
    QA: people.qa,
  };
  for (const issue of issueRows) {
    await audit(
      reporter[issue.stage] ?? null,
      "QualityIssue",
      issue.id,
      "issue.report",
      enteredAt,
      {
        after: { type: issue.type, severity: issue.severity },
      },
    );
  }
}

/** Adds the demo rules whose name isn't taken yet, after any existing ones. */
async function seedDemoRules(db: Db): Promise<void> {
  for (const rule of demoRules) {
    if (await db.priorityRule.findFirst({ where: { name: rule.name } })) continue;
    const last = await db.priorityRule.aggregate({ _max: { position: true } });
    await db.priorityRule.create({ data: { ...rule, position: (last._max.position ?? -1) + 1 } });
  }
}

/**
 * Adds the demo rules and orders that don't exist yet, and both shipping provider accounts
 * (disabled). With `fakeShipping` (SHIPPING_PROVIDERS=fake) the orders past Packing carry rates
 * from both fake providers (SPEC-carriers "Dev data"). Returns how many orders were created.
 */
export async function seedDemoOrders(
  db: Db,
  { now = new Date(), fakeShipping = false }: { now?: Date; fakeShipping?: boolean } = {},
) {
  await seedDemoRules(db);
  await upsertProviderAccounts(db);
  const catalog = await upsertProducts(db);
  const box = await db.box.findFirst({ where: { archivedAt: null }, orderBy: { name: "asc" } });
  let shipping: DemoShipping;
  if (fakeShipping) {
    shipping = { fake: await upsertFakeCatalogs(db) };
    await db.settings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
    await db.settings.updateMany({
      where: { shipFromAddress: { equals: Prisma.DbNull } },
      data: { shipFromAddress: demoShipFrom },
    });
  } else {
    shipping = { placeholder: await upsertDemoService(db) };
  }

  const people = await upsertDemoPeople(db);
  let created = 0;
  for (const [index, spec] of orders.entries()) {
    const exists = await db.order.findUnique({ where: { wooOrderId: ID_BASE + index + 1 } });
    if (exists) continue;
    await db.$transaction((tx) =>
      createDemoOrder(tx, index, spec, catalog, box?.id ?? null, shipping, people, now),
    );
    created += 1;
  }
  return created;
}
