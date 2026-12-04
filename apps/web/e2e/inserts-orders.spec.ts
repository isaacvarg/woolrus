import { expect, test } from "@playwright/test";
import { evaluateInserts } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteInsertRules, insertsTag, onlyWithSku } from "./support/inserts";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { inZone } from "./support/zones";

// Inserts on an order (SPEC-inserts "UI", "History", ticket #325): the order page and the combined
// order page group a rule's inserted lines under "Added by *rule*" with a kit's samples nested;
// History lists each rule considered; the pick screen shows the samples as ordinary lines.

const db = createDb();
const tags: string[] = [];
const kitIds: string[] = [];
const productIds: string[] = [];
const groupIds: string[] = [];

test.afterAll(async () => {
  // Groups, then orders (their lines point at the rules), then rules, kits and products.
  await db.order.updateMany({ where: { groupId: { in: groupIds } }, data: { groupId: null } });
  await db.orderGroup.deleteMany({ where: { id: { in: groupIds.splice(0) } } });
  await deleteCreatedOrders();
  await deleteInsertRules({ tags: tags.splice(0) });
  await db.kit.deleteMany({ where: { id: { in: kitIds.splice(0) } } });
  await db.product.deleteMany({ where: { id: { in: productIds.splice(0) } } });
});

let wooId = 800_000_000 + Math.floor(Math.random() * 100_000_000);
async function product(name: string, sku: string) {
  const row = await db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
  productIds.push(row.id);
  return row;
}

/**
 * An `Autumn samples` rule adding a two-sample kit, and a `Big orders` rule that doesn't match,
 * decided for a new Pending order as import decides them. Only these two rules are evaluated, so
 * rules other tests leave in the dev database don't change what the order gets; both match only
 * orders with this test's SKU, so they never reach other specs' imports.
 */
async function orderWithInserts(customerName = `E2E ${crypto.randomUUID()}`) {
  const { tag, sku } = insertsTag();
  tags.push(tag);
  const samples = [
    await product(`${tag} Cinnamon sample`, `${tag}-C`),
    await product(`${tag} Pumpkin sample`, `${tag}-P`),
  ];
  const kit = await db.kit.create({
    data: {
      name: `${tag} Autumn sample pack`,
      components: {
        create: samples.map((s, position) => ({ productId: s.id, quantity: 1, position })),
      },
    },
  });
  kitIds.push(kit.id);
  const position = 1_000_000 + Math.floor(Math.random() * 1_000_000);
  const autumn = await db.insertRule.create({
    data: { name: `${tag} Autumn samples`, kitId: kit.id, position, conditions: onlyWithSku(sku) },
  });
  const big = await db.insertRule.create({
    data: {
      name: `${tag} Big orders`,
      productId: samples[0]?.id,
      position: position + 1,
      conditions: [...onlyWithSku(sku), { type: "orderTotal", minCents: 100_000_000 }],
    },
  });

  const order = await createOrder({ customerName, sku });
  await db.$transaction((tx) =>
    evaluateInserts(tx, order.id, { ruleIds: [autumn.id, big.id], now: new Date() }),
  );
  return { order, customerName, kit, samples, autumn, big };
}

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

test("the order page groups a rule's samples under Added by, and History lists each rule", async ({
  page,
}) => {
  const { order, kit, samples, autumn, big } = await orderWithInserts();
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);

  const lines = page.getByRole("table", { name: "Items" });
  await expect(lines.getByTestId("insert-group")).toHaveText(`Added by ${autumn.name}`, slowRender);
  const soldAs = lines.getByTestId("order-line").filter({ hasText: kit.name });
  await expect(soldAs).toHaveCount(1);
  await expect(soldAs).not.toContainText("Bought as a pack");
  const components = lines.getByTestId("component-line");
  await expect(components).toHaveCount(2);
  for (const sample of samples) await expect(components).toContainText([sample.name]);
  // The heading sits after the bought line, right above the pack it names.
  const rows = lines.locator("tbody tr");
  await expect(rows.nth(0)).toHaveAttribute("data-testid", "order-line");
  await expect(rows.nth(1)).toHaveAttribute("data-testid", "insert-group");
  await expect(rows.nth(2)).toContainText(kit.name);

  await page.getByRole("tab", { name: /History/ }).click();
  // A rule's insert has no actor: it's System work, which the log hides until asked.
  await page.getByRole("button", { name: /^System/ }).click(slowRender);
  await expect(page.getByText(`by the rule ${autumn.name}`)).toBeVisible(slowRender);
  await expect(
    page.getByText(`Inserts considered: ${big.name} didn't match the order`),
  ).toBeVisible();
});

test("the pick screen shows the samples as ordinary lines, with no insert hint", async ({
  page,
}) => {
  const { order, customerName, kit, samples, autumn } = await orderWithInserts();
  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  await page
    .getByRole("row", { name: new RegExp(order.number) })
    .getByRole("button", { name: "Begin Picking" })
    .click();
  await expect(page).toHaveURL(inZone(`/pick/${order.id}`));

  const cards = page.getByTestId("pick-card");
  await expect(cards).toHaveCount(3, slowRender);
  for (const sample of samples) {
    await expect(cards.filter({ hasText: sample.name })).toHaveCount(1);
  }
  await expect(page.getByText(kit.name)).toHaveCount(0);
  await expect(page.getByText(autumn.name)).toHaveCount(0);
  await expect(page.getByText(/Added by/)).toHaveCount(0);
});

test("the combined order page shows each member's inserts under Added by", async ({ page }) => {
  const customerName = `E2E ${crypto.randomUUID()}`;
  const { order: lead, kit, autumn } = await orderWithInserts(customerName);
  const other = await createOrder({ customerName });
  const admin = await db.user.findFirstOrThrow({ select: { id: true } });
  const group = await db.orderGroup.create({
    data: { leadOrderId: lead.id, createdById: admin.id },
  });
  groupIds.push(group.id);
  await db.order.updateMany({
    where: { id: { in: [lead.id, other.id] } },
    data: { groupId: group.id, version: { increment: 1 } },
  });

  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/combined/${group.id}`);

  const heading = page.getByTestId("insert-group");
  await expect(heading).toHaveCount(1, slowRender);
  await expect(heading).toHaveText(`Added by ${autumn.name}`);
  await expect(page.getByTestId("order-line").filter({ hasText: kit.name })).not.toContainText(
    "Bought as a pack",
  );
  await expect(page.getByTestId("component-line")).toHaveCount(2);
});
