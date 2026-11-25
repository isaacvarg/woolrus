import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { withSettingsLock } from "./support/settings-lock";

// Pallet paperwork (SPEC-freight, #248): QA opens the freight zone's Pallet paperwork list, prints
// an order's placards and invoice, and the order moves to Printed. The print-together setting
// decides between one Print paperwork button and separate ones. Zones are archived after.

const db = createDb();
const zoneIds: string[] = [];

test.afterAll(async () => {
  await deleteCreatedOrders();
  await db.zone.updateMany({ where: { id: { in: zoneIds } }, data: { archivedAt: new Date() } });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

/** A freight-zone order in Packing with two saved pallets. */
async function orderWithPallets() {
  const zone = await db.zone.create({
    data: {
      name: `E2E Freight ${crypto.randomUUID().slice(0, 8)}`,
      position: 100,
      stageOrder: "PICK_PACK_QA",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(zone.id);
  const order = await createOrder({ zoneId: zone.id, status: "PACKING", quantity: 4 });
  for (const [number, heightIn] of [
    [1, 50],
    [2, 30],
  ] as const) {
    await db.package.create({
      data: {
        orderId: order.id,
        number,
        kind: "PALLET",
        lengthIn: 48,
        widthIn: 40,
        heightIn,
        weightOz: 12_800,
      },
    });
  }
  return { zone, order };
}

/** QA in the freight zone, with the print dialog stubbed out and counted on every page it opens. */
async function signInAsQa(page: Page, zoneId: string) {
  const qa = await signInAs(page, ["QA"]);
  await db.userZone.create({ data: { userId: qa.id, zoneId } });
  await page.context().addInitScript(() => {
    const counted = window as unknown as { printed: number };
    counted.printed = 0;
    window.print = () => {
      counted.printed += 1;
    };
  });
  return qa;
}

const printCount = (page: Page) =>
  page.evaluate(() => (window as unknown as { printed: number }).printed);

async function setPrintTogether(value: boolean) {
  await db.settings.update({ where: { id: 1 }, data: { freightPrintTogether: value } });
}

test("QA prints an order's placards and invoice together, and it moves to Printed", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withSettingsLock(async () => {
    const before = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    try {
      await setPrintTogether(true);
      const { zone, order } = await orderWithPallets();
      await signInAsQa(page, zone.id);

      await page.goto(`/z/${zone.id}/paperwork`, slowRender);
      await expect(page.getByRole("heading", { name: "Pallet paperwork", level: 1 })).toBeVisible(
        slowRender,
      );
      const row = page.getByTestId("paperwork-row").filter({ hasText: `Order ${order.number}` });
      await expect(row).toBeVisible(slowRender);
      await expect(row).toContainText("Pallet 2 of 2: 48 × 40 × 30 in, 800 lb");
      await expect(row.getByTestId("paperwork-status")).toContainText(
        "Placards printed: 0 of 2 · Invoice not printed",
      );
      await expect(row.getByRole("link", { name: "Print placards" })).toHaveCount(0);

      const popup = page.waitForEvent("popup");
      await row.getByRole("link", { name: "Print paperwork" }).click();
      const print = await popup;
      const placards = print.getByTestId("placard");
      await expect(placards).toHaveCount(2, slowRender);
      await expect(placards.nth(0)).toContainText("Pallet 1 of 2");
      await expect(placards.nth(1)).toContainText("Pallet 2 of 2");
      await expect(placards.nth(0).getByTestId("placard-number")).toHaveText(order.number);
      await expect(placards.nth(0)).toContainText("Austin, TX");
      await expect(placards.nth(0)).toContainText("48 × 40 × 50 in");
      await expect(placards.nth(0).getByTestId("placard-qr").locator("svg")).toBeVisible();
      await expect(print.getByTestId("invoice")).toBeVisible(slowRender);
      await expect.poll(() => printCount(print)).toBe(1);

      await expect
        .poll(async () =>
          (await db.package.findMany({ where: { orderId: order.id } })).map(
            (p) => p.placardPrintedAt !== null,
          ),
        )
        .toEqual([true, true]);
      await expect
        .poll(
          async () =>
            (await db.freightPaperwork.findUnique({ where: { orderId: order.id } }))
              ?.invoicePrintedAt,
        )
        .toBeInstanceOf(Date);

      // Off the waiting list, and on Printed for a reprint.
      await expect(row).toHaveCount(0, slowRender);
      await page.getByRole("tab", { name: "Printed" }).click();
      await expect(row.getByTestId("paperwork-status")).toContainText(
        "Placards printed: 2 of 2 · Invoice printed",
        slowRender,
      );
    } finally {
      await setPrintTogether(before.freightPrintTogether);
    }
  });
});

test("printed separately, the invoice alone leaves the placards waiting", async ({ page }) => {
  test.setTimeout(90_000);
  await withSettingsLock(async () => {
    const before = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    try {
      await setPrintTogether(false);
      const { zone, order } = await orderWithPallets();
      await signInAsQa(page, zone.id);

      await page.goto(`/z/${zone.id}/paperwork`, slowRender);
      const row = page.getByTestId("paperwork-row").filter({ hasText: `Order ${order.number}` });
      await expect(row.getByRole("link", { name: "Print placards" })).toBeVisible(slowRender);
      await expect(row.getByRole("link", { name: "Print paperwork" })).toHaveCount(0);

      const popup = page.waitForEvent("popup");
      await row.getByRole("link", { name: "Print invoice" }).click();
      const print = await popup;
      await expect(print.getByTestId("invoice")).toBeVisible(slowRender);
      await expect.poll(() => printCount(print)).toBe(1);
      await expect
        .poll(
          async () =>
            (await db.freightPaperwork.findUnique({ where: { orderId: order.id } }))
              ?.invoicePrintedAt,
        )
        .toBeInstanceOf(Date);

      await expect(row.getByTestId("paperwork-status")).toContainText(
        "Placards printed: 0 of 2 · Invoice printed",
        slowRender,
      );
    } finally {
      await setPrintTogether(before.freightPrintTogether);
    }
  });
});

test("a Scheduler can't open the list or the placards", async ({ page }) => {
  const { zone, order } = await orderWithPallets();
  const scheduler = await signInAs(page, ["SCHEDULER"]);
  await db.userZone.create({ data: { userId: scheduler.id, zoneId: zone.id } });

  const list = await page.goto(`/z/${zone.id}/paperwork`, slowRender);
  expect(list?.status()).toBe(404);
  await page.goto(`/print/orders/${order.id}/placards`, slowRender);
  await expect(page.getByText("You don't have permission", { exact: false })).toBeVisible(
    slowRender,
  );
  await expect(page.getByTestId("placard")).toHaveCount(0);
});
