import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { ensureShipFrom } from "./support/rates";
import { withSettingsLock } from "./support/settings-lock";

// SPEC-returns #367: when we pay return shipping, an admin buys a prepaid return label from the
// return page against the fake ShipStation (SHIPPING_PROVIDERS=fake) and downloads its PDF. Provider
// accounts are global, so the test takes its turn through withSettingsLock and leaves ShipStation
// off and without credentials, as carriers.spec.ts expects.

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
      data: { credentials: { apiKey: "e2e-returns" } },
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

test("an admin buys a prepaid return label and downloads it; a packer can't", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, ["ADMIN"]);
  const order = await createOrder({ status: "COMPLETED", quantity: 1, lineName: "Candle" });
  // The order shipped in one box of 20 oz: the label's parcel starts from it.
  const box = await db.box.create({
    data: { name: `E2E return box ${crypto.randomUUID()}`, lengthIn: 10, widthIn: 8, heightIn: 4 },
  });
  boxIds.push(box.id);
  await db.package.create({
    data: { orderId: order.id, number: 1, kind: "BOX", boxId: box.id, weightOz: 20 },
  });
  const { lines } = await ok<{ lines: { orderItemId: string }[] }>(
    page.request.get(`${api}/orders/${order.id}/returns`),
  );
  const started = await ok<{ id: string; rmaNumber: string }>(
    page.request.post(`${api}/returns`, {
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

  await withSettingsLock(async () => {
    try {
      await ensureShipFrom();
      await enableShipStation(page);

      await page.goto(`/returns/${started.id}`);
      const section = page.getByTestId("return-label");
      await expect(section.getByRole("heading", { name: "Return label" })).toBeVisible();
      await expect(section.getByRole("textbox", { name: "Weight (oz)" })).toHaveValue("20");
      await expect(section.getByRole("button", { name: /Box/ })).toContainText(box.name);

      await section.getByRole("button", { name: "Get rates" }).click();
      const rate = section.getByRole("radio", { name: /Demo Ground/ });
      await expect(rate).toBeChecked();
      await expect(section.getByText("Cheapest")).toBeVisible();
      await section.getByRole("button", { name: "Buy label" }).click();

      const row = section.getByTestId("return-label-row");
      await expect(row).toContainText("Active");
      await expect(row).toContainText(`label carries the RMA number ${started.rmaNumber}`);
      await expect(page.getByText("Label sent")).toBeVisible();
      await expect(section.getByRole("button", { name: "Get rates" })).toHaveCount(0);

      const href = await row.getByRole("link", { name: "Download PDF" }).getAttribute("href");
      const pdf = await page.request.get(href ?? "");
      expect(pdf.status()).toBe(200);
      expect(pdf.headers()["content-type"]).toBe("application/pdf");
      expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");

      const packer = await (await browser.newContext()).newPage();
      try {
        await signInAs(packer, ["PACKER"]);
        expect((await packer.request.get(href ?? "")).status()).toBe(403);
      } finally {
        await packer.context().close();
      }
    } finally {
      await page.request.delete(`${api}/shipping/providers/SHIPSTATION/credentials`);
    }
  });
});
