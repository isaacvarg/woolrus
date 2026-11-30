import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// A freight zone (pick → pack → QA, SPEC-zones #235): the packer builds two pallets with typed
// sizes and weights, QA verifies items per pallet with no rates or labels, and the order reaches
// Ready with nothing quoted or bought. Zones are never deleted: this one is archived after.

const db = createDb();
const zoneIds: string[] = [];

test.afterAll(async () => {
  await deleteCreatedOrders();
  await db.zone.updateMany({ where: { id: { in: zoneIds } }, data: { archivedAt: new Date() } });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

async function freightZone() {
  const zone = await db.zone.create({
    data: {
      name: `E2E Freight ${crypto.randomUUID().slice(0, 8)}`,
      position: 100,
      stageOrder: "PICK_PACK_QA",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(zone.id);
  return zone;
}

async function addPallet(page: Page, size: [string, string, string], weightLb: string) {
  await page.getByRole("button", { name: "Add pallet" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a pallet" });
  await dialog.getByLabel("Length").fill(size[0]);
  await dialog.getByLabel("Width").fill(size[1]);
  await dialog.getByLabel("Height").fill(size[2]);
  await dialog.getByLabel("Weight (lb)").fill(weightLb);
  await dialog.getByRole("button", { name: "Add pallet" }).click();
  await expect(dialog).toBeHidden(slowRender);
}

test("a freight order packs onto two pallets and passes QA with no rates or labels", async ({
  page,
}) => {
  // Two screens' first dev compiles in one journey.
  test.setTimeout(120_000);
  const zone = await freightZone();
  const order = await createOrder({ zoneId: zone.id, status: "PACKING", quantity: 4 });

  // Packing: only pallets are offered.
  const packer = await signInAs(page, ["PACKER"]);
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: packer.id, claimedAt: new Date() },
  });
  // Freight staff work in the freight zone (SPEC-zones "Zone access").
  await db.userZone.create({ data: { userId: packer.id, zoneId: zone.id } });
  await page.goto(`/pack/${order.id}`, slowRender);
  await expect(page.getByRole("heading", { name: `Pack #${order.number}` })).toBeVisible(
    slowRender,
  );
  await expect(page.getByRole("button", { name: "Add package" })).toHaveCount(0);

  await addPallet(page, ["48", "40", "50"], "800");
  await addPallet(page, ["48", "40", "30"], "250.5");
  const pallets = page.getByTestId("pack-package");
  await expect(pallets).toHaveCount(2);
  await expect(pallets.filter({ hasText: "Pallet 1 of 2" })).toHaveCount(1);
  await expect(pallets.filter({ hasText: "Pallet 2 of 2" })).toHaveCount(1);

  // The new pallet is selected: one unit onto it, the rest onto the first.
  const item = page.getByTestId("pack-item");
  await item.getByRole("button", { name: "Put one E2E item in the selected package" }).click();
  await expect(item.getByTestId("pack-left")).toHaveText("3 left");
  await page.getByRole("button", { name: "Actions for package 1" }).click();
  await page.getByRole("menuitem", { name: "Put everything left here" }).click();
  await expect(item).toHaveCount(0);

  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect
    .poll(() => db.order.findUniqueOrThrow({ where: { id: order.id } }))
    .toMatchObject({
      status: "QA",
    });
  const packages = await db.package.findMany({
    where: { orderId: order.id },
    orderBy: { number: "asc" },
    select: { kind: true, boxId: true, weightOz: true, ratesStatus: true },
  });
  expect(packages.map((p) => [p.kind, p.boxId, p.weightOz?.toNumber(), p.ratesStatus])).toEqual([
    ["PALLET", null, 12_800, "NONE"],
    ["PALLET", null, 4008, "NONE"],
  ]);

  // QA: items per pallet, no rate or label sections.
  const qa = await signInAs(page, ["QA"]);
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: qa.id, claimedAt: new Date() },
  });
  // Freight staff work in the freight zone (SPEC-zones "Zone access").
  await db.userZone.create({ data: { userId: qa.id, zoneId: zone.id } });
  await page.goto(`/qa/${order.id}`, slowRender);
  await expect(page.getByRole("heading", { name: `QA #${order.number}` })).toBeVisible(slowRender);
  await expect(page.getByRole("button", { name: "Refresh rates" })).toHaveCount(0);
  await expect(page.getByTestId("qa-label")).toHaveCount(0);

  for (const number of [1, 2]) {
    await page
      .getByTestId("qa-package-tile")
      .and(page.locator(`[data-package="${number}"]`))
      .click();
    const card = page.getByTestId("qa-package");
    await expect(card.getByRole("heading", { name: `Pallet ${number} of 2` })).toBeVisible();
    await card.getByTestId("qa-row").click();
    await expect(card.getByTestId("qa-row")).toHaveAttribute("data-verified", "true");
  }

  await page.getByTestId("qa-complete").click();
  await expect
    .poll(() => db.order.findUniqueOrThrow({ where: { id: order.id } }).then((o) => o.status))
    .toBe("READY");
  expect(await db.shippingLabel.count({ where: { package: { orderId: order.id } } })).toBe(0);
  expect(await db.shippingRate.count({ where: { package: { orderId: order.id } } })).toBe(0);
});
