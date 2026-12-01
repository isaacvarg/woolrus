import { expect, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// Combined orders, first slice (SPEC-combined-orders, #262): an Admin combines two Pending orders
// to the same address from the order page. Both are marked Combined with a "Ships with" banner,
// the combined order page lists both with their items, and All Orders shows the Combined column
// and filters on it.

const db = createDb();

test.afterAll(async () => {
  // Groups point at their orders: drop them first.
  const ids = await db.order.findMany({
    where: { customerName: { startsWith: "E2E combine " } },
    select: { id: true, groupId: true },
  });
  const groupIds = [...new Set(ids.flatMap((o) => (o.groupId ? [o.groupId] : [])))];
  await db.order.updateMany({ where: { groupId: { in: groupIds } }, data: { groupId: null } });
  await db.orderGroup.deleteMany({ where: { id: { in: groupIds } } });
  await deleteCreatedOrders();
});

// The first visit to a page, and the first call of each procedure, compiles it in dev.
const slowRender = { timeout: 30_000 };

test("an Admin combines two Pending orders, and both are marked everywhere", async ({ page }) => {
  const customerName = `E2E combine ${crypto.randomUUID()}`;
  // Its own street, so the two match each other and no other test's orders.
  const street = `${Math.floor(Math.random() * 1_000_000)} Combine Rd`;
  const first = await createOrder({
    customerName,
    street,
    orderedAt: new Date(Date.now() - 60 * 60_000),
  });
  const second = await createOrder({ customerName, street, quantity: 3 });

  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${second.id}`);
  await page.getByRole("button", { name: "Combine with…" }).click(slowRender);
  const dialog = page.getByRole("dialog", { name: "Combine with other orders" });
  await dialog.getByRole("searchbox", { name: "Find orders" }).fill(customerName);
  const tick = page.getByRole("checkbox", { name: new RegExp(`#${first.number}`) });
  // The box is visually hidden behind its styled square: tap the label, as an Admin would.
  await dialog.locator("label", { has: tick }).click(slowRender);
  await expect(tick).toBeChecked();
  await expect(dialog.getByRole("textbox", { name: "Reason" })).toHaveValue("Same address");
  await dialog.getByRole("button", { name: "Combine" }).click();

  // The combined order page: both orders, the earlier one as lead, each one's items.
  await expect(page).toHaveURL(/\/orders\/combined\//, slowRender);
  const members = page.getByTestId("combined-members");
  await expect(members.getByRole("row")).toHaveCount(3, slowRender);
  await expect(members.getByRole("row").nth(1)).toContainText(`#${first.number}`);
  await expect(members.getByRole("row").nth(1)).toContainText("Lead");
  await expect(members.getByRole("row").nth(2)).toContainText(`#${second.number}`);
  await expect(page.getByRole("heading", { name: `Items of #${first.number}` })).toBeVisible();
  await expect(page.getByRole("heading", { name: `Items of #${second.number}` })).toBeVisible();

  // Each order page: the badge and "Ships with" the other, linking back to the group.
  for (const [order, other] of [
    [first, second],
    [second, first],
  ] as const) {
    await page.goto(`/orders/${order.id}`);
    await expect(page.getByTestId("ships-with")).toContainText(
      `Ships with #${other.number}.`,
      slowRender,
    );
    await expect(page.getByTestId("combined-badge")).toContainText("Combined");
  }
  await page.getByRole("link", { name: "View combined order" }).click();
  await expect(page).toHaveURL(/\/orders\/combined\//, slowRender);

  // All Orders: the Combined column, and the filter.
  await page.goto(`/orders?search=${encodeURIComponent(customerName)}`);
  const rows = page.getByRole("row").filter({ hasText: customerName });
  await expect(rows).toHaveCount(2, slowRender);
  await expect(rows.getByTestId("combined-badge")).toHaveCount(2);
  await page.goto(`/orders?search=${encodeURIComponent(customerName)}&combined=false`);
  await expect(page.getByText("No orders match.")).toBeVisible(slowRender);
  await page.goto(`/orders?search=${encodeURIComponent(customerName)}&combined=true`);
  await expect(page.getByRole("row").filter({ hasText: customerName })).toHaveCount(2, slowRender);
});

test("a Picker sees no Combine action", async ({ page }) => {
  const order = await createOrder({ customerName: `E2E combine ${crypto.randomUUID()}` });
  await signInAs(page, ["PICKER"]);
  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-status")).toBeVisible(slowRender);
  await expect(page.getByRole("button", { name: "Combine with…" })).toHaveCount(0);
});

test("the Pending queue shows a combined order as one row with the Combined badge", async ({
  page,
}) => {
  const customerName = `E2E combine ${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Queue Rd`;
  const first = await createOrder({
    customerName,
    street,
    orderedAt: new Date(Date.now() - 60 * 60_000),
  });
  const second = await createOrder({ customerName, street, quantity: 3 });
  // Combined as combineOrders leaves them: the earlier order leads.
  const admin = await db.user.findFirstOrThrow({ select: { id: true } });
  const group = await db.orderGroup.create({
    data: { leadOrderId: first.id, createdById: admin.id },
  });
  await db.order.updateMany({
    where: { id: { in: [first.id, second.id] } },
    data: { groupId: group.id, version: { increment: 1 } },
  });

  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  const rows = page.getByRole("row").filter({ hasText: customerName });
  await expect(rows).toHaveCount(1, slowRender);
  await expect(rows).toContainText(`#${first.number}`);
  const badge = rows.getByTestId("combined-badge");
  await expect(badge).toContainText(/Combined\s*×2/);
  await expect(badge).toHaveAttribute("title", `Combined with #${second.number}`);
});
