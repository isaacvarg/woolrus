import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";

// Settings → Kits (SPEC-kits "UI", ticket #300): an Admin creates the 4-pack kit and a
// Woolrus-only sample pack, edits, archives and restores. Each test tags its products and kits,
// and removes them afterwards (kits are never deleted in the app; the test cleans up its own).

const db = createDb();
const kitIds: string[] = [];
const productIds: string[] = [];

test.afterAll(async () => {
  const kits = await db.kit.findMany({
    where: { OR: [{ id: { in: kitIds } }, ...tags.map((tag) => ({ name: { contains: tag } }))] },
    select: { id: true },
  });
  await db.kit.deleteMany({ where: { id: { in: kits.map((k) => k.id) } } });
  await db.product.deleteMany({ where: { id: { in: productIds } } });
});

const tags: string[] = [];
const tagged = () => {
  const tag = `E2E${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  return tag;
};

let wooId = 800_000_000 + Math.floor(Math.random() * 100_000_000);
async function product(name: string, sku: string, variations: string[] = []) {
  const row = await db.product.create({
    data: {
      wooProductId: wooId++,
      type: variations.length > 0 ? "variable" : "simple",
      name,
      sku,
      rawPayload: {},
      syncedAt: new Date(),
      variations: {
        create: variations.map((v, i) => ({
          wooVariationId: wooId++,
          name: `${name} - ${v}`,
          sku: `${sku}-${i + 1}`,
          attributes: [{ name: "Scent", option: v }],
          rawPayload: {},
          syncedAt: new Date(),
        })),
      },
    },
  });
  productIds.push(row.id);
  return row;
}

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });
const kitRow = (page: Page, name: string) =>
  page.getByRole("table", { name: "Kits" }).getByRole("row", { name: new RegExp(name) });

test("an admin creates the 4-pack kit, renames, archives and restores it", async ({ page }) => {
  const tag = tagged();
  await product(`${tag} Gel Base | 4 Pack 8lb Gallons`, `${tag}-BASE1548F`);
  await product(`${tag} Gel Base | Gallon`, `${tag}-BASE1548G`);
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/kits");
  await expect(page.getByRole("heading", { name: "Kits", level: 1 })).toBeVisible(slowRender);

  await page.getByRole("button", { name: "Add kit" }).click();
  const add = page.getByRole("dialog", { name: "Add kit" });
  await add.getByRole("searchbox", { name: "Find the source product" }).fill(`${tag}-BASE1548F`);
  await add
    .getByRole("button", { name: `Use ${tag} Gel Base | 4 Pack 8lb Gallons as the source` })
    .click();
  // The pack's name becomes the kit's name until the admin types another.
  await expect(add.getByRole("textbox", { name: "Name" })).toHaveValue(
    `${tag} Gel Base | 4 Pack 8lb Gallons`,
  );
  await add.getByRole("searchbox", { name: "Find a component" }).fill(`${tag}-BASE1548`);
  // The source itself is never offered as a component.
  await expect(
    add.getByRole("button", { name: `Add ${tag} Gel Base | 4 Pack 8lb Gallons` }),
  ).toHaveCount(0);
  await add.getByRole("button", { name: `Add ${tag} Gel Base | Gallon` }).click();
  await add.getByLabel(`Quantity of ${tag} Gel Base | Gallon`).fill("4");
  await add.getByRole("button", { name: "Save" }).click();
  const name = `${tag} Gel Base | 4 Pack 8lb Gallons`;
  await expect(toasts(page).getByText(`Kit “${name}” added`)).toBeVisible();
  await expect(kitRow(page, tag)).toContainText(`${tag}-BASE1548F`);
  await expect(kitRow(page, tag)).toContainText(`4 × ${tag} Gel Base | Gallon`);

  const kit = await db.kit.findFirstOrThrow({ where: { name } });
  kitIds.push(kit.id);
  expect(kit.version).toBe(1);

  await page.getByRole("button", { name: `Edit kit “${name}”` }).click();
  const edit = page.getByRole("dialog", { name: `Edit kit “${name}”` });
  await edit.getByRole("textbox", { name: "Name" }).fill(`${tag} 4-pack`);
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Kit “${tag} 4-pack” saved`)).toBeVisible();
  // A rename leaves the version alone, and bumps the revision the editor checks.
  expect(await db.kit.findUniqueOrThrow({ where: { id: kit.id } })).toMatchObject({
    version: 1,
    revision: 2,
  });

  await page.getByRole("button", { name: `Archive kit “${tag} 4-pack”` }).click();
  await page
    .getByRole("dialog", { name: `Archive kit “${tag} 4-pack”` })
    .getByRole("button", { name: "Archive" })
    .click();
  await expect(toasts(page).getByText(`Kit “${tag} 4-pack” archived`)).toBeVisible();
  await expect(kitRow(page, tag)).toHaveCount(0);
  await page.getByText("Show archived kits").click();
  await expect(kitRow(page, tag)).toContainText("Archived");
  // The list doesn't blank out while the archived kits load: the switch keeps its focus.
  await expect(page.getByRole("switch", { name: "Show archived kits" })).toBeFocused();
  await page.getByRole("button", { name: `Restore kit “${tag} 4-pack”` }).click();
  await expect(toasts(page).getByText(`Kit “${tag} 4-pack” restored`)).toBeVisible();
  await expect(kitRow(page, tag)).not.toContainText("Archived");
});

test("an admin creates a Woolrus-only sample pack with no source", async ({ page }) => {
  const tag = tagged();
  const scents = ["Apple", "Pumpkin", "Cider", "Maple", "Cinnamon"];
  await product(`${tag} Fragrance Sample 4 oz`, `${tag}-FO`, scents);
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/kits");
  await page.getByRole("button", { name: "Add kit" }).click(slowRender);
  const add = page.getByRole("dialog", { name: "Add kit" });
  await add.getByRole("textbox", { name: "Name" }).fill(`${tag} Autumn sample pack`);
  for (const scent of scents) {
    await add
      .getByRole("searchbox", { name: "Find a component" })
      .fill(`${tag} Fragrance Sample 4 oz - ${scent}`);
    await add.getByRole("button", { name: `Add ${tag} Fragrance Sample 4 oz - ${scent}` }).click();
  }
  await add.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Kit “${tag} Autumn sample pack” added`)).toBeVisible();
  await expect(kitRow(page, tag)).toContainText("Woolrus only");
  for (const scent of scents) {
    await expect(kitRow(page, tag)).toContainText(`1 × ${tag} Fragrance Sample 4 oz - ${scent}`);
  }
});

test("a non-admin can't open Settings → Kits", async ({ page }) => {
  await signInAs(page, ["PICKER"]);
  await page.goto("/settings/kits");
  await expect(page.getByRole("alert").filter({ hasText: "permission" })).toBeVisible(slowRender);
});
