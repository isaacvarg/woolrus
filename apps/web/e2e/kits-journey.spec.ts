import { expect, type Page, test } from "@playwright/test";
import { syncOrders } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { openInQueue, storeWithOrder } from "./support/import";
import { inZone } from "./support/zones";

// The kits journey end to end (SPEC-kits success criterion 14, #306), desktop and tablet. An Admin
// creates the 4-pack's kit with Create all suggested kits. Store-sync's real `syncOrders`, fed by
// an in-memory store, then imports an order with 2 × the 4-pack: it's picked as 8 gallons with no
// pack hint, packed 5 + 3 into two boxes, and the order page shows the pack as bought with the
// gallons nested under it and the resolution in History.
//
// Each project works on its own tagged pack and gallon, like kit-suggestions.spec.ts: the dev
// catalog's real packs are unticked in the bulk dialog and left alone.

const db = createDb();
const orderIds: string[] = [];
const productIds: string[] = [];

test.afterAll(async () => {
  // Orders first: their lines point at the kit, and the kit at the products.
  await db.order.deleteMany({ where: { id: { in: orderIds.splice(0) } } });
  await db.kit.deleteMany({ where: { sourceProductId: { in: productIds } } });
  await db.product.deleteMany({ where: { id: { in: productIds.splice(0) } } });
});

let wooId = 1_500_000_000 + Math.floor(Math.random() * 500_000_000);
async function product(name: string, sku: string, weightOz: number, priceCents: number) {
  const row = await db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      weightOz,
      priceCents,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
  productIds.push(row.id);
  return row;
}

// The first visit to a page, and the first call of each procedure, compiles it in dev, which can
// take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function addCustomBox(page: Page, size: [string, string, string]) {
  await page.getByRole("button", { name: "Add package" }).click();
  const dialog = page.getByRole("dialog", { name: "Choose a box" });
  await dialog.getByLabel("Length").fill(size[0]);
  await dialog.getByLabel("Width").fill(size[1]);
  await dialog.getByLabel("Height").fill(size[2]);
  await dialog.getByRole("button", { name: "Use this size" }).click();
  await expect(dialog).toBeHidden();
}

async function weigh(page: Page, number: number, lb: string, oz: string) {
  const box = page.getByTestId("pack-package").filter({ hasText: `Package ${number}` });
  await box.getByRole("button", { name: `Select package ${number}` }).click();
  await box.getByLabel("lb", { exact: true }).fill(lb);
  await box.getByLabel("oz", { exact: true }).fill(oz);
  await box.getByRole("button", { name: "Save weight" }).click();
  await expect(box.getByTestId("pack-weight")).toBeVisible();
}

