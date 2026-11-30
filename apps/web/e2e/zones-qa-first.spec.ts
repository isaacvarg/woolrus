import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// A pick → QA → pack freight zone (SPEC-zones #236): QA verifies the picked lines by tap and
// scan, with no packages yet and no rate or label sections, then Packing builds a pallet and the
// order reaches Ready with nothing quoted or bought. Zones are never deleted: this one is archived.

const db = createDb();
const zoneIds: string[] = [];

test.afterAll(async () => {
  await deleteCreatedOrders();
  await db.zone.updateMany({ where: { id: { in: zoneIds } }, data: { archivedAt: new Date() } });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

/** Types `code` the way an HID scanner does: a fast burst of keys, then Enter. */
async function scanCode(page: Page, code: string) {
  await page.keyboard.type(code, { delay: 5 });
  await page.keyboard.press("Enter");
}

const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

test("QA verifies the picked lines, then the packer builds a pallet and the order is Ready", async ({
  page,
}) => {
  // Two screens' first dev compiles in one journey.
  test.setTimeout(120_000);
  const zone = await db.zone.create({
    data: {
      name: `E2E QA first ${crypto.randomUUID().slice(0, 8)}`,
      position: 100,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(zone.id);
  const sku = `E2E-QF-${crypto.randomUUID().slice(0, 6)}`;
  const order = await createOrder({ zoneId: zone.id, status: "QA", quantity: 3, sku });
  await db.orderItem.updateMany({
    where: { orderId: order.id },
    data: { pickStatus: "PICKED", pickedQuantity: 3, pickedAt: new Date() },
  });

  // QA: the picked line, no packages, no rates or labels.
  const qa = await signInAs(page, ["QA"]);
  await db.userZone.create({ data: { userId: qa.id, zoneId: zone.id } });
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: qa.id, claimedAt: new Date() },
  });
  await page.goto(`/qa/${order.id}`, slowRender);
  await expect(page.getByRole("heading", { name: `QA #${order.number}` })).toBeVisible(slowRender);
  const lines = page.getByTestId("qa-lines");
  await expect(lines.getByRole("heading", { name: /Picked items/ })).toBeVisible();
  await expect(page.getByTestId("qa-package")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh rates" })).toHaveCount(0);

  const row = lines.getByTestId("qa-row");
  await expect(row.getByTestId("qa-row-progress")).toHaveText("0 of 3");

  // A scan verifies one unit; a tap verifies the rest of the line.
  await scanCode(page, sku);
  await expect(row.getByTestId("qa-row-progress")).toHaveText("1 of 3");
  await row.click();
  await expect(row).toHaveAttribute("data-verified", "true");
  // Every unit is verified now: one more scan is refused, amber, not counted.
  await scanCode(page, sku);
  await expect(page.getByText("All E2E item are already verified.")).toBeVisible();
  await expect(row.getByTestId("qa-row-progress")).toHaveText("3 of 3");

  await page.getByTestId("qa-complete").click();
  await expect.poll(async () => (await orderRow(order.id)).status).toBe("PACKING");

  // Packing picks it up from QA: one pallet with everything on it, finished to Ready.
  const packer = await signInAs(page, ["PACKER"]);
  await db.userZone.create({ data: { userId: packer.id, zoneId: zone.id } });
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: packer.id, claimedAt: new Date() },
  });
  await page.goto(`/pack/${order.id}`, slowRender);
  await expect(page.getByRole("heading", { name: `Pack #${order.number}` })).toBeVisible(
    slowRender,
  );
  await page.getByRole("button", { name: "Add pallet" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a pallet" });
  await dialog.getByLabel("Length").fill("48");
  await dialog.getByLabel("Width").fill("40");
  await dialog.getByLabel("Height").fill("50");
  await dialog.getByLabel("Weight (lb)").fill("600");
  await dialog.getByRole("button", { name: "Add pallet" }).click();
  await expect(dialog).toBeHidden(slowRender);
  await page.getByRole("button", { name: "Actions for package 1" }).click();
  await page.getByRole("menuitem", { name: "Put everything left here" }).click();
  await expect(page.getByTestId("pack-item")).toHaveCount(0);

  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect.poll(async () => (await orderRow(order.id)).status).toBe("READY");
  // Packing is the last stage here: the order goes to Ready, not on to QA.
  await expect(
    page.getByRole("alert").filter({ hasText: `Order ${order.number} is now in Ready.` }),
  ).toBeVisible();
  expect(await db.shippingRate.count({ where: { package: { orderId: order.id } } })).toBe(0);
  expect(await db.shippingLabel.count({ where: { package: { orderId: order.id } } })).toBe(0);

  // A freight zone has no Ready queue (the Freight board stands in for it).
  const response = await page.goto(`/z/${zone.id}/queue/ready`);
  expect(response?.status()).toBe(404);
});
