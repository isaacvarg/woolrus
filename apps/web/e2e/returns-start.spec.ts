import { expect, test } from "@playwright/test";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// SPEC-returns #364: an admin starts a return on a Completed order and gets its RMA number. The
// whole returns journey (labels, receiving, refunds) is returns.spec.ts.

test.afterAll(deleteCreatedOrders);

test("an admin starts a return on a Completed order and gets its RMA number", async ({ page }) => {
  const order = await createOrder({ status: "COMPLETED", quantity: 3, lineName: "Candle" });
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);

  const panel = page.getByTestId("returns-panel");
  await expect(panel.getByText("No returns on this order.")).toBeVisible();
  await panel.getByRole("button", { name: "Start return" }).click();

  const dialog = page.getByRole("dialog", { name: "Start a return" });
  await expect(dialog.getByText("Up to 3 can be returned")).toBeVisible();
  await dialog.getByRole("textbox", { name: "Candle" }).fill("2");
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Wrong scent");
  // The box is visually hidden behind its styled square: tap the label, as a person would.
  await dialog.getByText("We pay return shipping").click();
  await expect(dialog.getByRole("checkbox", { name: "We pay return shipping" })).toBeChecked();
  await dialog.getByRole("textbox", { name: "Why we pay" }).fill("Our error");
  await dialog.getByRole("button", { name: "Start return" }).click();

  const rma = `R${order.number}-1`;
  await expect(dialog.getByTestId("rma-number")).toHaveText(rma);
  await dialog.getByRole("button", { name: "Done" }).click();

  await expect(panel.getByRole("link", { name: rma })).toBeVisible();
  await expect(panel.getByText("Expected")).toBeVisible();
  await expect(panel.getByText("2 units")).toBeVisible();
  const line = page.getByRole("row", { name: /Candle/ });
  await expect(line.getByTestId("line-quantity-returned")).toHaveText("2 returned");

  await panel.getByRole("link", { name: rma }).click();
  await expect(page.getByRole("heading", { name: rma })).toBeVisible();
  await expect(page.getByTestId("return-shipping")).toHaveText("We pay: Our error");
  await expect(page.getByRole("row", { name: /Candle/ })).toContainText("2");
});

test("a packer sees the order's returns but can't start one", async ({ page }) => {
  const order = await createOrder({ status: "COMPLETED" });
  await signInAs(page, ["PACKER"]);
  await page.goto(`/orders/${order.id}`);

  await expect(page.getByRole("row", { name: /E2E item/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start return" })).toHaveCount(0);
});
