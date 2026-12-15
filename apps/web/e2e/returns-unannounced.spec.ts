import { expect, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// SPEC-returns #371: a parcel arrives with no RMA number. On the tablet a packer finds the order by
// the customer's name, chooses what came back, records conditions, and creates an Unannounced
// return that waits for an admin.

const db = createDb();
test.afterAll(deleteCreatedOrders);

test("a packer receives a parcel without an RMA number", async ({ page }) => {
  const customerName = `Unannounced ${crypto.randomUUID().slice(0, 8)}`;
  const order = await createOrder({
    status: "COMPLETED",
    customerName,
    quantity: 3,
    lineName: "Candle",
  });
  await db.order.update({ where: { id: order.id }, data: { completedAt: new Date() } });
  await signInAs(page, ["PACKER"]);

  await page.goto("/returns");
  await page.getByRole("button", { name: "Receive" }).click();
  const dialog = page.getByRole("dialog", { name: "Receive a parcel" });
  await dialog.getByRole("textbox", { name: "RMA number" }).fill(customerName.toLowerCase());
  await dialog.getByRole("button", { name: "Find" }).click();
  const matches = dialog.getByRole("region", { name: "Completed orders" });
  await expect(matches.getByRole("link")).toHaveCount(1);
  await matches.getByRole("link", { name: new RegExp(`Order #${order.number}`) }).click();

  await expect(page).toHaveURL(new RegExp(`/returns/unannounced/${order.id}$`));
  await expect(
    page.getByRole("heading", { name: "Receive a parcel without an RMA" }),
  ).toBeVisible();
  await expect(page.getByText(customerName)).toBeVisible();

  // Two of the three candles came back: one sealed, one damaged.
  const line = page.getByTestId("unannounced-line");
  await expect(line).toContainText("Up to 3 can be returned");
  await line.getByRole("textbox", { name: "Candle" }).fill("2");
  await line.getByRole("textbox", { name: "Candle" }).blur();
  const rows = page.getByTestId("receive-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("2 × Candle");

  // Done needs every condition.
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("Choose a condition for every unit before finishing.")).toBeVisible();

  await rows.first().getByRole("button", { name: "Split off one unit" }).click();
  await expect(rows).toHaveCount(2);
  await rows.nth(0).getByRole("radio", { name: "Unopened" }).click();
  await expect(rows.nth(0).getByRole("switch", { name: "Back to stock" })).toBeChecked();
  await rows.nth(1).getByRole("radio", { name: "Damaged" }).click();
  await expect(rows.nth(1).getByRole("switch", { name: "Back to stock" })).not.toBeChecked();
  await page.getByRole("textbox", { name: "Note" }).fill("No paperwork in the box");

  await page.getByRole("button", { name: "Done" }).click();
  const rmaNumber = `R${order.number}-1`;
  await expect(page.getByText(`Received as ${rmaNumber}.`)).toBeVisible();
  const created = await db.returnRequest.findUniqueOrThrow({ where: { rmaNumber } });
  await expect(page).toHaveURL(new RegExp(`/returns/${created.id}$`));
  await expect(page.getByTestId("return-status")).toHaveText("Unannounced");
  expect(created).toMatchObject({ status: "UNANNOUNCED", reason: "Arrived without an RMA" });
  const lines = page.getByTestId("return-line");
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toContainText("Unopened");
  await expect(lines.nth(1)).toContainText("Damaged");
  await expect(page.getByText("No paperwork in the box")).toBeVisible();
});

test("a search that matches no return or completed order says so", async ({ page }) => {
  const customerName = `Pending ${crypto.randomUUID().slice(0, 8)}`;
  await createOrder({ status: "PACKING", customerName });
  await signInAs(page, ["PACKER"]);
  await page.goto("/returns");
  await page.getByRole("button", { name: "Receive" }).click();
  const dialog = page.getByRole("dialog", { name: "Receive a parcel" });
  await dialog.getByRole("textbox", { name: "RMA number" }).fill(customerName);
  await dialog.getByRole("button", { name: "Find" }).click();
  await expect(
    dialog.getByText(`No return or completed order matches ${customerName}.`),
  ).toBeVisible();
});

test("a picker can't receive an unannounced parcel", async ({ page }) => {
  const order = await createOrder({ status: "COMPLETED" });
  await signInAs(page, ["PICKER"]);
  await page.goto(`/returns/unannounced/${order.id}`);
  await expect(
    page.getByRole("alert").filter({ hasText: "You don't have permission" }),
  ).toBeVisible();
});
