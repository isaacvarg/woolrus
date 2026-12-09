import { expect, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { showPackage, singleRateSetId } from "./support/qa";
import { withSettingsLock } from "./support/settings-lock";
import { inZone } from "./support/zones";

const db = createDb();

// Labels are kept for history (Restrict), so a test that made some removes them first.
const labelled: string[] = [];
test.afterAll(async () => {
  await db.shippingLabel.deleteMany({ where: { orderId: { in: labelled } } });
  await deleteCreatedOrders();
});

/** A QA order with one package holding all of the line's units. */
async function qaOrder(customerName: string, quantity = 3) {
  const order = await createOrder({ customerName, status: "QA", quantity });
  const line = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  const pkg = await db.package.create({ data: { orderId: order.id, number: 1, weightOz: 16 } });
  await db.packageItem.create({
    data: { packageId: pkg.id, orderItemId: line.id, quantity },
  });
  return order;
}

test("Start QA claims the order; tapping a row verifies it in full and tapping again clears it", async ({
  page,
}) => {
  const customerName = `E2E ${crypto.randomUUID()}`;
  const order = await qaOrder(customerName);
  await signInAs(page, ["QA"]);
  await page.goto("/queue/qa");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  await page
    .getByRole("row", { name: new RegExp(order.number) })
    .getByRole("button", { name: "Start QA" })
    .click();
  await expect(page).toHaveURL(inZone(`/qa/${order.id}`), { timeout: 20_000 });
  await expect(page.getByRole("heading", { name: `QA #${order.number}` })).toBeVisible();

  const row = page.getByTestId("qa-row");
  await expect(page.getByTestId("qa-package-count")).toHaveText("0 of 1 verified");
  await expect(page.getByTestId("qa-complete")).toHaveCount(0);

  await row.click();
  await expect(row).toHaveAttribute("data-verified", "true");
  await expect(page.getByTestId("qa-row-progress")).toHaveText("3 of 3");
  await expect(page.getByTestId("qa-package-count")).toHaveText("1 of 1 verified");
  await expect
    .poll(() =>
      db.packageItem
        .findFirstOrThrow({ where: { package: { orderId: order.id } } })
        .then((r) => r.qaVerifiedQuantity),
    )
    .toBe(3);

  await row.click();
  await expect(row).toHaveAttribute("data-verified", "false");
  await expect(page.getByTestId("qa-package-count")).toHaveText("0 of 1 verified");
  await expect
    .poll(() =>
      db.packageItem
        .findFirstOrThrow({ where: { package: { orderId: order.id } } })
        .then((r) => r.qaVerifiedQuantity),
    )
    .toBe(0);
});

test("the package shows its box with inside or outside dimensions by setting, set like its weight", async ({
  page,
}) => {
  const order = await qaOrder(`E2E ${crypto.randomUUID()}`, 1);
  const box = await db.box.create({
    data: {
      name: `E2E box ${crypto.randomUUID().slice(0, 8)}`,
      lengthIn: 10,
      widthIn: 8,
      heightIn: 6,
      outerLengthIn: 11,
      outerWidthIn: 9,
      outerHeightIn: 7,
    },
  });
  await db.package.updateMany({ where: { orderId: order.id }, data: { boxId: box.id } });
  const qa = await signInAs(page, ["QA"]);
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: qa.id, claimedAt: new Date() },
  });
  try {
    await withSettingsLock(async () => {
      const { boxDimensionsShown } = await db.settings.findFirstOrThrow();
      try {
        await db.settings.updateMany({ data: { boxDimensionsShown: "INSIDE" } });
        await page.goto(`/qa/${order.id}`);
        await expect(page.getByTestId("package-box")).toHaveText(box.name);
        await expect(page.getByTestId("package-dimensions")).toContainText("10 × 8 × 6 in");
        // The box line is the weight's size, not a smaller caption.
        const size = (testId: string) =>
          page.getByTestId(testId).evaluate((el) => getComputedStyle(el).fontSize);
        expect(await size("package-box")).toBe(await size("package-weight"));
        await page.screenshot({ path: "test-results/qa-package-card.png" });

        await db.settings.updateMany({ data: { boxDimensionsShown: "OUTSIDE" } });
        await page.reload();
        await expect(page.getByTestId("package-dimensions")).toContainText("11 × 9 × 7 in");
      } finally {
        await db.settings.updateMany({ data: { boxDimensionsShown } });
      }
    });
  } finally {
    await db.package.updateMany({ where: { orderId: order.id }, data: { boxId: null } });
    await db.box.delete({ where: { id: box.id } });
  }
});

