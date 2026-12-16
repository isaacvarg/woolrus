import { expect, test } from "@playwright/test";
import { createS3Storage, ensureBucketOnFirstUse, pushToWoo, s3ConfigFromEnv } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteCreatedOrders } from "./support/orders";
import { demoService, qaJourneyOrder } from "./support/qa";
import { withSettingsLock } from "./support/settings-lock";
import { fakeStoreFor } from "./support/shipping";

// SPEC-shipment-plans "UI": QA sees how the boxes are grouped into shipments and changes it. The
// three boxes are alike, so their groupings are "1+2 · 3", "1+2+3" and one per box.

const db = createDb();
test.afterAll(deleteCreatedOrders);

/** A grouping quoted at `amountCents` on Demo Ground, as `rates.groups` writes it. */
async function groupRate(
  orderId: string,
  packageIds: string[],
  key: string,
  amountCents: number,
  selected = false,
) {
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
      rateSetId: set.id,
      provider: "SHIPSTATION",
      carrierId: carrier.id,
      serviceId: service.id,
      carrierCode: "demo_ground",
      serviceCode: "demo_ground",
      serviceName: "Demo Ground",
      // The fake ShipStation charges what the rate id's last part says.
      providerRateId: `se-rate:se-demo-ground:demo_ground:${amountCents}`,
      amountCents,
      currency: "USD",
      selected,
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });
}

test("a partly bought order regroups the boxes still without a label", async ({ page }) => {
  test.setTimeout(90_000);
  const qa = await signInAs(page, ["QA"]);
  await withSettingsLock(async () => {
    const o = await qaJourneyOrder({ qaUserId: qa.id, packages: 3 });
    try {
      const [p1, p2, p3] = o.packageIds as [string, string, string];
      // Box 3's label is bought; boxes 1+2 ship together (their label was refused).
      await db.shippingRate.updateMany({
        where: { rateSet: { packages: { some: { packageId: { in: [p1, p2] } } } } },
        data: { selected: false },
      });
      await groupRate(o.order.id, [p1, p2], "1+2", 700, true);
      await db.shippingLabel.create({
        data: {
          orderId: o.order.id,
          status: "ACTIVE",
          provider: "SHIPSTATION",
          idempotencyKey: crypto.randomUUID(),
          carrierCode: "demo_ground",
          serviceCode: "demo_ground",
          currency: "USD",
          trackingNumber: "9400100000000000000003",
          packages: { create: { packageId: p3, position: 1 } },
        },
      });

      await page.goto(`/qa/${o.order.id}`);
      const panel = page.getByTestId("qa-shipments");
      await expect(panel.getByTestId("qa-shipment")).toHaveCount(2);
      await expect(panel.getByTestId("qa-plan-change")).toBeEnabled();

      await panel.getByTestId("qa-plan-change").click();
      const dialog = page.getByRole("dialog", { name: "Group the boxes into shipments" });
      const plans = dialog.getByTestId("qa-plan");
      // Only boxes 1 and 2 are planned: together, or one label each.
      await expect(plans).toHaveCount(2);
      await plans.filter({ hasText: "One label per box" }).click();
      const confirm = dialog.getByTestId("qa-plan-confirm");
      if (await confirm.isVisible()) await confirm.click();
      await expect(dialog).toHaveCount(0);

      await expect(panel.getByTestId("qa-shipment")).toHaveCount(3);
      const selected = await db.shippingRate.findMany({
        where: { selected: true, rateSet: { orderId: o.order.id } },
        include: { rateSet: true },
      });
      expect(selected.map((r) => r.rateSet?.key).sort()).toEqual(["1", "2", "3"]);
    } finally {
      await db.shippingLabel.deleteMany({ where: { orderId: o.order.id } });
      await db.shippingRate.deleteMany({ where: { rateSet: { orderId: o.order.id } } });
      await o.cleanup();
    }
  });
});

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

