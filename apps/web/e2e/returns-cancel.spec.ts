import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { ensureShipFrom } from "./support/rates";
import { withSettingsLock } from "./support/settings-lock";

// SPEC-returns #369: an admin voids an unused return label, and cancels a return whose parcel
// never came (its live label is voided first). Labels come from the fake ShipStation
// (SHIPPING_PROVIDERS=fake); provider accounts are global, so the test takes its turn through
// withSettingsLock and leaves ShipStation off and without credentials, as carriers.spec.ts expects.

const db = createDb();
const api = "/api/v1";
const returnIds: string[] = [];
const boxIds: string[] = [];

test.afterAll(async () => {
  // Return labels hold their return and quote; the order's cleanup takes the rest.
  await db.shippingLabel.deleteMany({ where: { returnId: { in: returnIds } } });
  await deleteCreatedOrders();
  await db.box.updateMany({ where: { id: { in: boxIds } }, data: { archivedAt: new Date() } });
});

async function ok<T>(response: Promise<{ ok(): boolean; status(): number; json(): Promise<T> }>) {
  const r = await response;
  expect(r.ok(), `${r.status()}`).toBe(true);
  return r.json();
}

/** ShipStation on, synced, with only Demo Ground's demo_ground service on. */
async function enableShipStation(admin: Page) {
  const shipping = `${api}/shipping`;
  await ok(
    admin.request.put(`${shipping}/providers/SHIPSTATION/credentials`, {
      data: { credentials: { apiKey: "e2e-returns-cancel" } },
    }),
  );
  await ok(
    admin.request.post(`${shipping}/providers/SHIPSTATION/enabled`, { data: { enabled: true } }),
  );
  await ok(admin.request.post(`${shipping}/providers/SHIPSTATION/sync`));
  type Config = {
    provider: string;
    carriers: { id: string; name: string; services: { id: string; code: string }[] }[];
  }[];
  const config = await ok<Config>(admin.request.get(`${shipping}/config`));
  for (const c of config.find((p) => p.provider === "SHIPSTATION")?.carriers ?? []) {
    const on = c.name === "Demo Ground";
    await ok(admin.request.post(`${shipping}/carriers/${c.id}/enabled`, { data: { enabled: on } }));
    for (const s of c.services) {
      await ok(
        admin.request.post(`${shipping}/services/${s.id}/enabled`, {
          data: { enabled: on && s.code === "demo_ground" },
        }),
      );
    }
  }
}

/** A prepaid return on a Completed order shipped in one 20 oz box, with a bought return label. */
async function returnWithLabel(admin: Page) {
  const order = await createOrder({ status: "COMPLETED", quantity: 1, lineName: "Candle" });
  const box = await db.box.create({
    data: { name: `E2E cancel box ${crypto.randomUUID()}`, lengthIn: 10, widthIn: 8, heightIn: 4 },
  });
  boxIds.push(box.id);
  await db.package.create({
    data: { orderId: order.id, number: 1, kind: "BOX", boxId: box.id, weightOz: 20 },
  });
  const { lines } = await ok<{ lines: { orderItemId: string }[] }>(
    admin.request.get(`${api}/orders/${order.id}/returns`),
  );
  const started = await ok<{ id: string; rmaNumber: string }>(
    admin.request.post(`${api}/returns`, {
      data: {
        orderId: order.id,
        lines: [{ orderItemId: lines[0]?.orderItemId, quantity: 1 }],
        reason: "Arrived broken",
        prepaidLabel: true,
        prepaidReason: "Our error",
        idempotencyKey: crypto.randomUUID(),
      },
    }),
  );
  returnIds.push(started.id);
  const { rates } = await ok<{ rates: { id: string }[] }>(
    admin.request.post(`${api}/returns/${started.id}/rates`, {
      data: { boxId: box.id, weightOz: 20 },
    }),
  );
  await ok(
    admin.request.post(`${api}/returns/${started.id}/label`, {
      data: { rateId: rates[0]?.id, idempotencyKey: crypto.randomUUID() },
    }),
  );
  return started;
}

test("an admin voids a return label, then cancels a return with a live label", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, ["ADMIN"]);

  await withSettingsLock(async () => {
    try {
      await ensureShipFrom();
      await enableShipStation(page);
      const voided = await returnWithLabel(page);
      const cancelled = await returnWithLabel(page);

      // Void: the label stays on the return as Voided, and a new one may be bought.
      await page.goto(`/returns/${voided.id}`);
      const section = page.getByTestId("return-label");
      const row = section.getByTestId("return-label-row");
      await expect(row).toContainText("Active");
      await row.getByRole("button", { name: "Void label" }).click();
      const voidDialog = page.getByRole("dialog", { name: "Void this return label?" });
      await voidDialog.getByRole("textbox", { name: "Reason" }).fill("Customer kept it");
      await voidDialog.getByRole("button", { name: "Void label" }).click();
      await expect(row).toContainText("Voided");
      await expect(row.getByRole("button", { name: "Void label" })).toHaveCount(0);
      await expect(section.getByRole("button", { name: "Get rates" })).toBeVisible();

      // A packer can't cancel.
      const packer = await (await browser.newContext()).newPage();
      try {
        await signInAs(packer, ["PACKER"]);
        const refused = await packer.request.post(`${api}/returns/${cancelled.id}/reject`, {
          data: { reason: "Not mine to cancel" },
        });
        expect(refused.status()).toBe(403);
      } finally {
        await packer.context().close();
      }

      // Cancel: the live label is voided first, then the return is Rejected with its reason.
      await page.goto(`/returns/${cancelled.id}`);
      await expect(page.getByText("Label sent")).toBeVisible();
      await page.getByRole("button", { name: "Cancel return" }).click();
      const cancelDialog = page.getByRole("dialog", { name: "Cancel this return?" });
      await cancelDialog.getByRole("textbox", { name: "Reason" }).fill("Parcel never came");
      await cancelDialog.getByRole("button", { name: "Cancel return" }).click();
      await expect(page.getByText("Rejected", { exact: true })).toBeVisible();
      await expect(page.getByTestId("return-closed-reason")).toHaveText("Parcel never came");
      await expect(page.getByTestId("return-label-row")).toContainText("Voided");
      await expect(page.getByRole("button", { name: "Cancel return" })).toHaveCount(0);
    } finally {
      await page.request.delete(`${api}/shipping/providers/SHIPSTATION/credentials`);
    }
  });
});
