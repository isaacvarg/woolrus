import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// Settings → Kits, Packs without a kit (SPEC-kits "Suggestions", "UI", ticket #305). The dev
// catalog has real packs too, so each test works only on its own tagged products: the bulk dialog
// is unticked first and only the test's packs are ticked. Everything is removed afterwards.

const db = createDb();
const productIds: string[] = [];
const tags: string[] = [];

test.afterAll(async () => {
  // Orders first: their lines point at the kit, and the kit at the products.
  await deleteCreatedOrders();
  const kits = await db.kit.findMany({
    where: {
      OR: [
        { sourceProductId: { in: productIds } },
        ...tags.map((tag) => ({ name: { contains: tag } })),
      ],
    },
    select: { id: true },
  });
  await db.kit.deleteMany({ where: { id: { in: kits.map((k) => k.id) } } });
  await db.product.deleteMany({ where: { id: { in: productIds } } });
});

const tagged = () => {
  const tag = `E2E${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  return tag;
};

let wooId = 900_000_000 + Math.floor(Math.random() * 90_000_000);
async function product(name: string, sku: string, weightOz: number | null) {
  const row = await db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      weightOz,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
  productIds.push(row.id);
  return row;
}

/** The dev catalog's two kinds of pack, plus one with nothing to suggest. */
async function catalog(tag: string) {
  return {
    fourPack: await product(`${tag} Gel Base | 4 Pack 8lb Gallons`, `${tag}-BASE1548F`, 608),
    gallon: await product(`${tag} Gel Base | Gallon`, `${tag}-BASE1548G`, 152),
    sample: await product(`${tag} Gel Base | Sample`, `${tag}-BASE1548S`, 4),
    threePack: await product(`${tag} Melt & Pour | 3 Pack 20lb Blocks`, `${tag}-MP-004P3`, 1056),
    block: await product(`${tag} Melt & Pour | 20lb Block`, `${tag}-MP-004B`, 368),
    lonely: await product(`${tag} Lonely | 6 Pack`, `${tag}-LONE6`, null),
  };
}

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });
const packRow = (page: Page, name: string) =>
  page
    .getByRole("table", { name: "Packs without a kit" })
    .getByRole("row", { name: new RegExp(`^${escapeRegExp(name)}`) });
const kitRow = (page: Page, name: string) =>
  page
    .getByRole("table", { name: "Kits" })
    .getByRole("row", { name: new RegExp(`^${escapeRegExp(name)}`) });
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("an admin creates a kit from one suggestion, and is told which orders it updates", async ({
  page,
}) => {
  const tag = tagged();
  const { fourPack: packProduct } = await catalog(tag);
  // An untouched order with the pack, which the new kit will update.
  const order = await createOrder({ sku: packProduct.sku ?? "", lineName: packProduct.name });
  await db.orderItem.updateMany({
    where: { orderId: order.id },
    data: { productId: packProduct.id },
  });
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/kits");
  await expect(page.getByRole("heading", { name: "Packs without a kit" })).toBeVisible(slowRender);

  const fourPack = `${tag} Gel Base | 4 Pack 8lb Gallons`;
  await expect(packRow(page, fourPack)).toContainText(`4 × ${tag} Gel Base | Gallon`, slowRender);
  await expect(packRow(page, `${tag} Melt & Pour | 3 Pack`)).toContainText(
    `3 × ${tag} Melt & Pour | 20lb Block`,
  );
  await expect(packRow(page, `${tag} Lonely | 6 Pack`)).toContainText("No suggestion");
  // A component is never listed as a pack.
  await expect(packRow(page, `${tag} Gel Base | Gallon`)).toHaveCount(0);

  await page.getByRole("button", { name: `Create a kit for ${fourPack}` }).click();
  const add = page.getByRole("dialog", { name: "Add kit" });
  await expect(add.getByRole("textbox", { name: "Name" })).toHaveValue(fourPack);
  await expect(add.getByLabel(`Quantity of ${tag} Gel Base | Gallon`)).toHaveValue("4");
  await add.getByRole("button", { name: "Save" }).click();

  await expect(toasts(page).getByText(`Kit “${fourPack}” added`)).toHaveText(
    `Kit “${fourPack}” added. 1 untouched order will update; 0 in-progress orders will be marked out of date.`,
  );
  await expect(kitRow(page, fourPack)).toContainText(`4 × ${tag} Gel Base | Gallon`);
  await expect(packRow(page, fourPack)).toHaveCount(0);
});

test("an admin reviews and creates suggested kits at once; one created since is skipped", async ({
  page,
}) => {
  const tag = tagged();
  const { threePack, block } = await catalog(tag);
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/kits");
  const fourPack = `${tag} Gel Base | 4 Pack 8lb Gallons`;
  const blocks = `${tag} Melt & Pour | 3 Pack 20lb Blocks`;
  await expect(packRow(page, blocks)).toBeVisible(slowRender);

  // Someone creates the blocks' kit after the list loaded.
  await db.kit.create({
    data: {
      name: `${tag} blocks by hand`,
      sourceProductId: threePack.id,
      components: { create: [{ productId: block.id, quantity: 3, position: 0 }] },
    },
  });

  await page.getByRole("button", { name: "Create all suggested kits" }).click();
  const review = page.getByRole("dialog", { name: "Create all suggested kits" });
  // Every suggestion starts ticked; packs with no suggestion aren't listed.
  await expect(
    review.getByRole("checkbox", { name: `Create a kit for ${fourPack}` }),
  ).toBeChecked();
  await expect(review.getByRole("checkbox", { name: `Create a kit for ${blocks}` })).toBeChecked();
  await expect(review.getByRole("checkbox", { name: new RegExp(`${tag} Lonely`) })).toHaveCount(0);

  // Only this test's packs: the dev catalog's own stay untouched.
  await review.getByRole("button", { name: "Untick all" }).click();
  await expect(review.getByRole("button", { name: "Create 0 kits" })).toBeDisabled();
  for (const pack of [fourPack, blocks]) {
    // The box is visually hidden behind its styled square: tap the row, as a person would.
    const box = page.getByRole("checkbox", { name: `Create a kit for ${pack}` });
    await review.locator("label", { has: box }).click();
    await expect(box).toBeChecked();
  }
  await review.getByRole("button", { name: "Create 2 kits" }).click();

  await expect(review.getByRole("status")).toHaveText("1 kit created, 1 skipped");
  await expect(review).toContainText(
    `${blocks}: Another active kit already has this source. Archive it or pick another source.`,
  );
  await review.getByRole("button", { name: "Close" }).click();

  await expect(kitRow(page, fourPack)).toContainText(`4 × ${tag} Gel Base | Gallon`);
  await expect(packRow(page, fourPack)).toHaveCount(0);
  await expect(packRow(page, blocks)).toHaveCount(0);
  await expect(packRow(page, `${tag} Lonely | 6 Pack`)).toBeVisible();

  const audit = await db.auditEvent.findMany({
    where: { entityType: "Kit", action: "create", after: { path: ["name"], equals: fourPack } },
  });
  expect(audit.map((a) => (a.after as { bulk?: boolean }).bulk)).toEqual([true]);
});

const rpc = (json: unknown) => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify({ json }),
});

test("the result stays up when creating them leaves no suggestion", async ({ page }) => {
  const tag = tagged();
  await catalog(tag);
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/kits");
  const fourPack = `${tag} Gel Base | 4 Pack 8lb Gallons`;
  await expect(packRow(page, fourPack)).toBeVisible(slowRender);

  await page.getByRole("button", { name: "Create all suggested kits" }).click();
  const review = page.getByRole("dialog", { name: "Create all suggested kits" });
  await review.getByRole("button", { name: "Untick all" }).click();
  const box = page.getByRole("checkbox", { name: `Create a kit for ${fourPack}` });
  await review.locator("label", { has: box }).click();
  // The dev catalog has packs of its own: from here on the list reads as if this was the last one.
  await page.route(/\/rpc\/kits\/suggestions/, (route) => route.fulfill(rpc([])));
  await review.getByRole("button", { name: "Create 1 kit" }).click();

  await expect(review.getByRole("status")).toHaveText("1 kit created, 0 skipped");
  await expect(page.getByText("Every pack has a kit.")).toBeVisible();
  // Still up after the list emptied.
  await expect(review.getByRole("status")).toBeVisible();
  await review.getByRole("button", { name: "Close" }).click();
  await expect(review).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Create all suggested kits" })).toHaveCount(0);
});