test("the order drawer shows picker, packer, rate and notes", async ({ page }) => {
  const order = await qaOrder(`E2E ${crypto.randomUUID()}`, 2);
  const qa = await signInAs(page, ["QA"]);
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: qa.id, claimedAt: new Date() },
  });
  await page.goto(`/qa/${order.id}`);
  await page.getByRole("button", { name: "Quick view" }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByTestId("qa-drawer-rate")).toHaveText("No rate selected");
  await expect(drawer.getByTestId("qa-drawer-row")).toContainText("Picked by Nobody recorded");
  await expect(drawer.getByTestId("qa-drawer-row")).toContainText("QA: 0 of 2 verified");
});

test("a quote-only rate shows a Quote only badge and can't be selected", async ({ page }) => {
  const order = await qaOrder(`E2E ${crypto.randomUUID()}`, 1);
  const qa = await signInAs(page, ["QA"]);
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: qa.id, claimedAt: new Date() },
  });
  const pkg = await db.package.findFirstOrThrow({ where: { orderId: order.id } });
  const externalId = `e2e-quote-${crypto.randomUUID()}`;
  const carrier = await db.shippingCarrier.create({
    data: {
      provider: "BRIDGE_SOURCE",
      externalId,
      code: externalId,
      name: "Quote Co",
      enabled: true,
    },
  });
  const service = await db.carrierService.create({
    data: {
      carrierId: carrier.id,
      code: "Q",
      name: "Quote Ground",
      domestic: true,
      international: false,
    },
  });
  const rate = {
    rateSetId: await singleRateSetId(pkg.id),
    carrierId: carrier.id,
    serviceId: service.id,
    carrierCode: "q",
    serviceCode: "Q",
    currency: "USD",
    expiresAt: new Date(Date.now() + 3_600_000),
  };
  try {
    await db.shippingRate.create({
      data: { ...rate, provider: "BRIDGE_SOURCE", serviceName: "Quote Ground", amountCents: 300 },
    });
    await db.shippingRate.create({
      data: {
        ...rate,
        provider: "SHIPSTATION",
        serviceName: "Buyable Ground",
        amountCents: 500,
        selected: true,
      },
    });
    await page.goto(`/qa/${order.id}`);
    await expect(page.getByTestId("qa-rate-chosen")).toContainText("Buyable Ground");
    await page.getByTestId("qa-rate-chosen").click();
    const rows = page.getByTestId("qa-rate");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Quote Ground");
    await expect(rows.nth(0)).toContainText("Quote only");
    await expect(rows.nth(0)).toBeDisabled();
    await expect(rows.nth(1)).toBeEnabled();
    await expect(rows.nth(1)).toHaveAttribute("data-selected", "true");
  } finally {
    await db.shippingRate.deleteMany({
      where: { rateSet: { packages: { some: { packageId: pkg.id } } } },
    });
    await db.carrierService.deleteMany({ where: { carrierId: carrier.id } });
    await db.shippingCarrier.delete({ where: { id: carrier.id } });
  }
});

test("a Packer can read the screen but not tap", async ({ page }) => {
  const order = await qaOrder(`E2E ${crypto.randomUUID()}`, 1);
  await signInAs(page, ["PACKER"]);
  await page.goto(`/qa/${order.id}`);
  await expect(page.getByTestId("qa-row")).toBeDisabled();
  await expect(page.getByTestId("qa-banner")).toContainText("not claimed by you");
});

