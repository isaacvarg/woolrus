import { expect, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteCreatedOrders } from "./support/orders";
import { demoService, qaJourneyOrder } from "./support/qa";
import { withSettingsLock } from "./support/settings-lock";

// SPEC-shipment-plans "UI": QA sees how the boxes are grouped into shipments and changes it. The
// three boxes are alike, so their groupings are "1+2 · 3", "1+2+3" and one per box.

const db = createDb();
test.afterAll(async () => {
  await db.shippingLabel.deleteMany({
    where: { package: { order: { customerName: { startsWith: "E2E " } } } },
  });
  await deleteCreatedOrders();
});

/** A grouping quoted at `amountCents` on Demo Ground, as `rates.groups` writes it. */
async function groupRate(orderId: string, packageIds: string[], key: string, amountCents: number) {
  const { carrier, service } = await demoService();
  const set = await db.rateSet.create({
    data: {
      orderId,
      generation: 0,
      key,
      ratesStatus: "READY",
      packages: { create: packageIds.map((packageId) => ({ packageId })) },
    },
  });
  await db.shippingRate.create({
    data: {
      // Old form until the contract migration: the set's first box.
      packageId: packageIds[0] as string,
      rateSetId: set.id,
      provider: "SHIPSTATION",
      carrierId: carrier.id,
      serviceId: service.id,
      carrierCode: "demo_ground",
      serviceCode: "demo_ground",
      serviceName: "Demo Ground",
      providerRateId: `se-rate:se-demo-ground:demo_ground:${key}`,
      amountCents,
      currency: "USD",
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
}

test("QA changes a 3-box order's grouping to a dearer one, with a reason", async ({ page }) => {
  test.setTimeout(90_000);
  const qa = await signInAs(page, ["QA"]);
  await withSettingsLock(async () => {
    // Each box alone is $4.50 (selected): one per box is $13.50.
    const o = await qaJourneyOrder({ qaUserId: qa.id, packages: 3 });
    try {
      const [p1, p2, p3] = o.packageIds as [string, string, string];
      await groupRate(o.order.id, [p1, p2], "1+2", 700);
      await groupRate(o.order.id, [p1, p2, p3], "1+2+3", 1300);
      await db.order.update({ where: { id: o.order.id }, data: { plansStatus: "FETCHING" } });

      await page.goto(`/qa/${o.order.id}`);
      const panel = page.getByTestId("qa-shipments");
      await expect(panel.getByTestId("qa-shipment")).toHaveCount(3);
      await expect(panel.getByTestId("qa-shipments-summary")).toHaveText("3 labels · $13.50");
      await expect(panel.getByTestId("qa-plans-fetching")).toHaveText(
        "Looking for cheaper groupings…",
      );

      await panel.getByTestId("qa-plan-change").click();
      const dialog = page.getByRole("dialog", { name: "Group the boxes into shipments" });
      const plans = dialog.getByTestId("qa-plan");
      await expect(plans).toHaveCount(3);
      await expect(plans.nth(0)).toContainText("Cheapest");
      await expect(plans.nth(0)).toContainText("$11.50");
      await expect(plans.nth(2)).toContainText("One label per box");
      await page.screenshot({ path: "test-results/qa-plans-dialog.png" });

      // All three boxes on one label: $1.50 more than the cheapest.
      await plans.filter({ hasText: "Boxes 1+2+3" }).click();
      await expect(
        dialog.getByText("This grouping costs $1.50 more than the cheapest."),
      ).toBeVisible();
      await dialog.getByLabel("Why this grouping? (optional)").click();
      await page.getByRole("option", { name: "Customer requested" }).click();
      await dialog.getByTestId("qa-plan-confirm").click();
      await expect(dialog).toHaveCount(0);

      await expect(panel.getByTestId("qa-shipment")).toHaveCount(1);
      await expect(panel.getByTestId("qa-shipment")).toContainText("Boxes 1+2+3");
      await expect(panel.getByTestId("qa-shipments-summary")).toContainText("1 label · $13.00");
      await expect(panel.getByTestId("qa-shipments-saving")).toHaveText(
        "saves $0.50 vs one label per box",
      );
      await expect(panel.getByTestId("qa-plan-reason")).toHaveText("Why: Customer requested");
      await expect(page.getByTestId("qa-ships-with")).toHaveText("Ships with Boxes 2+3");
      await page.screenshot({ path: "test-results/qa-shipments-panel.png", fullPage: true });

      const order = await db.order.findUniqueOrThrow({ where: { id: o.order.id } });
      expect(order).toMatchObject({
        planChosenById: qa.id,
        planSelectionReason: "CUSTOMER_REQUESTED",
      });
      const selected = await db.shippingRate.findMany({
        where: { selected: true, rateSet: { orderId: o.order.id } },
        include: { rateSet: true },
      });
      expect(selected.map((r) => r.rateSet?.key)).toEqual(["1+2+3"]);
    } finally {
      await db.shippingRate.deleteMany({ where: { rateSet: { orderId: o.order.id } } });
      await o.cleanup();
    }
  });
});
