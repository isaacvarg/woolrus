import { expect, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import {
  chooseOrderAction,
  createOrder,
  deleteCreatedOrders,
  openOrderMenu,
} from "./support/orders";
import { inZone } from "./support/zones";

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
  // A dissolved group (split) has no members left, but still names its lead.
  const led = await db.orderGroup.findMany({
    where: { leadOrderId: { in: ids.map((o) => o.id) } },
    select: { id: true },
  });
  const groupIds = [
    ...new Set([...ids.flatMap((o) => (o.groupId ? [o.groupId] : [])), ...led.map((g) => g.id)]),
  ];
  await db.order.updateMany({ where: { groupId: { in: groupIds } }, data: { groupId: null } });
  await db.orderGroup.deleteMany({ where: { id: { in: groupIds } } });
  // Labels keep their order (Restrict): drop them before the orders.
  await db.shippingLabel.deleteMany({
    where: { order: { customerName: { startsWith: "E2E combine " } } },
  });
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
  await chooseOrderAction(page, "Combine with…", slowRender);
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
  await openOrderMenu(page);
  await expect(page.getByRole("menuitem", { name: "Combine with…" })).toHaveCount(0);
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

test("a Packer packs a combined order: one card per product with order chips, shared boxes", async ({
  page,
}) => {
  const customerName = `E2E combine ${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Pack Rd`;
  const lead = await createOrder({
    customerName,
    street,
    status: "PACKING",
    quantity: 2,
    ownProduct: true,
    orderedAt: new Date(Date.now() - 60 * 60_000),
  });
  const member = await createOrder({ customerName, street, status: "PACKING", quantity: 1 });
  // The member ordered the same product as the lead.
  const { productId } = await db.orderItem.findFirstOrThrow({ where: { orderId: lead.id } });
  await db.orderItem.updateMany({ where: { orderId: member.id }, data: { productId } });
  const admin = await db.user.findFirstOrThrow({ select: { id: true } });
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.id, createdById: admin.id },
  });
  await db.order.updateMany({
    where: { id: { in: [lead.id, member.id] } },
    data: { groupId: group.id, version: { increment: 1 } },
  });

  await signInAs(page, ["PACKER"]);
  await page.goto("/queue/packing");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  await page
    .getByRole("row", { name: new RegExp(lead.number) })
    .getByRole("button", { name: "Start packing" })
    .click(slowRender);
  await expect(page).toHaveURL(new RegExp(`/pack/${lead.id}`), slowRender);

  // Both orders' units of the same product on one card, with a chip per order.
  const item = page.getByTestId("pack-item");
  await expect(item).toHaveCount(1, slowRender);
  await expect(item.getByTestId("pack-left")).toHaveText("3 left");
  const chips = item.getByTestId("order-chip");
  await expect(chips).toHaveText([`#${lead.number} ×2`, `#${member.number} ×1`]);

  await page.getByRole("button", { name: "Add package" }).click();
  const dialog = page.getByRole("dialog", { name: "Choose a box" });
  await dialog.getByLabel("Length").fill("12");
  await dialog.getByLabel("Width").fill("9");
  await dialog.getByLabel("Height").fill("4");
  await dialog.getByRole("button", { name: "Use this size" }).click();
  await expect(dialog).toBeHidden();

  // Three taps fill the lead's line, then the member's, into the lead's box.
  const put = item.getByRole("button", { name: /^Put one .* in the selected package$/ });
  for (const left of ["2 left", "1 left"]) {
    await put.click();
    await expect(item.getByTestId("pack-left")).toHaveText(left);
  }
  // The last one: a packed card shows no count left.
  await put.click();
  await expect(page.getByTestId("pack-all-packed")).toBeVisible();
  const box = page.getByTestId("pack-package");
  await expect(box.getByTestId("order-chip")).toHaveText([`#${lead.number}`, `#${member.number}`]);
});

