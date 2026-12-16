import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { addSkuCondition, deleteInsertRules, insertsTag, onlyWithSku } from "./support/inserts";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// Settings → Inserts (SPEC-inserts "UI", ticket #324): an Admin creates the Autumn samples rule for
// a Woolrus-only kit and a first-order flyer, reorders them, edits, archives and restores. Each test
// tags its products, kits and rules and removes them afterwards (never deleted in the app). Saving
// says how many open orders the rule will be decided on (ticket #327). Every rule also needs a line
// with the test's own SKU, so none reaches the orders other specs import meanwhile.

const db = createDb();
const tags: string[] = [];
const tagged = () => {
  const scope = insertsTag();
  tags.push(scope.tag);
  return scope;
};
const productIds: string[] = [];

test.afterAll(async () => {
  const named = tags.map((tag) => ({ name: { contains: tag } }));
  await deleteCreatedOrders();
  if (named.length === 0) return;
  await deleteInsertRules({ tags: tags.splice(0) });
  await db.kit.deleteMany({ where: { OR: named } });
  await db.product.deleteMany({ where: { id: { in: productIds } } });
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

/** A Woolrus-only kit of five 4 oz samples (SPEC-inserts user story 1). */
async function autumnPack(tag: string) {
  const samples = [];
  for (const scent of ["Apple", "Pumpkin", "Cider", "Maple", "Cinnamon"]) {
    samples.push(await product(`${tag} ${scent} 4 oz`, `${tag}-${scent}`));
  }
  return db.kit.create({
    data: {
      name: `${tag} Autumn sample pack`,
      components: {
        create: samples.map((s, position) => ({ productId: s.id, quantity: 1, position })),
      },
    },
  });
}

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });
const rulesList = (page: Page) => page.getByRole("grid", { name: "Insert rules" });
const ruleRow = (page: Page, name: string) =>
  rulesList(page).getByRole("row", { name: new RegExp(name) });

