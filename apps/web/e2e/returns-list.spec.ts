import { expect, test } from "@playwright/test";
import { signInAs } from "./support/auth";
import { openNav } from "./support/nav";
import { deleteCreatedOrders } from "./support/orders";
import { createReturn } from "./support/returns";

// SPEC-returns #366: the Returns page and its tabs.

test.afterAll(deleteCreatedOrders);

test("an admin works through every tab of the Returns page", async ({ page }) => {
  const expected = await createReturn({ status: "LABEL_SENT", prepaidLabel: true });
  const received = await createReturn({ status: "RECEIVED" });
  const inspected = await createReturn({ status: "INSPECTED" });
  const closed = await createReturn({ status: "CLOSED", closedAt: new Date() });
  await signInAs(page, ["ADMIN"]);
  await page.goto("/");
  await openNav(page);
  await page.getByRole("navigation").getByRole("link", { name: "Returns" }).click();
  await expect(page.getByRole("heading", { name: "Returns" })).toBeVisible();

  const tabs = page.getByRole("tablist", { name: "Returns" });
  await expect(tabs.getByRole("tab")).toHaveText([
    "Expected",
    "To inspect",
    "Ready to refund",
    "Closed",
  ]);

  const row = page.getByRole("row", { name: new RegExp(expected.rmaNumber) });
  await expect(row).toContainText(`#${expected.order.number}`);
  await expect(row).toContainText("2 × Candle");
  await expect(row).toContainText("We pay");
  await expect(row).toContainText("No label");
  await expect(row).toContainText("Label sent");
  await expect(page.getByRole("link", { name: received.rmaNumber })).toHaveCount(0);

  await tabs.getByRole("tab", { name: "To inspect" }).click();
  await expect(page.getByRole("link", { name: received.rmaNumber })).toBeVisible();
  await expect(page).toHaveURL(/\?tab=inspect$/);

  await tabs.getByRole("tab", { name: "Ready to refund" }).click();
  await expect(page.getByRole("link", { name: inspected.rmaNumber })).toBeVisible();

  await tabs.getByRole("tab", { name: "Closed" }).click();
  const search = page.getByRole("searchbox", { name: "Search by RMA number, order or customer" });
  await search.fill(closed.rmaNumber);
  await expect(page.getByTestId("return-row")).toHaveCount(1);
  await page.getByRole("link", { name: closed.rmaNumber }).click();
  await expect(page.getByRole("heading", { name: closed.rmaNumber })).toBeVisible();
});

test("a packer sees Expected and To inspect only", async ({ page }) => {
  await signInAs(page, ["PACKER"]);
  await page.goto("/returns?tab=closed");

  const tabs = page.getByRole("tablist", { name: "Returns" });
  await expect(tabs.getByRole("tab")).toHaveText(["Expected", "To inspect"]);
  await expect(tabs.getByRole("tab", { name: "Expected" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});