test("Complete QA records the intent and shows the labels being bought, with Next order", async ({
  page,
}) => {
  const order = await qaOrder(`E2E ${crypto.randomUUID()}`, 2);
  const qa = await signInAs(page, ["QA"]);
  const pkg = await db.package.findFirstOrThrow({ where: { orderId: order.id } });
  await db.packageItem.updateMany({
    where: { packageId: pkg.id },
    data: { qaVerifiedQuantity: 2, qaVerifiedAt: new Date(), qaVerifiedById: qa.id },
  });
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: qa.id, claimedAt: new Date() },
  });

  await withSettingsLock(async () => {
    const before = await db.shippingProviderAccount.findUnique({
      where: { provider: "SHIPSTATION" },
    });
    await db.shippingProviderAccount.upsert({
      where: { provider: "SHIPSTATION" },
      create: { provider: "SHIPSTATION", enabled: true },
      update: { enabled: true },
    });
    const carrier = await db.shippingCarrier.create({
      data: {
        provider: "SHIPSTATION",
        externalId: `e2e-${crypto.randomUUID()}`,
        code: "usps",
        name: "E2E carrier",
        enabled: true,
      },
    });
    const service = await db.carrierService.create({
      data: {
        carrierId: carrier.id,
        code: "e2e_ground",
        name: "E2E Ground",
        domestic: true,
        international: false,
        enabled: true,
      },
    });
    await db.shippingRate.create({
      data: {
        rateSetId: await singleRateSetId(pkg.id),
        provider: "SHIPSTATION",
        carrierId: carrier.id,
        serviceId: service.id,
        carrierCode: "usps",
        serviceCode: "e2e_ground",
        serviceName: "E2E Ground",
        amountCents: 650,
        currency: "USD",
        selected: true,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    try {
      await page.goto(`/qa/${order.id}`);
      await page.getByTestId("qa-complete").click();
      await expect(page.getByTestId("qa-buying")).toHaveText("Buying labels… 0 of 1");
      await expect(page.getByTestId("qa-next-order")).toBeVisible();
      await expect(page.getByTestId("qa-complete")).toHaveCount(0);
      await expect
        .poll(() =>
          db.shippingLabel.count({
            where: { packages: { some: { packageId: pkg.id } }, status: "PURCHASING" },
          }),
        )
        .toBe(1);
    } finally {
      await db.shippingLabel.deleteMany({ where: { packages: { some: { packageId: pkg.id } } } });
      await db.shippingRate.deleteMany({
        where: { rateSet: { packages: { some: { packageId: pkg.id } } } },
      });
      await db.carrierService.deleteMany({ where: { carrierId: carrier.id } });
      await db.shippingCarrier.delete({ where: { id: carrier.id } });
      await db.shippingProviderAccount.update({
        where: { provider: "SHIPSTATION" },
        data: { enabled: before?.enabled ?? false },
      });
    }
  });
});

test("a Shipper doesn't get a Complete QA button", async ({ page }) => {
  const order = await qaOrder(`E2E ${crypto.randomUUID()}`, 1);
  await signInAs(page, ["SHIPPER"]);
  await page.goto(`/qa/${order.id}`);
  await expect(page.getByTestId("qa-complete")).toHaveCount(0);
});

/** A QA order with two packages, each with a label in the given state. */
async function labelledOrder(
  customerName: string,
  labels: [
    { status: "ACTIVE" | "PURCHASING" | "PURCHASE_FAILED"; error?: string; errorReason?: string },
    { status: "ACTIVE" | "PURCHASING" | "PURCHASE_FAILED"; error?: string; errorReason?: string },
  ],
) {
  const order = await createOrder({ customerName, status: "QA", quantity: 2 });
  labelled.push(order.id);
  const line = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  for (const [index, label] of labels.entries()) {
    const pkg = await db.package.create({
      data: { orderId: order.id, number: index + 1, weightOz: 16 },
    });
    await db.packageItem.create({
      data: {
        packageId: pkg.id,
        orderItemId: line.id,
        quantity: 1,
        qaVerifiedQuantity: 1,
        qaVerifiedAt: new Date(),
      },
    });
    await db.shippingLabel.create({
      data: {
        orderId: pkg.orderId,
        packages: {
          create: {
            packageId: pkg.id,
            position: 1,
            ...(label.status === "ACTIVE" ? { trackingNumber: "E2E123" } : {}),
          },
        },
        status: label.status,
        provider: "SHIPSTATION",
        idempotencyKey: crypto.randomUUID(),
        carrierCode: "usps",
        serviceCode: "e2e_ground",
        currency: "USD",
        error: label.error ?? null,
        errorReason: label.errorReason ?? null,
        ...(label.status === "ACTIVE" ? { trackingNumber: "E2E123", costCents: 450 } : {}),
      },
    });
  }
  return order;
}

test("a refused label shows a banner per failed package and the queue badge says Label failed", async ({
  page,
}) => {
  const customerName = `E2E ${crypto.randomUUID()}`;
  const order = await labelledOrder(customerName, [
    { status: "ACTIVE" },
    {
      status: "PURCHASE_FAILED",
      error: "errors.shipping.notOffered",
      errorReason: "Ship To phone number is invalid.",
    },
  ]);
  await signInAs(page, ["QA"]);

  await page.goto("/queue/qa");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  await expect(
    page.getByRole("row", { name: new RegExp(order.number) }).getByTestId("queue-label-badge"),
  ).toHaveText("Label failed");

  await page.goto(`/qa/${order.id}`);
  const banner = page.getByTestId("qa-failed");
  await expect(banner).toContainText("1 of 2 labels bought.");
  await expect(page.getByTestId("qa-failed-package")).toContainText("Package 2:");
  await expect(page.getByTestId("qa-failed-reason")).toHaveText(
    "Reason given: Ship To phone number is invalid.",
  );
});

test("an unconfirmed purchase can be marked not bought, with a reason", async ({ page }) => {
  const order = await labelledOrder(`E2E ${crypto.randomUUID()}`, [
    { status: "ACTIVE" },
    { status: "PURCHASING", error: "errors.qa.purchaseUnknown" },
  ]);
  await signInAs(page, ["QA"]);
  await page.goto(`/qa/${order.id}`);

  await showPackage(page, 2);
  await page.getByTestId("qa-mark-not-bought").click();
  await page.getByRole("dialog").getByLabel("What did you check?").fill("Not in ShipStation");
  await page.getByRole("dialog").getByRole("button", { name: "Mark not bought" }).click();

  await expect(page.getByTestId("qa-failed")).toContainText("Package 2:");
  const failed = await db.shippingLabel.findFirstOrThrow({
    where: { orderId: order.id, status: "PURCHASE_FAILED" },
  });
  expect(failed.error).toBe("errors.qa.settledManually");
});

test("a Shipper doesn't get Mark not bought", async ({ page }) => {
  const order = await labelledOrder(`E2E ${crypto.randomUUID()}`, [
    { status: "ACTIVE" },
    { status: "PURCHASING", error: "errors.qa.purchaseUnknown" },
  ]);
  await signInAs(page, ["SHIPPER"]);
  await page.goto(`/qa/${order.id}`);
  await showPackage(page, 2);
  await expect(page.getByTestId("qa-label")).toBeVisible();
  await expect(page.getByTestId("qa-mark-not-bought")).toHaveCount(0);
});

test("the cost guard asks before buying, and Buy anyway resends with the confirmation", async ({
  page,
}) => {
  const order = await qaOrder(`E2E ${crypto.randomUUID()}`, 2);
  const qa = await signInAs(page, ["QA"]);
  const pkg = await db.package.findFirstOrThrow({ where: { orderId: order.id } });
  await db.packageItem.updateMany({
    where: { packageId: pkg.id },
    data: { qaVerifiedQuantity: 2, qaVerifiedAt: new Date(), qaVerifiedById: qa.id },
  });
  // The customer paid $1.00 for shipping and the label is $6.50: over the default 2×.
  await db.order.update({
    where: { id: order.id },
    data: { claimedById: qa.id, claimedAt: new Date(), shippingChargedCents: 100 },
  });

  await withSettingsLock(async () => {
    const before = await db.shippingProviderAccount.findUnique({
      where: { provider: "SHIPSTATION" },
    });
    await db.settings.updateMany({
      data: { labelCostConfirmRatio: 2, labelCostConfirmFreeCents: 1500 },
    });
    await db.shippingProviderAccount.upsert({
      where: { provider: "SHIPSTATION" },
      create: { provider: "SHIPSTATION", enabled: true },
      update: { enabled: true },
    });
    const carrier = await db.shippingCarrier.create({
      data: {
        provider: "SHIPSTATION",
        externalId: `e2e-${crypto.randomUUID()}`,
        code: "usps",
        name: "E2E carrier",
        enabled: true,
      },
    });
    const service = await db.carrierService.create({
      data: {
        carrierId: carrier.id,
        code: "e2e_ground",
        name: "E2E Ground",
        domestic: true,
        international: false,
        enabled: true,
      },
    });
    await db.shippingRate.create({
      data: {
        rateSetId: await singleRateSetId(pkg.id),
        provider: "SHIPSTATION",
        carrierId: carrier.id,
        serviceId: service.id,
        carrierCode: "usps",
        serviceCode: "e2e_ground",
        serviceName: "E2E Ground",
        amountCents: 650,
        currency: "USD",
        selected: true,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    try {
      await page.goto(`/qa/${order.id}`);
      await page.getByTestId("qa-complete").click();
      await expect(page.getByTestId("qa-cost-confirm-body")).toHaveText(
        "Labels cost $6.50, the customer paid $1.00 for shipping. Buy anyway?",
      );
      await page.getByRole("button", { name: "Not yet" }).click();
      await expect(page.getByTestId("qa-cost-confirm-body")).toHaveCount(0);
      expect(
        await db.shippingLabel.count({ where: { packages: { some: { packageId: pkg.id } } } }),
      ).toBe(0);

      await page.getByTestId("qa-complete").click();
      await page.getByTestId("qa-cost-confirm").click();
      await expect(page.getByTestId("qa-buying")).toHaveText("Buying labels… 0 of 1");
      await expect
        .poll(() =>
          db.shippingLabel.count({
            where: { packages: { some: { packageId: pkg.id } }, status: "PURCHASING" },
          }),
        )
        .toBe(1);
    } finally {
      await db.shippingLabel.deleteMany({ where: { packages: { some: { packageId: pkg.id } } } });
      await db.shippingRate.deleteMany({
        where: { rateSet: { packages: { some: { packageId: pkg.id } } } },
      });
      await db.carrierService.deleteMany({ where: { carrierId: carrier.id } });
      await db.shippingCarrier.delete({ where: { id: carrier.id } });
      await db.shippingProviderAccount.update({
        where: { provider: "SHIPSTATION" },
        data: { enabled: before?.enabled ?? false },
      });
    }
  });
});

test("an Admin sets the label cost check on Settings → Shipping; empty turns a check off", async ({
  page,
}) => {
  await withSettingsLock(async () => {
    await db.settings.updateMany({
      data: { labelCostConfirmRatio: 2, labelCostConfirmFreeCents: 1500 },
    });
    try {
      await signInAs(page, ["ADMIN"]);
      await page.goto("/settings/shipping");
      const card = page.getByRole("region", { name: "Label cost check" });
      await card.getByLabel("Ask when labels cost more than (×)").fill("3");
      await card.getByLabel(/Ask when shipping was free/).fill("");
      await card.getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("Label cost check saved.")).toBeVisible();
      await expect
        .poll(() => db.settings.findFirstOrThrow())
        .toMatchObject({ labelCostConfirmFreeCents: null });
      expect(Number((await db.settings.findFirstOrThrow()).labelCostConfirmRatio)).toBe(3);
    } finally {
      await db.settings.updateMany({
        data: { labelCostConfirmRatio: 2, labelCostConfirmFreeCents: 1500 },
      });
    }
  });
});
