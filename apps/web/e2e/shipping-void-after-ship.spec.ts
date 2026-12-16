import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { chooseOrderAction, deleteCreatedOrders } from "./support/orders";
import { type ShippingOrder, shippingOrder, withShipStation } from "./support/shipping";

// SPEC-shipping amendment 1: an admin works on a Completed order's labels, against the fake providers.

const db = createDb();
const made: ShippingOrder[] = [];
test.afterAll(deleteCreatedOrders);
test.afterEach(async () => {
  for (const o of made.splice(0)) {
    await o.cleanup();
    await db.order.deleteMany({ where: { id: o.order.id } });
  }
});

test("an admin voids one shipped label and writes off the other; the order reads Labels voided", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withShipStation(async () => {
    const o = await shippingOrder({ status: "COMPLETED", labels: ["ACTIVE", "ACTIVE"] });
    made.push(o);
    const [first, second] = o.labelIds as [string, string];
    const { carrierId } = await db.shippingLabel.findUniqueOrThrow({ where: { id: first } });
    const manifest = await db.manifest.create({
      data: {
        carrierId: carrierId as string,
        provider: "SHIPSTATION",
        providerManifestId: `e2e-${first}`,
        shipDate: new Date("2026-12-12"),
      },
    });
    try {
      await db.shippingLabel.update({ where: { id: first }, data: { manifestId: manifest.id } });
      await signInAs(page, ["ADMIN"]);
      await page.goto(`/orders/${o.order.id}?tab=shipping`);
      const labels = page.getByTestId("shipped-labels");
      await expect(labels.getByRole("listitem")).toHaveCount(2);
      await expect(page.getByTestId("labels-voided")).toHaveCount(0);

      await labels.getByRole("button", { name: "Void label" }).first().click();
      const voiding = page.getByRole("dialog", { name: "Void this shipped label?" });
      await expect(voiding).toContainText("manifest of Dec 12");
      await expect(voiding.getByRole("button", { name: "Void label" })).toBeDisabled();
      await voiding.getByLabel("Reason").fill("Customer wants it faster");
      await voiding.getByRole("button", { name: "Void label" }).click();
      await expect(labels.getByRole("listitem")).toHaveCount(1);

      await labels.getByRole("button", { name: "Write off" }).click();
      const writingOff = page.getByRole("dialog", { name: "Write off this label?" });
      await writingOff.getByLabel("Reason").fill("Voided with the carrier");
      await writingOff.getByRole("button", { name: "Write off label" }).click();
      await expect(labels).toHaveCount(0);
      await expect(page.getByTestId("labels-voided")).toHaveText("Labels voided");
      await expect(page.getByTestId("order-status")).toHaveText("Completed");
      const rows = await db.shippingLabel.findMany({ where: { orderId: o.order.id } });
      expect(rows.find((l) => l.id === first)?.status).toBe("VOIDED");
      expect(rows.find((l) => l.id === second)?.status).toBe("WRITTEN_OFF");

      await page.goto(`/orders?search=${o.order.number}`);
      await expect(page.getByRole("row", { name: new RegExp(`#${o.order.number}`) })).toContainText(
        "Labels voided",
      );
    } finally {
      await db.shippingLabel.updateMany({
        where: { manifestId: manifest.id },
        data: { manifestId: null },
      });
      await db.manifest.delete({ where: { id: manifest.id } });
    }
  });
});

test("an admin voids the labels and sends the order back to QA, writing off the one refused", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withShipStation(async () => {
    const o = await shippingOrder({ status: "COMPLETED", labels: ["ACTIVE", "ACTIVE"] });
    made.push(o);
    // A provider that can't void from here refuses its label.
    await db.shippingLabel.update({
      where: { id: o.labelIds[1] as string },
      data: { provider: "BRIDGE_SOURCE" },
    });
    await signInAs(page, ["ADMIN"]);
    await page.goto(`/orders/${o.order.id}`);
    await chooseOrderAction(page, "Void labels and send back");

    const dialog = page.getByRole("dialog", { name: "Void labels and send back" });
    await expect(dialog.getByTestId("send-back-labels").getByRole("listitem")).toHaveCount(2);
    await expect(dialog).toContainText("WooCommerce keeps the order Completed");
    await dialog.getByText("QA", { exact: true }).click();
    await dialog.getByLabel("Reason").fill("Customer wants it faster");
    await dialog.getByRole("button", { name: "Void and send back" }).click();

    await expect(dialog).toContainText("still live");
    await expect(page.getByTestId("order-status")).toHaveText("Completed");
    await expect(dialog).toContainText("This provider can't void labels from here");
    await dialog.getByRole("button", { name: "Write off" }).click();
    const writingOff = page.getByRole("dialog", { name: "Write off this label?" });
    await writingOff.getByLabel("Reason").fill("In transit");
    await writingOff.getByRole("button", { name: "Write off label" }).click();

    await expect(dialog).toContainText("No label is live");
    await dialog.getByRole("button", { name: "Void and send back" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("order-status")).toHaveText("QA");
    expect(
      await db.shippingRate.count({
        where: { rateSet: { packages: { some: { package: { orderId: o.order.id } } } } },
      }),
    ).toBe(0);
  });
});