test("an admin creates the Autumn samples rule for a Woolrus-only kit", async ({ page }) => {
  const { tag, sku } = tagged();
  const kit = await autumnPack(tag);
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/inserts");
  await expect(page.getByRole("heading", { name: "Inserts", level: 1 })).toBeVisible(slowRender);

  await page.getByRole("button", { name: "Add insert rule" }).click();
  const add = page.getByRole("dialog", { name: "Add insert rule" });
  await add.getByRole("textbox", { name: "Name" }).fill(`${tag} Autumn samples`);
  // What: the kit.
  // Opened by keyboard: with a mouse, a list long enough to cover its button picks the kit under it.
  await add.getByRole("button", { name: /Kit/ }).press("Enter");
  await page.getByRole("option", { name: `${tag} Autumn sample pack` }).click();
  // Which: only this test's orders, rather than every order.
  await addSkuCondition(page, add, 1, sku);
  // When: Sept 22 to Nov 30, both days included.
  await add.getByLabel("First day").fill("2026-09-22");
  await add.getByLabel("Last day").fill("2026-11-30");
  await expect(add.getByRole("textbox", { name: "Customs value per unit ($)" })).toHaveValue(
    "$1.00",
  );
  await add.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Insert rule “${tag} Autumn samples” added`)).toBeVisible();

  const row = ruleRow(page, `${tag} Autumn samples`);
  await expect(row).toContainText(`1 × ${tag} Autumn sample pack`);
  await expect(row).toContainText(`Has a line with SKU ${sku}`);
  await expect(row).toContainText("Sep 22, 2026 to Nov 30, 2026");
  await expect(row).toContainText("Every matching order");
  await expect(row).toContainText("No limit");

  const rule = await db.insertRule.findFirstOrThrow({ where: { name: `${tag} Autumn samples` } });
  expect(rule).toMatchObject({
    kitId: kit.id,
    productId: null,
    quantity: 1,
    customsValueCents: 100,
    enabled: true,
    conditions: onlyWithSku(sku),
  });
  // Stored as instants: the start of the first day and the end of the last, in the browser's zone.
  expect(rule.endsAt?.getTime()).toBeGreaterThan(rule.startsAt?.getTime() ?? 0);
});

test("an admin adds a first-order flyer, reorders, edits, archives and restores", async ({
  page,
}) => {
  const { tag, sku } = tagged();
  await autumnPack(tag);
  const flyer = await product(`${tag} Welcome flyer`, `${tag}-FLYER`);
  const autumn = await db.insertRule.create({
    data: {
      name: `${tag} Autumn samples`,
      kitId: (await db.kit.findFirstOrThrow({ where: { name: { contains: tag } } })).id,
      position: 1_000_000,
      conditions: onlyWithSku(sku),
    },
  });
  // An untouched open order the new rule will be decided on.
  await createOrder();
  await signInAs(page, ["ADMIN"]);
  await page.goto("/settings/inserts");
  await page.getByRole("button", { name: "Add insert rule" }).click(slowRender);
  const add = page.getByRole("dialog", { name: "Add insert rule" });
  await add.getByRole("textbox", { name: "Name" }).fill(`${tag} Welcome flyer`);
  // React Aria keeps the input itself hidden: the label takes the tap.
  await add.getByText("A product", { exact: true }).click();
  await add.getByRole("searchbox", { name: "Find a product or variation" }).fill(`${tag}-FLYER`);
  await add.getByRole("button", { name: `Add ${tag} Welcome flyer` }).click();
  await add.getByRole("button", { name: "Add condition" }).click();
  await add
    .getByRole("group", { name: "Condition 1" })
    .getByRole("button", { name: /Matches on/ })
    .click();
  await page.getByRole("option", { name: "Zone" }).click();
  await add.getByText("Not freight", { exact: true }).click();
  await addSkuCondition(page, add, 2, sku);
  await add.locator("label", { hasText: "First orders only" }).click();
  await add.locator("label", { hasText: "Don't combine with other inserts" }).click();
  await add.getByRole("textbox", { name: "At most in all" }).fill("500");
  await add.getByRole("button", { name: "Save" }).click();
  await expect(
    toasts(page).getByText(
      new RegExp(`Insert rule “${tag} Welcome flyer” added\\. Applies to \\d+ open orders? now\\.`),
    ),
  ).toBeVisible();

  const flyerRow = ruleRow(page, `${tag} Welcome flyer`);
  await expect(flyerRow).toContainText(
    `Not freight and Has a line with SKU ${sku} and first orders only`,
  );
  await expect(flyerRow).toContainText("at most 500 in all");
  await expect(flyerRow).toContainText("Don't combine");
  const saved = await db.insertRule.findFirstOrThrow({ where: { name: `${tag} Welcome flyer` } });
  expect(saved).toMatchObject({
    productId: flyer.id,
    firstOrderOnly: true,
    exclusive: true,
    maxTotal: 500,
    conditions: [{ type: "zone", freightMode: false, not: false }, ...onlyWithSku(sku)],
  });
  expect(saved.position).toBeGreaterThan(autumn.position);

  // Drag the flyer above the Autumn rule with the keyboard (React Aria's drag and drop): from the
  // row to its handle, start, step up to the drop spot just before Autumn, drop. Other tests' rules
  // may sit between the two, and before Autumn: "Insert before …" or "Insert between … and …".
  await flyerRow.click({ position: { x: 70, y: 16 } });
  await page.keyboard.press("ArrowRight");
  await expect(flyerRow.getByRole("button", { name: `Move “${tag} Welcome flyer”` })).toBeFocused();
  await page.keyboard.press("Enter");
  const beforeAutumn = new RegExp(`(before|and) ${tag} Autumn samples$`);
  const target = page.locator(":focus");
  for (let step = 0; step < 50; step += 1) {
    await page.keyboard.press("ArrowUp");
    const there = await expect(target)
      .toHaveAccessibleName(beforeAutumn, { timeout: 250 })
      .then(
        () => true,
        () => false,
      );
    if (there) break;
  }
  await expect(target).toHaveAccessibleName(beforeAutumn);
  await page.keyboard.press("Enter");
  await expect(toasts(page).getByText("Order saved")).toBeVisible();
  const names = () =>
    rulesList(page)
      .getByRole("row")
      .evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("aria-label") ?? row.textContent ?? ""),
      );
  await expect
    .poll(async () => {
      const listed = (await names()).filter((name) => name.includes(tag));
      return listed.map((name) => name.replace(`${tag} `, ""));
    })
    .toEqual(["Welcome flyer", "Autumn samples"]);
  await expect
    .poll(async () => {
      const [a, f] = await Promise.all([
        db.insertRule.findUniqueOrThrow({ where: { id: autumn.id } }),
        db.insertRule.findUniqueOrThrow({ where: { id: saved.id } }),
      ]);
      return f.position < a.position;
    })
    .toBe(true);

  // Edit: 10 % of orders. The editor reopens with what was saved.
  await page.getByRole("button", { name: `Edit insert rule “${tag} Welcome flyer”` }).click();
  const edit = page.getByRole("dialog", { name: `Edit insert rule “${tag} Welcome flyer”` });
  await expect(edit.getByRole("radio", { name: "Not freight" })).toBeChecked();
  await edit.getByRole("textbox", { name: "Chance (%)" }).fill("10");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(toasts(page).getByText(`Insert rule “${tag} Welcome flyer” saved`)).toBeVisible();
  await expect(flyerRow).toContainText("10% of matching orders");

  // Archive, find it behind the toggle, restore.
  await page.getByRole("button", { name: `Archive insert rule “${tag} Welcome flyer”` }).click();
  await page
    .getByRole("dialog", { name: `Archive insert rule “${tag} Welcome flyer”` })
    .getByRole("button", { name: "Archive" })
    .click();
  await expect(toasts(page).getByText(`Insert rule “${tag} Welcome flyer” archived`)).toBeVisible();
  await expect(flyerRow).toHaveCount(0);
  await page.getByText("Show archived rules").click();
  const archived = page.getByRole("list", { name: "Archived rules" });
  await expect(archived).toContainText(`${tag} Welcome flyer`);
  await page.getByRole("button", { name: `Restore insert rule “${tag} Welcome flyer”` }).click();
  await expect(toasts(page).getByText(`Insert rule “${tag} Welcome flyer” restored`)).toBeVisible();
  await expect(flyerRow).toBeVisible();
});

test("a non-admin can't open Settings → Inserts", async ({ page }) => {
  await signInAs(page, ["PICKER"]);
  await page.goto("/settings/inserts");
  await expect(page.getByRole("alert").filter({ hasText: "permission" })).toBeVisible(slowRender);
});
