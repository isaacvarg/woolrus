import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { withSettingsLock } from "./support/settings-lock";

// Require placards (SPEC-freight, #249): with the setting on, the packer sees each pallet's placard
// state and can't finish packing until every placard is printed and ticked Applied. Off, the
// packing screen shows no placard state. Zones are archived after.

const db = createDb();
const zoneIds: string[] = [];

test.afterAll(async () => {
  await deleteCreatedOrders();
  await db.zone.updateMany({ where: { id: { in: zoneIds } }, data: { archivedAt: new Date() } });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

/** A freight-zone order in Packing, both units packed onto two saved pallets, claimed by a packer. */
async function packedOnPallets(page: Page) {
  const zone = await db.zone.create({
    data: {
      name: `E2E Freight ${crypto.randomUUID().slice(0, 8)}`,
      position: 100,
      stageOrder: "PICK_PACK_QA",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(zone.id);
  const order = await createOrder({ zoneId: zone.id, status: "PACKING", quantity: 2 });
  const line = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  const pallets = [];
  for (const number of [1, 2]) {
    pallets.push(
      await db.package.create({
        data: {
          orderId: order.id,
          number,
          kind: "PALLET",
          lengthIn: 48,
          widthIn: 40,
          heightIn: 50,
          weightOz: 12_800,
          items: { create: { orderItemId: line.id, quantity: 1 } },
        },
      }),
    );
  }
  const packer = await signInAs(page, ["PACKER"]);
  await db.userZone.create({ data: { userId: packer.id, zoneId: zone.id } });
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: packer.id, claimedAt: new Date() },
  });
  return { zone, order, pallets };
}

const setRequirePlacards = (value: boolean) =>
  db.settings.update({ where: { id: 1 }, data: { freightRequirePlacards: value } });

test("with placards required, packing finishes only once every placard is printed and applied", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withSettingsLock(async () => {
    const before = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    try {
      await setRequirePlacards(true);
      const { zone, order, pallets } = await packedOnPallets(page);

      await page.goto(`/z/${zone.id}/pack/${order.id}`, slowRender);
      await expect(page.getByRole("heading", { name: `Pack #${order.number}` })).toBeVisible(
        slowRender,
      );
      const placards = page.getByTestId("pack-placard");
      await expect(placards).toHaveCount(2);
      await expect(placards.nth(0)).toHaveText("Waiting for placard print");
      await expect(placards.nth(1)).toHaveText("Waiting for placard print");
      const done = page.getByRole("button", { name: "Done", exact: true });
      await expect(done).toHaveCount(0);

      // QA prints the placards (stamped straight in the database here, as #248's print does).
      await db.package.updateMany({
        where: { id: { in: pallets.map((p) => p.id) } },
        data: { placardPrintedAt: new Date() },
      });
      await page.reload();
      await expect(placards.nth(0)).toContainText("Printed: mark applied", slowRender);
      await expect(done).toHaveCount(0);

      for (const number of [1, 2]) {
        const tick = page.getByRole("checkbox", { name: `Pallet ${number}: placard applied` });
        // The box is visually hidden behind its styled square: tap the label, as a packer would.
        await page.locator("label", { has: tick }).click();
        await expect(tick).toBeChecked();
      }
      await expect(placards.nth(0)).toContainText("Placard applied");
      await expect
        .poll(async () =>
          (await db.package.findMany({ where: { orderId: order.id } })).map(
            (p) => p.placardAppliedAt !== null,
          ),
        )
        .toEqual([true, true]);

      await done.click();
      await expect
        .poll(async () => (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status)
        .toBe("QA");
    } finally {
      await setRequirePlacards(before.freightRequirePlacards);
    }
  });
});

test("with placards optional, the packer sees no placard state and can finish", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withSettingsLock(async () => {
    const before = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    try {
      await setRequirePlacards(false);
      const { zone, order } = await packedOnPallets(page);

      await page.goto(`/z/${zone.id}/pack/${order.id}`, slowRender);
      await expect(page.getByRole("heading", { name: `Pack #${order.number}` })).toBeVisible(
        slowRender,
      );
      await expect(page.getByTestId("pack-package")).toHaveCount(2);
      await expect(page.getByTestId("pack-placard")).toHaveCount(0);

      await page.getByRole("button", { name: "Done", exact: true }).click();
      await expect
        .poll(async () => (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status)
        .toBe("QA");
    } finally {
      await setRequirePlacards(before.freightRequirePlacards);
    }
  });
});
