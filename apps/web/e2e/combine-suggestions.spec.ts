import { expect, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// Combine suggestions (SPEC-combined-orders "Address key and suggestions", #263): All Orders links
// to them with a count; an Admin combines a suggested set, adds a new matching order to it, and
// dismisses another set.

const db = createDb();
const prefix = "E2E suggest ";

test.afterAll(async () => {
  const orders = await db.order.findMany({
    where: { customerName: { startsWith: prefix } },
    select: { id: true, groupId: true },
  });
  const groupIds = [...new Set(orders.flatMap((o) => (o.groupId ? [o.groupId] : [])))];
  await db.order.updateMany({ where: { groupId: { in: groupIds } }, data: { groupId: null } });
  await db.orderGroup.deleteMany({ where: { id: { in: groupIds } } });
  await deleteCreatedOrders();
});

// The first visit to a page, and the first call of each procedure, compiles it in dev.
const slowRender = { timeout: 30_000 };

/** Two or more orders on a street of their own, so they match only each other. */
async function ordersAtOneAddress(count: number) {
  const customerName = `${prefix}${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Suggest Ave`;
  const orders = [];
  for (let i = 0; i < count; i++) {
    orders.push(
      await createOrder({
        customerName,
        street,
        orderedAt: new Date(Date.now() - (count - i) * 60_000),
      }),
    );
  }
  return { customerName, street, orders };
}

test("an Admin combines a suggestion, then adds a new order to it", async ({ page }) => {
  const {
    customerName,
    street,
    orders: [first, second],
  } = await ordersAtOneAddress(2);
  if (!first || !second) throw new Error("no orders");

  await signInAs(page, ["ADMIN"]);
  await page.goto("/orders");
  const link = page.getByRole("link", { name: /Combine suggestions/ });
  await expect(link).toContainText(/\d+ suggestions?/, slowRender);
  await link.click();

  const card = page.getByRole("article", {
    name: `Combine #${first.number} and #${second.number}`,
  });
  await expect(card).toBeVisible(slowRender);
  await card.getByRole("button", { name: "Combine" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("textbox", { name: "Reason" })).toHaveValue("Same address");
  await dialog.getByRole("button", { name: "Combine" }).click();
  await expect(card).toBeHidden(slowRender);

  // A third order to the same place: suggested as an addition to the combined order.
  const third = await createOrder({ customerName, street });
  await page.reload();
  const add = page.getByRole("article", {
    name: `Add #${third.number} to combined order #${first.number}`,
  });
  await expect(add).toBeVisible(slowRender);
  await add.getByRole("button", { name: "Add" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Add" }).click();
  await expect(add).toBeHidden(slowRender);

  const group = await db.order.findUniqueOrThrow({
    where: { id: third.id },
    select: { group: { select: { leadOrderId: true, _count: { select: { members: true } } } } },
  });
  expect(group.group).toMatchObject({ leadOrderId: first.id, _count: { members: 3 } });
});

test("an Admin dismisses a suggestion", async ({ page }) => {
  const {
    orders: [first, second],
  } = await ordersAtOneAddress(2);
  if (!first || !second) throw new Error("no orders");

  await signInAs(page, ["ADMIN"]);
  await page.goto("/orders/combine");
  const card = page.getByRole("article", {
    name: `Combine #${first.number} and #${second.number}`,
  });
  await expect(card).toBeVisible(slowRender);
  await card.getByRole("button", { name: "Dismiss" }).click();
  await expect(card).toBeHidden(slowRender);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Combine suggestions" })).toBeVisible(slowRender);
  await expect(card).toBeHidden();
});

test("the page and its link are for Admins only", async ({ page }) => {
  await signInAs(page, ["SCHEDULER"]);
  await page.goto("/orders");
  await expect(page.getByRole("heading", { name: "All Orders" })).toBeVisible(slowRender);
  await expect(page.getByRole("link", { name: /Combine suggestions/ })).toHaveCount(0);
  await page.goto("/orders/combine");
  await expect(
    page.getByRole("alert").filter({ hasText: "You don't have permission" }),
  ).toBeVisible(slowRender);
});
