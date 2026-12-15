import { createDb } from "../src/index";
import { seedFreightCarriers } from "./seed-freight";
import { seedDemoFreight } from "./seed-freight-demo";
import { seedDemoInserts } from "./seed-inserts";
import { seedDemoKits } from "./seed-kits";
import { seedDemoOrders } from "./seed-orders";
import { seedPickGroups } from "./seed-pick-groups";
import { seedRateLab } from "./seed-rate-lab";
import { seedReportingHistory } from "./seed-reporting";
import { seedDemoReturns } from "./seed-returns";
import { seedDemoZones } from "./seed-zones";

const db = createDb();

// Each box's barcode is the one posted at its shelf (SPEC-packing A1): scanning it adds a package.
const boxes = [
  {
    name: "Small mailer",
    lengthIn: 6,
    widthIn: 4,
    heightIn: 2,
    maxWeightOz: 64,
    tareWeightOz: 1.5,
    barcode: "BOX-SMALL",
  },
  {
    name: "Medium box",
    lengthIn: 10,
    widthIn: 8,
    heightIn: 4,
    minWeightOz: 12,
    maxWeightOz: 320,
    tareWeightOz: 5,
    barcode: "BOX-MEDIUM",
    outerLengthIn: 10.25,
    outerWidthIn: 8.25,
    outerHeightIn: 4.25,
  },
  {
    name: "Large box",
    lengthIn: 14,
    widthIn: 12,
    heightIn: 8,
    minWeightOz: 32,
    maxWeightOz: 800,
    tareWeightOz: 9,
    barcode: "BOX-LARGE",
  },
];

/**
 * Two demo groups for the pack screen's picker (SPEC-packing A2), with "Large box" left ungrouped
 * so "Other boxes" shows. A box someone already grouped keeps its group.
 */
const boxGroups = [
  { name: "Mailers", position: 1, boxes: ["Small mailer"] },
  { name: "Cartons", position: 2, boxes: ["Medium box"] },
];

async function seedBoxGroups() {
  for (const { boxes: names, ...group } of boxGroups) {
    const existing = await db.boxGroup.findFirst({
      where: { name: { equals: group.name, mode: "insensitive" } },
    });
    const { id } = existing ?? (await db.boxGroup.create({ data: group }));
    await db.box.updateMany({
      where: { name: { in: names }, groupId: null },
      data: { groupId: id },
    });
  }
  console.log(`Seeded ${boxGroups.length} box groups`);
}

async function main() {
  await db.settings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  for (const box of boxes) {
    await db.box.upsert({ where: { name: box.name }, create: box, update: {} });
  }
  console.log(`Seeded settings and ${boxes.length} boxes`);
  const production = process.env.NODE_ENV === "production";
  if (await seedFreightCarriers(db, { production })) console.log("Seeded the DDS Freight carrier");

  // Demo data is for the dev stack only (SPEC-workflow "Dev data"); with the fake shipping
  // providers it carries their rates too (SPEC-carriers "Dev data"), and Rate Lab's runs
  // (SPEC-rate-lab "Dev data").
  if (process.env.NODE_ENV !== "production") {
    const fakeShipping = process.env.SHIPPING_PROVIDERS === "fake";
    await seedBoxGroups();
    console.log(`Seeded ${await seedDemoOrders(db, { fakeShipping })} demo orders`);
    // Samples and Pails, and demo products linked to Lumexia item types (SPEC-picking A2).
    console.log(`Seeded ${await seedPickGroups(db)} pick groups`);
    // A Freight zone, its rule, its crew and orders (SPEC-zones, #238).
    console.log(`Seeded the Freight zone and ${await seedDemoZones(db)} freight orders`);
    // A Scheduler and freight orders in each booking state, for the Freight board (SPEC-freight, #251).
    console.log(`Seeded ${await seedDemoFreight(db)} freight orders for the Freight board`);
    // The 4-pack and 3-pack kits and a pack order, resolved into gallons (SPEC-kits, #306).
    console.log(`Seeded ${await seedDemoKits(db)} kits and the pack order`);
    // The Autumn sample pack kit and the Autumn samples rule (SPEC-inserts, #330).
    console.log(`Seeded ${await seedDemoInserts(db)} insert rules`);
    // A Completed order with a return in each working state (SPEC-returns "Dev data", #377).
    console.log(`Seeded ${await seedDemoReturns(db)} returns`);
    console.log(`Seeded Rate Lab data and ${await seedRateLab(db, { fakeShipping })} lab runs`);
    // 30 days of shipped orders, so every report has something to show (SPEC-reporting "Dev data").
    console.log(`Seeded ${await seedReportingHistory(db)} shipped orders of report history`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
