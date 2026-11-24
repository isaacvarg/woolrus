import { expect, type Page, test } from "@playwright/test";
import { createDb } from "@woolrus/db";
import en from "@woolrus/i18n/messages/en.json" with { type: "json" };
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { withSettingsLock } from "./support/settings-lock";

// Settings → Zones → Zone rules (SPEC-zones "Placing orders", #234). Rules are global, so tests
// that change them hold the settings lock; each names its rules and zones with its own tag and
// deletes or archives them after.

const db = createDb();
const tags: string[] = [];
const tagged = () => {
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  tags.push(tag);
  return tag;
};
const byTag = () => tags.map((tag) => ({ name: { startsWith: tag } }));

test.afterAll(async () => {
  if (tags.length === 0) return;
  await db.zoneRule.deleteMany({ where: { OR: byTag() } });
  await deleteCreatedOrders();
  await db.zone.updateMany({
    where: { OR: byTag(), archivedAt: null },
    data: { archivedAt: new Date() },
  });
});

// The first visit to a page compiles it in dev, which can take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

const toasts = (page: Page) => page.getByRole("region", { name: "Notifications" });
const ruleRows = (page: Page, tag: string) =>
  page.getByRole("table", { name: "Zone rules" }).getByRole("row", { name: new RegExp(tag) });

async function choose(
  page: Page,
  scope: ReturnType<Page["getByRole"]>,
  field: RegExp,
  option: string,
) {
  await scope.getByRole("button", { name: field }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("an admin adds a zone rule, tests it on the latest orders, reorders and disables it", async ({
  page,
}) => {
  // The tablet and desktop runs take turns on the settings lock, so one waits for the other.
  test.setTimeout(150_000);
  const tag = tagged();
  const sku = `${tag.replace(" ", "-")}-PALLET`;
  const freight = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  // Ordered in the future, so it's among the 20 latest orders whatever else the run creates.
  const future = new Date(Date.now() + 365 * 24 * 3_600_000);
  const pallet = await createOrder({
    customerName: `${tag} pallet`,
    sku,
    quantity: 3,
    orderedAt: future,
  });
  const parcel = await createOrder({
    customerName: `${tag} parcel`,
    quantity: 3,
    orderedAt: future,
  });
  await signInAs(page, ["ADMIN"]);

  await withSettingsLock(async () => {
    try {
      await page.goto("/settings/zones");
      await expect(page.getByRole("table", { name: "Zone rules" })).toBeVisible(slowRender);

      // A rule with two conditions: the pallet SKU and at least 2 units.
      await page.getByRole("button", { name: "Add rule" }).click();
      const add = page.getByRole("dialog", { name: "Add rule" });
      await add.getByRole("textbox", { name: "Name" }).fill(`${tag} Pallets`);
      await choose(page, add, /Sends to/, `${tag} Freight`);
      const first = add.getByRole("group", { name: "Condition 1" });
      await choose(page, first, /Matches on/, "Line item");
      await first.getByRole("textbox", { name: "SKU" }).fill(sku);
      await add.getByRole("button", { name: "Add condition" }).click();
      const second = add.getByRole("group", { name: "Condition 2" });
      await choose(page, second, /Matches on/, "Item quantity");
      await second.getByRole("textbox", { name: /At least/ }).fill("2");
      await add.getByRole("button", { name: "Save" }).click();
      await expect(
        toasts(page).getByText(`Rule “${tag} Pallets” added.`, { exact: false }),
      ).toBeVisible();
      await expect(ruleRows(page, tag)).toContainText(
        `Has a line with SKU ${sku} and 2 units or more`,
      );
      await expect(ruleRows(page, tag)).toContainText(`${tag} Freight`);

      // Test: the pallet order would go to Freight by the rule; the parcel order to the default.
      await page.getByRole("button", { name: "Test rules" }).click();
      const testDialog = page.getByRole("dialog", { name: "Test rules on the latest orders" });
      const testRow = (number: string) => testDialog.getByRole("row", { name: new RegExp(number) });
      await expect(testRow(pallet.number).getByRole("cell")).toHaveText([
        new RegExp(pallet.number),
        "Standard",
        `${tag} Freight`,
        `${tag} Pallets`,
      ]);
      await expect(testRow(parcel.number).getByRole("cell")).toHaveText([
        new RegExp(parcel.number),
        "Standard",
        "Standard",
        "No match (default zone)",
      ]);
      await testDialog.getByRole("button", { name: "Close" }).click();
      // Testing moves nothing.
      expect((await db.order.findUniqueOrThrow({ where: { id: pallet.id } })).zoneId).not.toBe(
        freight.id,
      );

      // A second rule, moved above the first, then disabled.
      const created = await page.request.post("/api/v1/zone-rules", {
        data: {
          idempotencyKey: crypto.randomUUID(),
          name: `${tag} Bulk`,
          zoneId: freight.id,
          conditions: [{ type: "itemQuantity", min: 50 }],
        },
      });
      expect(created.ok()).toBe(true);
      await page.reload();
      await expect(ruleRows(page, tag)).toHaveText([/Pallets/, /Bulk/], slowRender);
      await page.getByRole("button", { name: `Move “${tag} Bulk” up` }).click();
      await expect(ruleRows(page, tag)).toHaveText([/Bulk/, /Pallets/]);

      const toggle = page.getByRole("switch", { name: `Enable “${tag} Bulk”` });
      // React Aria's switch input is visually hidden, so it can't be clicked directly.
      await toggle.focus();
      await page.keyboard.press("Space");
      await expect(toasts(page).getByText(`Rule “${tag} Bulk” disabled.`)).toBeVisible();

      await page.getByRole("button", { name: `Edit rule “${tag} Pallets”` }).click();
      const edit = page.getByRole("dialog", { name: `Edit rule “${tag} Pallets”` });
      await edit.getByRole("button", { name: "Remove condition 2" }).click();
      await edit.getByRole("button", { name: "Save" }).click();
      await expect(edit).toHaveCount(0);
      await expect(ruleRows(page, tag).last()).toContainText(`Has a line with SKU ${sku}`);
      await expect(ruleRows(page, tag).last()).not.toContainText("units or more");

      await page.reload();
      await expect(ruleRows(page, tag)).toHaveText([/Bulk/, /Pallets/], slowRender);
      await expect(page.getByRole("switch", { name: `Enable “${tag} Bulk”` })).not.toBeChecked();

      await page.getByRole("button", { name: `Delete rule “${tag} Bulk”` }).click();
      await page
        .getByRole("dialog", { name: `Delete rule “${tag} Bulk”` })
        .getByRole("button", { name: "Delete" })
        .click();
      await expect(ruleRows(page, tag)).toHaveText([/Pallets/]);
    } finally {
      // Inside the lock: a rule deleted mid-test would make the other run's reorder stale.
      await db.zoneRule.deleteMany({ where: { name: { startsWith: tag } } });
    }
  });
});

test("zone rules are for admins only", async ({ page }) => {
  await signInAs(page, ["PICKER"]);
  const listed = await page.request.get("/api/v1/zone-rules");
  expect(listed.status()).toBe(403);
  await page.goto("/settings/zones");
  // Next's route announcer is an alert too: match ours by its text.
  await expect(page.getByRole("alert").filter({ hasText: en.errors.forbidden })).toBeVisible(
    slowRender,
  );
  await expect(page.getByRole("table", { name: "Zone rules" })).toHaveCount(0);
});