test("a 3-box order ships boxes 1+2 on one label: QA changes the plan and back, completes, and it is printed, shipped and tracked per box", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const user = await signInAs(page, ["QA", "SHIPPER"]);
  const storage = ensureBucketOnFirstUse(createS3Storage(s3ConfigFromEnv()));
  await withSettingsLock(async () => {
    const settings = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    await db.settings.update({
      where: { id: 1 },
      data: {
        labelCostConfirmRatio: null,
        labelCostConfirmFreeCents: null,
        wooTrackingEnabled: true,
      },
    });
    // Each box alone is $4.50; 1+2 is $7.00 and all three $13.00, so "1+2 · 3" ($11.50) is cheapest
    // and `rates.groups` has selected it.
    const o = await qaJourneyOrder({ qaUserId: user.id, packages: 3 });
    const [p1, p2, p3] = o.packageIds as [string, string, string];
    try {
      await db.shippingRate.updateMany({
        where: { rateSet: { packages: { some: { packageId: { in: [p1, p2] } } } }, selected: true },
        data: { selected: false },
      });
      await groupRate(o.order.id, [p1, p2], "1+2", 700, true);
      await groupRate(o.order.id, [p1, p2, p3], "1+2+3", 1300);
      await db.order.update({ where: { id: o.order.id }, data: { plansStatus: "READY" } });

      await page.goto(`/qa/${o.order.id}`);
      const panel = page.getByTestId("qa-shipments");
      const summary = panel.getByTestId("qa-shipments-summary");
      await expect(panel.getByTestId("qa-shipment")).toHaveCount(2);
      await expect(summary).toContainText("2 labels · $11.50");
      await expect(panel.getByTestId("qa-shipments-saving")).toHaveText(
        "saves $2.00 vs one label per box",
      );

      // One label per box, with a reason: $2.00 more.
      await panel.getByTestId("qa-plan-change").click();
      const dialog = page.getByRole("dialog", { name: "Group the boxes into shipments" });
      await dialog.getByTestId("qa-plan").filter({ hasText: "One label per box" }).click();
      await expect(
        dialog.getByText("This grouping costs $2.00 more than the cheapest."),
      ).toBeVisible();
      await dialog.getByLabel("Why this grouping? (optional)").click();
      await page.getByRole("option", { name: "Customer requested" }).click();
      await dialog.getByTestId("qa-plan-confirm").click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.getByTestId("qa-shipment")).toHaveCount(3);
      await expect(summary).toContainText("3 labels · $13.50");
      await expect(panel.getByTestId("qa-plan-reason")).toHaveText("Why: Customer requested");

      // And back to the cheapest, which needs no reason.
      await panel.getByTestId("qa-plan-change").click();
      await dialog.getByTestId("qa-plan").filter({ hasText: "Cheapest" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(panel.getByTestId("qa-shipment")).toHaveCount(2);
      await expect(summary).toContainText("2 labels · $11.50");
      await expect(panel.getByTestId("qa-plan-reason")).toHaveCount(0);
      await expect(page.getByTestId("qa-ships-with")).toHaveText("Ships with Box 2");

      // Every item checked (QA's scanning is qa-journey's), then Complete QA buys one label per shipment.
      await db.packageItem.updateMany({
        where: { package: { orderId: o.order.id } },
        data: { qaVerifiedQuantity: 1, qaVerifiedAt: new Date(), qaVerifiedById: user.id },
      });
      await page.reload();
      await page.getByTestId("qa-complete").click();
      await expect(page.getByTestId("qa-next-order")).toBeVisible();
      await o.runPurchase(user.id, new Map(), storage);

      const order = await db.order.findUniqueOrThrow({ where: { id: o.order.id } });
      expect(order).toMatchObject({
        status: "READY",
        chosenPlanCents: 1150,
        cheapestPlanCents: 1150,
      });
      const labels = await db.shippingLabel.findMany({
        where: { orderId: o.order.id, status: "ACTIVE" },
        include: { packages: { orderBy: { position: "asc" }, include: { package: true } } },
        orderBy: { costCents: "desc" },
      });
      expect(labels.map((l) => [l.costCents, l.packages.map((p) => p.package.number)])).toEqual([
        [700, [1, 2]],
        [450, [3]],
      ]);
      const tracking = labels.flatMap((l) => l.packages.map((p) => p.trackingNumber as string));
      expect(new Set(tracking).size).toBe(3);

      // Shipping: the order's two labels print as one PDF, then it ships.
      await page.goto("/queue/ready");
      await page
        .getByRole("searchbox", { name: "Search orders" })
        .fill(o.customerName.split(" ")[1] as string);
      const box = page.getByRole("checkbox", { name: `Select #${o.order.number}` });
      await page.locator("label", { has: box }).click();
      await expect(box).toBeChecked();
      const [popup] = await Promise.all([
        page.waitForEvent("popup"),
        page.getByRole("button", { name: "Print labels (1)" }).click(),
      ]);
      await popup.close();
      const labelIds = labels.map((l) => l.id);
      await expect
        .poll(() => db.labelPrint.findFirst({ where: { labelIds: { hasSome: labelIds } } }))
        .not.toBeNull();
      const print = await db.labelPrint.findFirstOrThrow({
        where: { labelIds: { hasSome: labelIds } },
      });
      expect([...print.labelIds].sort()).toEqual([...labelIds].sort());
      const pdf = await page.request.get(`/api/label-prints/${print.id}.pdf`);
      expect(pdf.status()).toBe(200);
      expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");

      // A print clears the selection: tick it again to ship.
      await page.locator("label", { has: box }).click();
      await expect(box).toBeChecked();
      await page.getByRole("button", { name: "Ship (1)" }).click();
      await expect(page.getByText("1 order shipped.")).toBeVisible();
      expect((await db.order.findUniqueOrThrow({ where: { id: o.order.id } })).status).toBe(
        "COMPLETED",
      );

      // The order page lists the 1+2 label with each box's tracking.
      await page.goto(`/orders/${o.order.id}?tab=shipping`);
      const grouped = page.getByTestId("order-label").filter({ hasText: "Packages 1 + 2" });
      await expect(grouped.getByTestId("order-label-boxes")).toContainText(tracking[0] as string);
      await expect(grouped.getByTestId("order-label-boxes")).toContainText(tracking[1] as string);

      // Issue #357: both tabs show 1+2 as one shipment, its price once.
      const shipments = page.getByTestId("shipment");
      await expect(shipments).toHaveCount(2);
      await expect(page.getByTestId("shipments-summary")).toHaveText("2 labels · $11.50 total");
      const pair = shipments.filter({ hasText: "Packages 1 + 2" });
      await expect(pair.getByTestId("shipment-price")).toHaveText("$7.00");
      await expect(pair).toContainText("Label bought");
      await expect(pair.getByTestId("shipment-package").nth(1)).toContainText(
        tracking[1] as string,
      );
      await pair.getByRole("button", { name: "Show the 1 quote" }).click();
      await expect(pair.getByTestId("separately")).toContainText("$9.00");
      await page.screenshot({ path: "test-results/order-shipping-tab.png", fullPage: true });
      // The tab counts labels, not the packages they cover.
      await expect(page.getByRole("tab", { name: "Shipping" })).toContainText("2 labels");
      await page.getByRole("tab", { name: "Overview" }).click();
      const together = page.getByTestId("order-shipment");
      await expect(together).toHaveCount(1);
      await expect(together.getByTestId("order-package")).toHaveCount(2);
      await expect(together.getByTestId("order-package-label-cost")).toContainText("$7.00");
      await expect(page.getByTestId("packages-summary")).toHaveText(
        "3 packages · 2 labels · $11.50 total",
      );
      await page.screenshot({ path: "test-results/order-overview-tab.png", fullPage: true });

      // The worker's woo.push (fake store): one tracking item per box, three in all.
      const { store, wooId } = await fakeStoreFor(o.order.id);
      expect(await pushToWoo(db, store, { orderId: o.order.id })).toEqual({ outcome: "succeeded" });
      expect(
        store
          .trackingsOf(wooId)
          .map((t) => t.tracking_number)
          .sort(),
      ).toEqual([...tracking].sort());
    } finally {
      const bought = await db.shippingLabel.findMany({ where: { orderId: o.order.id } });
      const keys = bought.flatMap((l) => (l.storageKey ? [l.storageKey] : []));
      await storage.delete(keys).catch(() => {});
      await db.labelPrint.deleteMany({ where: { labelIds: { hasSome: bought.map((l) => l.id) } } });
      await db.$executeRaw`DELETE FROM pgboss.job WHERE data->>'orderId' = ${o.order.id}`;
      await db.shippingRate.deleteMany({ where: { rateSet: { orderId: o.order.id } } });
      await o.cleanup();
      await db.settings.update({
        where: { id: 1 },
        data: {
          labelCostConfirmRatio: settings.labelCostConfirmRatio,
          labelCostConfirmFreeCents: settings.labelCostConfirmFreeCents,
          wooTrackingEnabled: settings.wooTrackingEnabled,
        },
      });
    }
  });
});
