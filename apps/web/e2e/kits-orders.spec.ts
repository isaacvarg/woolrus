import { expect, test } from "@playwright/test";
import { resolveLines } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { inZone } from "./support/zones";

// A pack on an order (SPEC-kits "UI", ticket #301): the order page shows it as bought with its
// gallons nested under it; the pick screen shows only the gallons, with no pack hint.

const db = createDb();
const kitIds: string[] = [];
const productIds: string[] = [];

test.afterAll(async () => {
  // Orders first: their lines point at the kit, and the kit at the products.
  await deleteCreatedOrders();
  await db.kit.deleteMany({ where: { id: { in: kitIds.splice(0) } } });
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
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
  productIds.push(row.id);
  return row;
}

/** A Pending order with 2 × a 4-pack, resolved into 8 gallons as import does. */
async function packOrder() {
  const tag = `E2E${crypto.randomUUID().slice(0, 8)}`;
  const pack = await product(`${tag} Gel Base | 4 Pack 8lb Gallons`, `${tag}-F`);
  const gallon = await product(`${tag} Gel Base | Gallon`, `${tag}-G`);
  const kit = await db.kit.create({
    data: {
      name: `${tag} 4 Pack`,
      sourceProductId: pack.id,
      components: { create: [{ productId: gallon.id, quantity: 4, position: 0 }] },
    },
  });
  kitIds.push(kit.id);
  const customerName = `E2E ${crypto.randomUUID()}`;
  const order = await createOrder({
    customerName,
    quantity: 2,
    sku: pack.sku ?? "",
    lineName: pack.name,
  });
  await db.orderItem.updateMany({ where: { orderId: order.id }, data: { productId: pack.id } });
  await db.$transaction((tx) => resolveLines(tx, order.id, { now: new Date() }));
  return { order, customerName, pack, gallon };
}

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

test("the order page shows the pack as bought, with its gallons nested", async ({ page }) => {
  const { order, pack, gallon } = await packOrder();
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);

  const lines = page.getByRole("table", { name: "Items" });
  const soldAs = lines.getByTestId("order-line").filter({ hasText: pack.name });
  await expect(soldAs).toContainText("Bought as a pack", slowRender);
  await expect(soldAs.getByRole("button", { name: "Void" })).toHaveCount(0);
  const component = lines.getByTestId("component-line");
  await expect(component).toHaveCount(1);
  await expect(component).toContainText(gallon.name);
  await expect(component).toContainText("8");
  // Nobody has worked it yet, so its Worked by cell is empty (#316).
  await expect(component.getByRole("button", { name: /^Who worked on/ })).toHaveCount(0);
});

test("the pick screen shows only the gallons, with no pack hint", async ({ page }) => {
  const { order, customerName, pack, gallon } = await packOrder();
  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  await page
    .getByRole("row", { name: new RegExp(order.number) })
    .getByRole("button", { name: "Begin Picking" })
    .click();
  await expect(page).toHaveURL(inZone(`/pick/${order.id}`));

  const cards = page.getByTestId("pick-card");
  await expect(cards).toHaveCount(1, slowRender);
  await expect(cards.first()).toContainText(gallon.name);
  await expect(cards.first()).toContainText("0 of 8");
  await expect(page.getByText(pack.name)).toHaveCount(0);
  await expect(page.getByText("Bought as a pack")).toHaveCount(0);
});

// Ticket #303: a line already worked keeps its components when its kit changes, and Admins see why
// it no longer matches the kit (SPEC-kits "Which lines can change").
test("an Admin sees a worked pack line marked out of date, and a Packer doesn't", async ({
  page,
}) => {
  const { order, pack } = await packOrder();
  await db.orderItem.updateMany({
    where: { orderId: order.id, soldAsId: { not: null } },
    data: { pickStatus: "PICKED", pickedQuantity: 8, pickedAt: new Date() },
  });
  // The kit's components changed after the gallons were picked.
  await db.kit.updateMany({ where: { id: kitIds.at(-1) }, data: { version: { increment: 1 } } });

  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);
  const soldAs = page
    .getByRole("table", { name: "Items" })
    .getByTestId("order-line")
    .filter({ hasText: pack.name });
  const badge = soldAs.getByTestId("kit-out-of-date");
  await expect(badge).toContainText("Out of date", slowRender);
  await expect(badge).toContainText("changed after this line's components were set");

  await signInAs(page, ["PACKER"]);
  await page.goto(`/orders/${order.id}`);
  await expect(soldAs).toContainText("Bought as a pack", slowRender);
  await expect(soldAs.getByTestId("kit-out-of-date")).toHaveCount(0);
});

// Ticket #304: before a pack line is worked, an Admin changes how it's fulfilled, with a reason,
// and can reset it to the kit rules (SPEC-kits "Per-order correction", "UI", "History").
test("an Admin ships a pack as sold with a reason, sees it in history, then resets it", async ({
  page,
}) => {
  const { order, pack, gallon } = await packOrder();
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);
  const lines = page.getByRole("table", { name: "Items" });
  const soldAs = lines.getByTestId("order-line").filter({ hasText: pack.name });

  await soldAs.getByRole("button", { name: `Pack options for ${pack.name}` }).click(slowRender);
  await page.getByRole("menuitem", { name: "Change resolution…" }).click();
  const dialog = page.getByRole("dialog");
  // The radio's input is visually hidden under its circle: click the label, as a person does.
  await dialog.getByText("Ship as sold", { exact: true }).click();
  await expect(dialog.getByRole("radio", { name: "Ship as sold" })).toBeChecked();
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Ships in its own case");
  await dialog.getByRole("button", { name: "Change resolution" }).click();

  await expect(dialog).toHaveCount(0);
  await expect(soldAs.getByTestId("kit-manual")).toHaveText("Ship as sold");
  await expect(soldAs).not.toContainText("Bought as a pack");
  await expect(lines.getByTestId("component-line")).toHaveCount(0);

  await page.getByRole("tab", { name: /History/ }).click();
  await expect(
    page.getByText(`Changed ${pack.name} to Ship as sold: Ships in its own case`),
  ).toBeVisible(slowRender);

  await page.getByRole("tab", { name: /Overview/ }).click();
  await soldAs.getByRole("button", { name: `Pack options for ${pack.name}` }).click();
  await page.getByRole("menuitem", { name: "Reset to automatic" }).click();
  await expect(soldAs).toContainText("Bought as a pack");
  await expect(soldAs.getByTestId("kit-manual")).toHaveCount(0);
  await expect(lines.getByTestId("component-line")).toContainText(gallon.name);
});

test("no pack menu once the gallons are picked, nor for a Packer", async ({ page }) => {
  const { order, pack } = await packOrder();
  await signInAs(page, ["PACKER"]);
  await page.goto(`/orders/${order.id}`);
  const soldAs = page
    .getByRole("table", { name: "Items" })
    .getByTestId("order-line")
    .filter({ hasText: pack.name });
  await expect(soldAs).toContainText("Bought as a pack", slowRender);
  await expect(soldAs.getByRole("button", { name: /Pack options/ })).toHaveCount(0);

  await db.orderItem.updateMany({
    where: { orderId: order.id, soldAsId: { not: null } },
    data: { pickedQuantity: 1 },
  });
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);
  await expect(soldAs).toContainText("Bought as a pack", slowRender);
  await expect(soldAs.getByRole("button", { name: /Pack options/ })).toHaveCount(0);
});