test("a member's Shipping tab and the combined page show the lead's shared box and label", async ({
  page,
}) => {
  const customerName = `E2E combine ${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Ship Rd`;
  const lead = await createOrder({
    customerName,
    street,
    status: "READY",
    quantity: 1,
    orderedAt: new Date(Date.now() - 60 * 60_000),
  });
  const member = await createOrder({ customerName, street, status: "READY", quantity: 1 });
  const admin = await db.user.findFirstOrThrow({ select: { id: true } });
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.id, createdById: admin.id },
  });
  await db.order.updateMany({
    where: { id: { in: [lead.id, member.id] } },
    data: { groupId: group.id },
  });
  const pkg = await db.package.create({ data: { orderId: lead.id, number: 1 } });
  const items = await db.orderItem.findMany({ where: { orderId: { in: [lead.id, member.id] } } });
  for (const item of items) {
    await db.packageItem.create({
      data: { packageId: pkg.id, orderItemId: item.id, quantity: item.quantity },
    });
  }
  const tracking = `9400${Math.floor(Math.random() * 1_000_000)}`;
  await db.shippingLabel.create({
    data: {
      orderId: lead.id,
      packages: { create: { packageId: pkg.id, position: 1, trackingNumber: tracking } },
      status: "ACTIVE",
      provider: "SHIPSTATION",
      idempotencyKey: crypto.randomUUID(),
      carrierCode: "usps",
      serviceCode: "usps_ground_advantage",
      currency: "USD",
      trackingNumber: tracking,
    },
  });

  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${member.id}?tab=shipping`);
  await expect(page.getByText(`This order ships in the boxes of #${lead.number}`)).toBeVisible(
    slowRender,
  );
  const shared = page.getByTestId("shared-packages");
  await expect(shared.getByText(`Tracking ${tracking}`)).toBeVisible(slowRender);
  await expect(shared.getByTestId("order-chip")).toHaveText([
    `#${lead.number}`,
    `#${member.number}`,
  ]);

  await page.goto(`/orders/combined/${group.id}`);
  await expect(page.getByTestId("shared-packages").getByText(`Tracking ${tracking}`)).toBeVisible(
    slowRender,
  );
});

