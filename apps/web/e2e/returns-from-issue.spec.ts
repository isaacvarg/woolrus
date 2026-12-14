import { expect, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// SPEC-returns #365: an admin starts a return from a customer-reported issue; the dialog is filled
// from the issue and the return is linked to it.

const db = createDb();

test.afterAll(deleteCreatedOrders);

async function reportedIssue(
  orderId: string,
  lineName: string,
  type: "WRONG_ITEM" | "OTHER",
  customerReported = true,
) {
  const item = await db.orderItem.findFirstOrThrow({ where: { orderId, name: lineName } });
  return db.qualityIssue.create({
    data: {
      orderId,
      orderItemId: item.id,
      type,
      severity: "MAJOR",
      description: "Got lavender, ordered cedar",
      discoveredStage: "CUSTOMER",
      customerReported,
    },
  });
}

test("an admin starts a return from a customer-reported Wrong item issue", async ({ page }) => {
  const order = await createOrder({
    status: "COMPLETED",
    quantity: 2,
    lineName: "Candle",
    extraLines: ["Diffuser"],
  });
  const issue = await reportedIssue(order.id, "Diffuser", "WRONG_ITEM");
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}?tab=issues`);

  const card = page.locator("li").filter({ has: page.getByTestId("issue-card") });
  await card.getByRole("button", { name: "Start return" }).click();

  const dialog = page.getByRole("dialog", { name: "Start a return" });
  await expect(dialog.getByRole("textbox", { name: "Diffuser" })).toHaveValue("1");
  await expect(dialog.getByRole("textbox", { name: "Candle" })).toHaveValue("0");
  await expect(dialog.getByRole("textbox", { name: "Reason" })).toHaveValue(
    "Got lavender, ordered cedar",
  );
  await expect(dialog.getByRole("checkbox", { name: "We pay return shipping" })).toBeChecked();
  await expect(dialog.getByRole("textbox", { name: "Why we pay" })).toHaveValue(
    "Our error: Wrong item",
  );
  await dialog.getByRole("button", { name: "Start return" }).click();

  await expect(dialog.getByTestId("rma-number")).toHaveText(`R${order.number}-1`);
  const saved = await db.returnRequest.findFirstOrThrow({ where: { orderId: order.id } });
  expect(saved).toMatchObject({ qualityIssueId: issue.id, prepaidLabel: true });
});

test("an Other issue leaves shipping to the customer, and the admin can tick it", async ({
  page,
}) => {
  const order = await createOrder({ status: "COMPLETED", quantity: 1, lineName: "Candle" });
  await reportedIssue(order.id, "Candle", "OTHER");
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}?tab=issues`);

  await page.getByRole("button", { name: "Start return" }).click();
  const dialog = page.getByRole("dialog", { name: "Start a return" });
  const prepaid = dialog.getByRole("checkbox", { name: "We pay return shipping" });
  await expect(prepaid).not.toBeChecked();
  // The box is visually hidden behind its styled square: tap the label, as a person would.
  await dialog.getByText("We pay return shipping").click();
  await expect(prepaid).toBeChecked();
});

test("no Start return on an issue the customer didn't report, or for a packer", async ({
  page,
}) => {
  const order = await createOrder({ status: "COMPLETED", quantity: 1, lineName: "Candle" });
  await reportedIssue(order.id, "Candle", "WRONG_ITEM", false);
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}?tab=issues`);
  await expect(page.getByTestId("issue-card")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start return" })).toHaveCount(0);

  const other = await createOrder({ status: "COMPLETED", quantity: 1, lineName: "Candle" });
  await reportedIssue(other.id, "Candle", "WRONG_ITEM");
  await signInAs(page, ["PACKER"]);
  await page.goto(`/orders/${other.id}?tab=issues`);
  await expect(page.getByTestId("issue-card")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start return" })).toHaveCount(0);
});