test("an admin checks shipped labels at ShipStation: one is still active, one was voided there", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withShipStation(async () => {
    const o = await shippingOrder({ status: "COMPLETED", labels: ["ACTIVE", "ACTIVE"] });
    made.push(o);
    const voided = o.labelIds[1] as string;
    // The fake's trigger for a label voided in the provider's own screens.
    await db.shippingLabel.update({
      where: { id: voided },
      data: { providerLabelId: `se-voided-${voided}` },
    });
    await signInAs(page, ["ADMIN"]);
    await page.goto(`/orders/${o.order.id}?tab=shipping`);
    const rows = page.getByTestId("shipped-labels").getByRole("listitem");
    await expect(rows).toHaveCount(2);

    await rows.nth(0).getByRole("button", { name: "Check at ShipStation" }).click();
    await expect(rows.nth(0).getByRole("status")).toHaveText("Still active at ShipStation");
    await rows.nth(1).getByRole("button", { name: "Check at ShipStation" }).click();
    await expect(rows).toHaveCount(1);
    const row = await db.shippingLabel.findUniqueOrThrow({ where: { id: voided } });
    expect(row).toMatchObject({ status: "VOIDED", voidReason: "Voided at provider" });
  });
});

/** Forces the order to QA from its menu, leaving the dialog open when that is refused. */
async function forceToQa(page: Page) {
  await chooseOrderAction(page, "Force status");
  const dialog = page.getByRole("dialog", { name: "Force status" });
  await dialog.getByText("QA", { exact: true }).click();
  await dialog.getByLabel("Reason").fill("Label voided in ShipStation");
  await dialog.getByRole("button", { name: "Force status" }).click();
  return dialog;
}

test("force status refused for a live label leads to voiding it and back to the QA queue (A1-9)", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withShipStation(async () => {
    const o = await shippingOrder({ status: "COMPLETED" });
    made.push(o);
    await signInAs(page, ["ADMIN"]);
    await page.goto(`/orders/${o.order.id}`);

    const refused = await forceToQa(page);
    const live = refused.getByTestId("force-status-labels").getByRole("listitem");
    await expect(live).toHaveCount(1);
    await expect(live).toContainText("Box 1");
    await expect(live).toContainText("ShipStation");
    await refused.getByRole("button", { name: "Void labels and send back" }).click();

    const dialog = page.getByRole("dialog", { name: "Void labels and send back" });
    await dialog.getByText("QA", { exact: true }).click();
    await dialog.getByLabel("Reason").fill("Customer wants it faster");
    await dialog.getByRole("button", { name: "Void and send back" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("order-status")).toHaveText("QA");

    await page.goto("/queue/qa");
    await page.getByRole("searchbox", { name: "Search orders" }).fill(o.token);
    await expect(page.getByRole("row", { name: new RegExp(o.order.number) })).toBeVisible();
    const row = await db.shippingLabel.findUniqueOrThrow({ where: { id: o.labelIds[0] } });
    expect(row.status).toBe("VOIDED");
    expect(
      await db.shippingRate.count({
        where: { rateSet: { packages: { some: { package: { orderId: o.order.id } } } } },
      }),
    ).toBe(0);
  });
});

test("force status goes through once a label voided outside is checked at ShipStation (A1-9)", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withShipStation(async () => {
    const o = await shippingOrder({ status: "COMPLETED" });
    made.push(o);
    const id = o.labelIds[0] as string;
    await db.shippingLabel.update({
      where: { id },
      data: { providerLabelId: `se-voided-${id}` },
    });
    await signInAs(page, ["ADMIN"]);
    await page.goto(`/orders/${o.order.id}`);

    const dialog = await forceToQa(page);
    await dialog.getByRole("button", { name: "Check at ShipStation" }).click();
    await expect(dialog).toContainText("No label is live any more");
    // The status and reason are still filled in.
    await dialog.getByRole("button", { name: "Force status" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("order-status")).toHaveText("QA");
    const row = await db.shippingLabel.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "VOIDED", voidReason: "Voided at provider" });
  });
});

test("a label whose purchase was never confirmed is named as what holds the order", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await withShipStation(async () => {
    const o = await shippingOrder({ status: "COMPLETED", labels: ["PURCHASING"] });
    made.push(o);
    await signInAs(page, ["ADMIN"]);
    await page.goto(`/orders/${o.order.id}`);

    const refused = await forceToQa(page);
    await expect(refused.getByTestId("force-status-labels")).toContainText("never confirmed");
    await expect(refused).not.toContainText("No label is live");
    await refused.getByRole("button", { name: "Void labels and send back" }).click();

    const dialog = page.getByRole("dialog", { name: "Void labels and send back" });
    await expect(dialog).toContainText("never confirmed");
    await dialog.getByText("QA", { exact: true }).click();
    await dialog.getByLabel("Reason").fill("Customer wants it faster");
    await dialog.getByRole("button", { name: "Void and send back" }).click();
    await expect(dialog).toContainText("still live");
    await expect(dialog.getByTestId("shipped-labels")).toContainText("never confirmed");
    await expect(dialog.getByRole("button", { name: "Write off" })).toHaveCount(0);
    await expect(page.getByTestId("order-status")).toHaveText("Completed");
  });
});
