import { expect, type Page, test } from "@playwright/test";
import { evaluateInserts } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { deleteInsertRules, insertsTag, onlyWithSku } from "./support/inserts";
import {
  chooseOrderAction,
  createOrder,
  deleteCreatedOrders,
  openOrderMenu,
} from "./support/orders";

// Inserts by hand on the order page (SPEC-inserts "Changing or removing an inserted line", "UI",
// "History", ticket #328): an Admin removes a rule's untouched insert with a reason, or adds a
// product to a Pending order; History says who and why. Others see neither.

const db = createDb();
const tags: string[] = [];
const kitIds: string[] = [];
const productIds: string[] = [];

test.afterAll(async () => {
  // Orders first: their lines and decisions point at the rules.
  await deleteCreatedOrders();
  await deleteInsertRules({ tags: tags.splice(0) });
  await db.kit.deleteMany({ where: { id: { in: kitIds.splice(0) } } });
  await db.product.deleteMany({ where: { id: { in: productIds.splice(0) } } });
});

let wooId = 900_000_000 + Math.floor(Math.random() * 90_000_000);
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
 * A Pending order with an `Autumn samples` rule's two-sample kit on it, decided as import does. The
 * rule matches only orders with this test's SKU, so it never reaches other specs' imports.
 */
async function orderWithRuleInsert() {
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
  const autumn = await db.insertRule.create({
    data: {
      name: `${tag} Autumn samples`,
      kitId: kit.id,
      position: 1_000_000 + Math.floor(Math.random() * 1_000_000),
      conditions: onlyWithSku(sku),
    },
  });
  const order = await createOrder({ customerName: `E2E ${crypto.randomUUID()}`, sku });
  await db.$transaction((tx) =>
    evaluateInserts(tx, order.id, { ruleIds: [autumn.id], now: new Date() }),
  );
  return { tag, order, kit, autumn };
}

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

test("an Admin removes a rule's insert with a reason, and it isn't added again", async ({
  page,
}) => {
  const { order, kit, autumn } = await orderWithRuleInsert();
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);

  const lines = page.getByRole("table", { name: "Items" });
  await expect(lines.getByTestId("insert-group")).toHaveText(`Added by ${autumn.name}`, slowRender);
  await lines.getByRole("button", { name: `Insert options for ${kit.name}` }).click();
  await page.getByRole("menuitem", { name: "Remove…" }).click();
  const dialog = page.getByRole("dialog", { name: `Remove ${kit.name}` });
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Customer is allergic");
  await dialog.getByRole("button", { name: "Remove insert" }).click();

  await expect(toasts(page).getByText(`${kit.name} removed`)).toBeVisible();
  await expect(lines.getByTestId("insert-group")).toHaveCount(0);
  await expect(lines.getByTestId("component-line")).toHaveCount(0);
  const decision = await db.insertDecision.findFirstOrThrow({ where: { orderId: order.id } });
  expect(decision).toMatchObject({ outcome: "REMOVED", reason: "Customer is allergic" });

  await page.getByRole("tab", { name: /History/ }).click();
  await expect(
    page.getByText(
      `Removed 1 × ${kit.name}, added by the rule ${autumn.name}: Customer is allergic`,
    ),
  ).toBeVisible(slowRender);
});

test("an Admin adds a product by hand, shown with who added it and why", async ({ page }) => {
  const { tag, order } = await orderWithRuleInsert();
  const flyer = await product(`${tag} Welcome flyer`, `${tag}-FLYER`);
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);

  await chooseOrderAction(page, "Add insert…", slowRender);
  const dialog = page.getByRole("dialog", { name: "Add an insert" });
  // React Aria keeps the input itself hidden: the label takes the tap.
  await dialog.getByText("A product", { exact: true }).click();
  await dialog.getByRole("searchbox", { name: "Find a product or variation" }).fill(`${tag}-FLYER`);
  await dialog.getByRole("button", { name: `Add ${flyer.name}` }).click();
  await dialog.getByRole("textbox", { name: "Reason" }).fill("VIP customer");
  await dialog.getByRole("button", { name: "Add insert" }).click();

  await expect(toasts(page).getByText("Insert added")).toBeVisible();
  const lines = page.getByRole("table", { name: "Items" });
  await expect(lines.getByTestId("insert-group").last()).toHaveText(
    "Added by E2E ADMIN: VIP customer",
  );
  await expect(lines.getByTestId("order-line").filter({ hasText: flyer.name })).toHaveCount(1);

  await page.getByRole("tab", { name: /History/ }).click();
  await expect(page.getByText(`Added 1 × ${flyer.name}: VIP customer`)).toBeVisible(slowRender);
});

test("someone without insert.manage sees neither Remove nor Add insert", async ({ page }) => {
  const { order, autumn, kit } = await orderWithRuleInsert();
  await signInAs(page, ["SHIPPER"]);
  await page.goto(`/orders/${order.id}`);

  const lines = page.getByRole("table", { name: "Items" });
  await expect(lines.getByTestId("insert-group")).toHaveText(`Added by ${autumn.name}`, slowRender);
  await expect(lines.getByRole("button", { name: `Insert options for ${kit.name}` })).toHaveCount(
    0,
  );
  await openOrderMenu(page);
  await expect(page.getByRole("menuitem", { name: "Add insert…" })).toHaveCount(0);
});