test("an Admin creates the 4-pack's kit, and an imported pack order is picked, packed and shown as gallons", async ({
  page,
}, testInfo) => {
  // Five screens' first dev compiles, and both projects at once.
  test.setTimeout(240_000);
  const progress = (step: string) => console.log(`[${testInfo.project.name}] kits: ${step}`);
  const tag = `E2E${crypto.randomUUID().slice(0, 8)}`;
  const pack = await product(
    `${tag} Gel Base | 4 Pack 8lb Gallons`,
    `${tag}-BASE1548F`,
    608,
    13600,
  );
  const gallon = await product(`${tag} Gel Base | Gallon`, `${tag}-BASE1548G`, 152, 3400);

  // 1. Settings → Kits: Create all suggested kits, with only this test's pack ticked.
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/kits");
  await page.getByRole("button", { name: "Create all suggested kits" }).click(slowRender);
  const review = page.getByRole("dialog", { name: "Create all suggested kits" });
  // Page-rooted: `has` matches it inside the label below.
  const box = page.getByRole("checkbox", { name: `Create a kit for ${pack.name}` });
  await expect(box).toBeChecked(slowRender);
  await review.getByRole("button", { name: "Untick all" }).click();
  // The box is visually hidden behind its styled square: tap the row, as a person would.
  await review.locator("label", { has: box }).click();
  await expect(box).toBeChecked();
  await review.getByRole("button", { name: "Create 1 kit" }).click();
  await expect(review.getByRole("status")).toHaveText("1 kit created, 0 skipped", slowRender);
  await review.getByRole("button", { name: "Close" }).click();
  await expect(
    page
      .getByRole("table", { name: "Kits" })
      .getByRole("row", { name: new RegExp(`^${escapeRegExp(pack.name)}`) }),
  ).toContainText(`4 × ${gallon.name}`);
  progress("kit created");

  // 2. Import: 2 × the 4-pack becomes a sold-as line and 8 gallons.
  const { store, wooOrderId } = storeWithOrder(`${tag} soaps`, "Flat rate", {
    sku: pack.sku ?? "",
    item: pack.name,
    product: pack.wooProductId,
    quantity: 2,
  });
  const run = await syncOrders(db, store, { type: "ORDERS_WEBHOOK", orderIds: [wooOrderId] });
  expect(run).toMatchObject({ status: "SUCCEEDED", imported: 1 });
  const order = await db.order.findUniqueOrThrow({ where: { wooOrderId } });
  orderIds.push(order.id);
  // Standard (pick → pack → QA), which /queue/pending opens.
  expect(order).toMatchObject({ status: "PENDING", zoneSource: "DEFAULT" });
  progress("order imported");

  // 3. Pick: one card, the gallons, and nothing of the pack.
  await signInAs(page, ["PICKER", "PACKER"]);
  const row = await openInQueue(page, "/queue/pending", tag, order.number);
  await row.getByRole("button", { name: "Begin Picking" }).click(slowRender);
  await expect(page).toHaveURL(inZone(`/pick/${order.id}`), slowRender);
  const cards = page.getByTestId("pick-card");
  await expect(cards).toHaveCount(1, slowRender);
  await expect(cards.first()).toContainText(gallon.name);
  await expect(cards.first()).toContainText("0 of 8");
  await expect(page.getByText(pack.name)).toHaveCount(0);
  await expect(page.getByText("Bought as a pack")).toHaveCount(0);
  await cards
    .first()
    .getByRole("button", { name: new RegExp(`^${escapeRegExp(gallon.name)}`) })
    .click();
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked");
  await page.getByRole("button", { name: "Done, open in Packing" }).click();
  await expect(page).toHaveURL(inZone(`/pack/${order.id}`), slowRender);
  progress("picked as gallons");

  // 4. Pack 5 + 3 gallons into two boxes, weigh them and finish.
  const putOne = page.getByRole("button", {
    name: `Put one ${gallon.name} in the selected package`,
  });
  const item = page.getByTestId("pack-item");
  await addCustomBox(page, ["16", "16", "12"]);
  for (let packed = 1; packed <= 5; packed += 1) {
    await putOne.click();
    await expect(item.getByTestId("pack-left")).toHaveText(`${8 - packed} left`);
  }
  await addCustomBox(page, ["16", "16", "12"]);
  await page.getByRole("button", { name: "Actions for package 2" }).click();
  await page.getByRole("menuitem", { name: "Put everything left here" }).click();
  await expect(page.getByTestId("pack-all-packed")).toBeVisible(slowRender);
  // 5 × 152 oz and 3 × 152 oz.
  await weigh(page, 1, "47", "8");
  await weigh(page, 2, "28", "8");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page).toHaveURL(inZone("/queue/packing"), slowRender);
  progress("packed into two boxes");

  // 5. The order page: the pack as bought, its gallons nested, both boxes, and the resolution.
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-status")).toHaveText("QA", slowRender);
  const lines = page.getByRole("table", { name: "Items" });
  const soldAs = lines.getByTestId("order-line").filter({ hasText: pack.name });
  await expect(soldAs).toContainText("Bought as a pack");
  await expect(soldAs).toContainText("2");
  const component = lines.getByTestId("component-line");
  await expect(component).toHaveCount(1);
  await expect(component).toContainText(gallon.name);
  await expect(component).toContainText("8");
  const packages = page.getByTestId("order-package");
  await expect(packages).toHaveCount(2);
  // A card shows thumbnails until its contents are opened (#317).
  for (const [i, count] of [
    [0, 5],
    [1, 3],
  ] as const) {
    await packages.nth(i).getByTestId("order-package-contents").click();
    await expect(packages.nth(i).getByTestId("order-package-items")).toContainText(
      `${gallon.name} ×${count}`,
    );
  }

  await page.getByRole("tab", { name: /History/ }).click();
  // Import's resolution is System work from before any stage: both hidden by default (#320).
  await page.getByRole("button", { name: /^System \d+/ }).click(slowRender);
  await page.getByRole("button", { name: /^Before any stage \d+ event/ }).click();
  await expect(page.getByText(`Resolved 2 × ${pack.name} into 8 × ${gallon.name}`)).toBeVisible(
    slowRender,
  );
  progress("order page checked");
});