test("an Admin splits one order out, then splits the rest, and the page turns read-only", async ({
  page,
}) => {
  const customerName = `E2E combine ${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Split Rd`;
  const orders = [];
  for (const minutes of [60, 30, 10]) {
    orders.push(
      await createOrder({
        customerName,
        street,
        orderedAt: new Date(Date.now() - minutes * 60_000),
      }),
    );
  }
  const [first, second, third] = orders;
  if (!first || !second || !third) throw new Error("fixture");
  const admin = await signInAs(page, ["ADMIN"]);
  const group = await db.orderGroup.create({
    data: { leadOrderId: first.id, createdById: admin.id },
  });
  await db.order.updateMany({
    where: { id: { in: orders.map((o) => o.id) } },
    data: { groupId: group.id, version: { increment: 1 } },
  });

  await page.goto(`/orders/combined/${group.id}`);
  const members = page.getByTestId("combined-members");
  await expect(members.getByRole("row")).toHaveCount(4, slowRender);
  await page.getByRole("button", { name: `Split #${second.number}` }).click();
  const dialog = page.getByRole("dialog", {
    name: `Split #${second.number} from the combined order`,
  });
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Customer wants it sooner");
  await dialog.getByRole("button", { name: "Split" }).click();
  await expect(members.getByRole("row")).toHaveCount(3, slowRender);
  await expect(members).not.toContainText(`#${second.number}`);
  expect(await db.order.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({
    groupId: null,
    status: "PENDING",
  });

  await page.getByRole("button", { name: "Split all" }).click();
  const all = page.getByRole("dialog", { name: "Split every order out" });
  await all.getByRole("textbox", { name: "Reason" }).fill("Shipping separately");
  await all.getByRole("button", { name: "Split all" }).click();
  // Dissolved: the page shows the orders it held, with no actions.
  await expect(page.getByText(/This combined order was split/)).toBeVisible(slowRender);
  await expect(page.getByRole("button", { name: "Split all" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Split #/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add orders…" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hold" })).toHaveCount(0);
  // Its history stays: the splits are tagged with the orders they were on.
  await expect(
    page
      .getByTestId("combined-history")
      .getByRole("link", { name: `#${second.number}` })
      .first(),
  ).toBeVisible();
});

test("an Admin holds and resumes a combined order from its page, and sees both orders' history", async ({
  page,
}) => {
  const customerName = `E2E combine ${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Hold Rd`;
  const first = await createOrder({
    customerName,
    street,
    orderedAt: new Date(Date.now() - 60 * 60_000),
  });
  const second = await createOrder({
    customerName,
    street,
    orderedAt: new Date(Date.now() - 30 * 60_000),
  });
  const admin = await signInAs(page, ["ADMIN"]);
  const group = await db.orderGroup.create({
    data: { leadOrderId: first.id, createdById: admin.id },
  });
  await db.order.updateMany({
    where: { id: { in: [first.id, second.id] } },
    data: { groupId: group.id, version: { increment: 1 } },
  });

  await page.goto(`/orders/combined/${group.id}`);
  const status = page.getByTestId("combined-status");
  await expect(status).toHaveText("Pending", slowRender);
  // Each member's open issues and Woo push are listed with it.
  const members = page.getByTestId("combined-members");
  await expect(members.getByRole("columnheader", { name: "Issues" })).toBeVisible();
  await expect(members.getByRole("columnheader", { name: "Woo update" })).toBeVisible();

  await page.getByRole("button", { name: "Hold" }).click();
  const dialog = page.getByRole("dialog", { name: "Put the combined order on hold" });
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Address check");
  await dialog.getByRole("button", { name: "Hold" }).click();
  await expect(status).toHaveText("On Hold", slowRender);
  for (const { id } of [first, second]) {
    expect(await db.order.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: "ON_HOLD",
      holdReason: "Address check",
    });
  }
  // The merged history tags each member's hold with its order.
  const history = page.getByTestId("combined-history");
  await expect(history.getByRole("link", { name: `#${first.number}` }).first()).toBeVisible();
  await expect(history.getByRole("link", { name: `#${second.number}` }).first()).toBeVisible();

  await page.getByRole("button", { name: "Resume" }).click();
  await expect(status).toHaveText("Pending", slowRender);
  await expect(page.getByRole("button", { name: "Hold" })).toBeVisible();
  expect(await db.order.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({
    status: "PENDING",
  });
});

test("a Picker chooses which order a line action is for, until only one order's line is open", async ({
  page,
}) => {
  const customerName = `E2E combine ${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Shelf Rd`;
  const lead = await createOrder({
    customerName,
    street,
    quantity: 2,
    ownProduct: true,
    orderedAt: new Date(Date.now() - 60 * 60_000),
  });
  const member = await createOrder({ customerName, street, quantity: 1 });
  // Both ordered the same product, so the pick screen shows one line with a part per order.
  const { productId, name } = await db.orderItem.findFirstOrThrow({ where: { orderId: lead.id } });
  await db.orderItem.updateMany({ where: { orderId: member.id }, data: { productId, name } });
  const admin = await db.user.findFirstOrThrow({ select: { id: true } });
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.id, createdById: admin.id },
  });
  await db.order.updateMany({
    where: { id: { in: [lead.id, member.id] } },
    data: { groupId: group.id, version: { increment: 1 } },
  });

  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  await page
    .getByRole("row")
    .filter({ hasText: `#${lead.number}` })
    .getByRole("button", { name: "Begin Picking" })
    .click(slowRender);
  await expect(page).toHaveURL(inZone(`/pick/${lead.id}`), slowRender);
  const card = page.getByTestId("pick-card");
  await expect(card).toHaveCount(1, slowRender);
  const banners = page.getByTestId("oos-banner");
  const more = card.getByRole("button", { name: `More for ${name}` });
  const choose = page.getByRole("dialog", { name: `Which order? ${name}` });
  const memberLine = `${name} (#${member.number})`;
  const leadLine = `${name} (#${lead.number})`;

  // Both orders' lines are open: the sheet asks which one is short.
  await more.click();
  await page.getByRole("menuitem", { name: "Out of Stock" }).click();
  await expect(choose.getByTestId("choose-order").getByRole("button")).toHaveText([
    `#${lead.number}: 0 of 2 picked`,
    `#${member.number}: 0 of 1 picked`,
  ]);
  await choose.getByRole("button", { name: `#${member.number}: 0 of 1 picked` }).click();
  const memberShort = page.getByRole("dialog", { name: `${memberLine} is out of stock` });
  await memberShort.getByRole("textbox", { name: "How many did you find?" }).fill("0");
  await memberShort.getByRole("textbox", { name: "Note" }).fill("None on the shelf");
  await memberShort.getByRole("button", { name: "Mark Out of Stock" }).click();
  await expect(memberShort).toBeHidden();
  // The banner names the member's line: a void acts on one order's line.
  await expect(banners).toHaveCount(1);
  await expect(banners).toContainText(`${memberLine} is out of stock.`);
  await expect(banners.getByRole("button", { name: `Void ${memberLine}` })).toBeVisible();

  // An out-of-stock line is still open, so substituting it asks again.
  await more.click();
  await page.getByRole("menuitem", { name: "Substituted" }).click();
  await choose.getByRole("button", { name: `#${member.number}: 0 of 1 picked` }).click();
  const swap = page.getByRole("dialog", { name: `Substitute ${memberLine}` });
  await swap.getByRole("textbox", { name: "What went in instead" }).fill("A similar jar");
  await swap.getByRole("button", { name: "Mark Substituted" }).click();
  await expect(swap).toBeHidden();
  await expect(banners).toHaveCount(0);

  // Only the lead's line is left: Out of Stock goes straight to it, with no sheet.
  await more.click();
  await page.getByRole("menuitem", { name: "Out of Stock" }).click();
  const leadShort = page.getByRole("dialog", { name: `${leadLine} is out of stock` });
  await expect(leadShort).toBeVisible();
  await expect(choose).toHaveCount(0);
  await leadShort.getByRole("textbox", { name: "How many did you find?" }).fill("1");
  await leadShort.getByRole("textbox", { name: "Note" }).fill("Only one left");
  await leadShort.getByRole("button", { name: "Mark Out of Stock" }).click();
  await expect(leadShort).toBeHidden();
  await expect(banners).toHaveCount(1);
  await expect(banners).toContainText(`${leadLine} is out of stock.`);
});
