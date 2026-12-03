import { expect, type Page, test } from "@playwright/test";
import { syncOrders } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { openInQueue, storeWithOrder } from "./support/import";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { inZone } from "./support/zones";

// The inserts journey end to end (SPEC-inserts success criterion 15, #330), desktop and tablet. An
// Admin creates an every-order rule for a Woolrus-only kit of five samples in Settings → Inserts
// and is told how many open orders it will be decided on. Store-sync's real `syncOrders`, fed by an
// in-memory store, imports two orders: the first shows "Added by <rule>" with the samples nested,
// and a picker picks them like any line, with no badge; on the second, the Admin removes the
// insert with a reason, and History says so.
//
// Each project tags its own kit, samples and rule. The rule matches every order, so the test turns
// it off as soon as its two orders are in: other specs importing meanwhile could otherwise get it
// (and the other project's rule may land on these orders, which is why nothing counts all lines).

const db = createDb();
const tags: string[] = [];
const orderIds: string[] = [];
const productIds: string[] = [];

test.afterAll(async () => {
  const named = tags.splice(0).map((tag) => ({ name: { contains: tag } }));
  // Orders first: their lines and decisions point at the rules, and the lines at the samples.
  await db.order.deleteMany({ where: { id: { in: orderIds.splice(0) } } });
  await deleteCreatedOrders();
  if (named.length === 0) return;
  const ruleIds = (
    await db.insertRule.findMany({ where: { OR: named }, select: { id: true } })
  ).map((r) => r.id);
  // Saving queued the rule's evaluation; a dev worker may have run it on other open orders.
  await db.$executeRaw`DELETE FROM pgboss.job WHERE name = 'inserts.evaluate' AND data->>'ruleId' = ANY(${ruleIds})`;
  await db.insertDecision.deleteMany({ where: { ruleId: { in: ruleIds } } });
  await db.orderItem.deleteMany({ where: { insertRuleId: { in: ruleIds } } });
  await db.insertRule.deleteMany({ where: { id: { in: ruleIds } } });
  await db.kit.deleteMany({ where: { OR: named } });
  await db.product.deleteMany({ where: { id: { in: productIds.splice(0) } } });
});

let wooId = 700_000_000 + Math.floor(Math.random() * 100_000_000);
async function product(name: string, sku: string) {
  const row = await db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      weightOz: 5,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
  productIds.push(row.id);
  return row;
}

/** A Woolrus-only kit of five 4 oz samples, as the dev seed's Autumn sample pack. */
async function autumnPack(tag: string) {
  const samples = [];
  for (const scent of ["Aloe", "Shea Polish", "Sugar Scrub", "Bath Gel", "Bath Whip"]) {
    samples.push(await product(`${tag} ${scent} | 4oz Sample`, `${tag}-${samples.length + 1}S`));
  }
  const kit = await db.kit.create({
    data: {
      name: `${tag} Autumn sample pack`,
      components: {
        create: samples.map((s, position) => ({ productId: s.id, quantity: 1, position })),
      },
    },
  });
  return { kit, samples };
}

async function importOrder(tag: string) {
  const { store, wooOrderId } = storeWithOrder(`${tag} soaps`, "Flat rate", {
    sku: `${tag}-SOAP`,
    item: `${tag} Soap base`,
    quantity: 1,
  });
  const run = await syncOrders(db, store, { type: "ORDERS_WEBHOOK", orderIds: [wooOrderId] });
  expect(run).toMatchObject({ status: "SUCCEEDED", imported: 1 });
  const order = await db.order.findUniqueOrThrow({ where: { wooOrderId } });
  orderIds.push(order.id);
  return order;
}

// The first visit to a page, and the first call of each procedure, compiles it in dev, which can
// take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });

test("an Admin adds an every-order rule; imported orders get the samples, picked like any line, and one is removed", async ({
  page,
}, testInfo) => {
  // Four screens' first dev compiles, and both projects at once.
  test.setTimeout(240_000);
  const progress = (step: string) => console.log(`[${testInfo.project.name}] inserts: ${step}`);
  const tag = `E2E${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  const { kit, samples } = await autumnPack(tag);
  const ruleName = `${tag} Autumn samples`;
  // An untouched open order, so there's something for the new rule to be decided on.
  await createOrder();

  // 1. Settings → Inserts: 1 × the pack on every order, no window.
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/inserts");
  await page.getByRole("button", { name: "Add insert rule" }).click(slowRender);
  const add = page.getByRole("dialog", { name: "Add insert rule" });
  await add.getByRole("textbox", { name: "Name" }).fill(ruleName);
  await add.getByRole("button", { name: /Kit/ }).click();
  await page.getByRole("option", { name: kit.name }).click();
  await add.getByRole("button", { name: "Save" }).click();
  await expect(
    toasts(page).getByText(
      new RegExp(`Insert rule “${ruleName}” added\\. Applies to \\d+ open orders? now\\.`),
    ),
  ).toBeVisible(slowRender);
  const row = page
    .getByRole("grid", { name: "Insert rules" })
    .getByRole("row", { name: new RegExp(ruleName) });
  await expect(row).toContainText(`1 × ${kit.name}`);
  await expect(row).toContainText("Every order");
  const rule = await db.insertRule.findFirstOrThrow({ where: { name: ruleName } });
  expect(rule).toMatchObject({ kitId: kit.id, enabled: true, conditions: [] });
  progress("rule created");

  // 2. Import two orders; each gets the pack at import. Then the rule goes off (see the top).
  const picked = await importOrder(tag);
  const removed = await importOrder(tag);
  await db.insertRule.update({ where: { id: rule.id }, data: { enabled: false } });
  for (const order of [picked, removed]) {
    expect(
      await db.insertDecision.findUniqueOrThrow({
        where: { orderId_ruleId: { orderId: order.id, ruleId: rule.id } },
      }),
    ).toMatchObject({ outcome: "ADDED" });
  }
  progress("orders imported");

  // 3. The order page: "Added by <rule>" right above the pack, its five samples nested.
  await page.goto(`/orders/${picked.id}`);
  const lines = page.getByRole("table", { name: "Items" });
  const heading = lines.getByTestId("insert-group").filter({ hasText: ruleName });
  await expect(heading).toHaveText(`Added by ${ruleName}`, slowRender);
  await expect(heading.locator("xpath=following-sibling::tr[1]")).toContainText(kit.name);
  const soldAs = lines.getByTestId("order-line").filter({ hasText: kit.name });
  await expect(soldAs).not.toContainText("Bought as a pack");
  for (const sample of samples) {
    await expect(lines.getByTestId("component-line").filter({ hasText: sample.name })).toHaveCount(
      1,
    );
  }
  progress("order page checked");

  // 4. Pick: each sample is a card of its own, with no badge and nothing of the rule or the pack.
  await signInAs(page, ["PICKER", "PACKER"]);
  const queued = await openInQueue(page, "/queue/pending", tag, picked.number);
  await queued.getByRole("button", { name: "Begin Picking" }).click(slowRender);
  await expect(page).toHaveURL(inZone(`/pick/${picked.id}`), slowRender);
  const cards = page.getByTestId("pick-card");
  for (const sample of samples) {
    const card = cards.filter({ hasText: sample.name });
    await expect(card).toHaveCount(1, slowRender);
    await expect(card.locator(".badge")).toHaveCount(0);
    await card.getByRole("button", { name: new RegExp(`^${escapeRegExp(sample.name)}`) }).click();
    await expect(card.getByTestId("pick-status")).toContainText("Picked");
  }
  await expect(page.getByText(kit.name)).toHaveCount(0);
  await expect(page.getByText(ruleName)).toHaveCount(0);
  await expect(page.getByText(/Added by/)).toHaveCount(0);
  // Then the rest of the order, whatever else it holds.
  const open = page.locator('[data-testid="pick-card"] button[aria-pressed="false"]');
  while ((await open.count()) > 0) {
    const before = await open.count();
    await open.first().click();
    await expect(open).toHaveCount(before - 1);
  }
  await expect(page.getByTestId("pick-progress")).toHaveText(/^(\d+) of \1 lines picked$/);
  await expect(page.getByRole("button", { name: "Done, open in Packing" })).toBeVisible();
  progress("samples picked");

  // 5. The other order: the Admin removes the pack with a reason, and History says so.
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${removed.id}`);
  const otherLines = page.getByRole("table", { name: "Items" });
  await expect(otherLines.getByTestId("insert-group").filter({ hasText: ruleName })).toBeVisible(
    slowRender,
  );
  await otherLines.getByRole("button", { name: `Insert options for ${kit.name}` }).click();
  await page.getByRole("menuitem", { name: "Remove…" }).click();
  const dialog = page.getByRole("dialog", { name: `Remove ${kit.name}` });
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Customer asked for no samples");
  await dialog.getByRole("button", { name: "Remove insert" }).click();
  await expect(toasts(page).getByText(`${kit.name} removed`)).toBeVisible();
  await expect(otherLines.getByTestId("insert-group").filter({ hasText: ruleName })).toHaveCount(0);
  for (const sample of samples) await expect(otherLines.getByText(sample.name)).toHaveCount(0);

  await page.getByRole("tab", { name: /History/ }).click();
  await expect(
    page.getByText(
      `Removed 1 × ${kit.name}, added by the rule ${ruleName}: Customer asked for no samples`,
    ),
  ).toBeVisible(slowRender);
  progress("insert removed");
});
