import { expect, type Page, test } from "@playwright/test";
import type { Role } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { pickWholeLine } from "./support/picking";
import { inZone } from "./support/zones";

test.afterAll(deleteCreatedOrders);

/** Ticks a Pending queue row for Pick together, by tapping its box as a picker would. */
async function tick(page: Page, number: string) {
  const box = page.getByRole("checkbox", { name: `Select #${number}` });
  await page.locator("label", { has: box }).click();
  await expect(box).toBeChecked();
}

/** Opens a fresh Pending order from its queue row, as a picker would. */
async function beginPicking(
  page: Page,
  quantity: number,
  roles: Role[] = ["PICKER"],
  { ownProduct = false } = {},
) {
  const customerName = `E2E ${crypto.randomUUID()}`;
  const order = await createOrder({ customerName, quantity, rushOrderLine: true, ownProduct });
  await signInAs(page, roles);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(customerName);
  await page
    .getByRole("row", { name: new RegExp(order.number) })
    .getByRole("button", { name: "Begin Picking" })
    .click();
  await expect(page).toHaveURL(inZone(`/pick/${order.id}`));
  await expect(page.getByRole("heading", { name: `Pick #${order.number}` })).toBeVisible();
  return order;
}

test("Begin Picking lands on the pick screen; a tap counts one, Pick all fills, − takes one back", async ({
  page,
}) => {
  await beginPicking(page, 3);
  const cards = page.getByTestId("pick-card");
  // The Rush Order line isn't picked by anyone, so it isn't shown.
  await expect(cards).toHaveCount(1);
  const card = cards.first();
  const body = card.getByRole("button", { name: /^E2E item/ });
  await expect(card).toContainText("0 of 3");
  await expect(card.getByTestId("pick-status")).toHaveText(/Not picked/);

  // One tap is one unit, not the whole line (#335).
  await body.click();
  await expect(card).toContainText("1 of 3");
  await expect(card.getByTestId("pick-status")).toHaveText(/Partly picked/);
  await expect(page.getByTestId("pick-progress")).toHaveText("0 of 1 lines picked");

  await card.getByRole("button", { name: "Pick all of E2E item" }).click();
  await expect(card).toContainText("3 of 3");
  await expect(card.getByTestId("pick-status")).toHaveText(/Picked/);
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked");
  // A picked card can't be tapped, so a stray tap can't undo it; − takes one back.
  await expect(body).toBeDisabled();

  // Then reload: what's shown is what the server kept. The change shows before the server has it,
  // so wait for it to save; a reload sooner would cancel the request.
  // By its quantity: Pick all's own save may still be on its way.
  const saved = page.waitForResponse(
    (r) =>
      r.url().includes("/rpc/picking/pickLine") &&
      /"quantity":2\b/.test(r.request().postData() ?? ""),
  );
  await card.getByRole("button", { name: "One fewer E2E item" }).click();
  await expect(card).toContainText("2 of 3");
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(page.getByTestId("pick-card").first()).toContainText("2 of 3");
});

/** Picks the order's only line so it can complete. */
async function pickAll(page: Page) {
  await pickWholeLine(page.getByTestId("pick-card"));
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked");
}

test("Done with a line unpicked shows what's missing; once picked it returns to Pending", async ({
  page,
}) => {
  const order = await beginPicking(page, 1);
  const complete = page.getByRole("button", { name: "Done", exact: true });

  await complete.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "E2E item hasn't been picked." }),
  ).toBeVisible();

  await pickAll(page);
  await complete.click();
  await expect(page).toHaveURL(inZone("/queue/pending"));

  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-status")).toHaveText("Packing");
  // Who picked it, on the order's line (FR-WF-04).
  // Who picked it, as an avatar whose popover names them (#316).
  await page
    .getByRole("table", { name: "Items" })
    .getByRole("button", { name: "Who worked on E2E item" })
    .click();
  await expect(page.getByRole("dialog", { name: "Who worked on E2E item" })).toContainText(
    "E2E PICKER",
  );
});

test("Done, next order begins and opens the next Pending order", async ({ page }) => {
  const order = await beginPicking(page, 1);
  // Above anything else in the shared dev queue, so it's what comes next (or the other project's twin).
  await createOrder({ priority: 2_000_000_000, orderedAt: new Date(2000, 0, 1) });
  // A picker who can't pack isn't offered packing it.
  await expect(page.getByRole("button", { name: "Done, open in Packing" })).toHaveCount(0);

  await pickAll(page);
  await page.getByRole("button", { name: "Done, next order" }).click();

  await expect(page).not.toHaveURL(inZone(`/pick/${order.id}`));
  await expect(page).toHaveURL(/\/pick\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name: /^Pick #/ })).toBeVisible();
  // It's in Picking and claimed by this picker: the cards are live, no banner.
  await expect(page.getByTestId("pick-card").first().getByRole("button").first()).toBeEnabled();
  await expect(page.getByRole("button", { name: "Done, next order" })).toBeVisible();

  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-status")).toHaveText("Packing");
});

test("Done, open in Packing claims the order for the picker in Packing", async ({ page }) => {
  const order = await beginPicking(page, 1, ["PICKER", "PACKER"]);

  await pickAll(page);
  await page.getByRole("button", { name: "Done, open in Packing" }).click();

  // The pack screen, claimed for the picker; the order page agrees.
  await expect(page).toHaveURL(inZone(`/pack/${order.id}`));
  await expect(page.getByRole("heading", { name: `Pack #${order.number}` })).toBeVisible();
  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-status")).toHaveText("Packing");
  await expect(page.getByTestId("claim-chip")).toContainText("Claimed by E2E PICKER+PACKER");
});

/** Types `code` the way an HID scanner does: a fast burst of keys, then Enter. */
async function scanCode(page: Page, code: string) {
  await page.keyboard.type(code, { delay: 5 });
  await page.keyboard.press("Enter");
}

test("a scan counts one unit on its card; a wrong scan shows red and changes nothing", async ({
  page,
}) => {
  await beginPicking(page, 2);
  const card = page.getByTestId("pick-card").first();
  const banner = page.getByTestId("scan-banner");

  // Matched by the line's SKU, whatever the case.
  await scanCode(page, "e2e-sku");
  await expect(banner).toHaveAttribute("data-ok", "true");
  await expect(banner).toHaveText(/E2E item: 1 of 2/);
  await expect(card).toContainText("1 of 2");
  await expect(card).toHaveAttribute("data-flash", "true");

  await scanCode(page, "NOT-A-CODE-1");
  await expect(banner).toHaveAttribute("data-ok", "false");
  await expect(banner).toHaveText(/Woolrus doesn't know that code/);
  await expect(card).toContainText("1 of 2");

  await scanCode(page, "E2E-SKU");
  await expect(card).toContainText("2 of 2");
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked");

  await scanCode(page, "E2E-SKU");
  await expect(banner).toHaveText(/E2E item is already picked/);

  // What's shown is what the server kept: the refused scans added nothing.
  await page.reload();
  await expect(page.getByTestId("pick-card").first()).toContainText("2 of 2");
});

test("an Admin links an unknown code to the line's product, and the next scan counts", async ({
  page,
}) => {
  await beginPicking(page, 2, ["ADMIN"], { ownProduct: true });
  const card = page.getByTestId("pick-card").first();
  const banner = page.getByTestId("scan-banner");
  const code = `E2E-${crypto.randomUUID().slice(0, 8)}`;

  await scanCode(page, code);
  await expect(banner).toHaveText(/Woolrus doesn't know that code/);
  await banner.getByRole("button", { name: "Link this code to E2E item" }).click();
  await expect(banner).toHaveAttribute("data-ok", "true");
  await expect(banner).toHaveText(new RegExp(`${code} is now the barcode of E2E item`));
  await expect(card).toContainText("0 of 2");

  await scanCode(page, code);
  await expect(banner).toHaveText(/E2E item: 1 of 2/);
  await expect(card).toContainText("1 of 2");
});

test("a picker isn't offered linking and can't link through the API", async ({ page }) => {
  const order = await beginPicking(page, 1, ["PICKER"], { ownProduct: true });
  const banner = page.getByTestId("scan-banner");

  await scanCode(page, "NOT-A-CODE-2");
  await expect(banner).toHaveText(/Woolrus doesn't know that code/);
  await expect(banner.getByRole("button")).toHaveCount(0);

  const { lines } = await (await page.request.get(`/api/v1/orders/${order.id}`)).json();
  const line = lines.find((l: { name: string }) => l.name === "E2E item");
  const response = await page.request.post(`/api/v1/order-items/${line.id}/link-barcode`, {
    data: { code: "NOT-A-CODE-2" },
  });
  expect(response.status()).toBe(403);
});

test("the cards are locked for someone who doesn't hold the claim", async ({ page, browser }) => {
  const order = await beginPicking(page, 1);
  const other = await browser.newContext();
  try {
    const watcher = await other.newPage();
    await signInAs(watcher, ["PICKER"]);
    await watcher.goto(`/pick/${order.id}`);
    await expect(
      watcher.getByText("E2E PICKER is picking this order.", { exact: false }),
    ).toBeVisible();
    await expect(watcher.getByTestId("pick-card").getByRole("button").first()).toBeDisabled();
  } finally {
    await other.close();
  }
});

test("Out of Stock blocks completion with the message; substituting unblocks it", async ({
  page,
}) => {
  const order = await beginPicking(page, 2);
  const card = page.getByTestId("pick-card").first();
  const complete = page.getByRole("button", { name: "Done", exact: true });

  await card.getByRole("button", { name: "More for E2E item" }).click();
  await page.getByRole("menuitem", { name: "Out of Stock" }).click();
  const outOfStock = page.getByRole("dialog", { name: "E2E item is out of stock" });
  await outOfStock.getByRole("textbox", { name: "How many did you find?" }).fill("1");
  await outOfStock.getByRole("textbox", { name: "Note" }).fill("Only one on the shelf");
  await outOfStock.getByRole("button", { name: "Mark Out of Stock" }).click();
  await expect(outOfStock).toBeHidden();
  await expect(card).toContainText("1 of 2");
  await expect(card.getByTestId("pick-status")).toHaveText(/Out of stock/);

  await complete.click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "E2E item is out of stock. Void it or pick a substitute first." }),
  ).toBeVisible();

  await card.getByRole("button", { name: "More for E2E item" }).click();
  await page.getByRole("menuitem", { name: "Substituted" }).click();
  const swap = page.getByRole("dialog", { name: "Substitute E2E item" });
  await swap.getByRole("textbox", { name: "What went in instead" }).fill("One 16 oz jar");
  await swap.getByRole("button", { name: "Mark Substituted" }).click();
  await expect(swap).toBeHidden();
  await expect(card.getByTestId("pick-status")).toHaveText(/Substituted/);
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked");

  await complete.click();
  await expect(page).toHaveURL(inZone("/queue/pending"));
  await page.goto(`/orders/${order.id}`);
  await expect(page.getByTestId("order-status")).toHaveText("Packing");
  await expect(page.getByRole("table", { name: "Items" })).toContainText("One 16 oz jar");
});

test("Pick together starts a batch from three Pending orders; My picks keeps it after a reload", async ({
  page,
}) => {
  const tag = `E2E batch ${crypto.randomUUID()}`;
  const orders = [];
  for (const [index, name] of ["A", "B", "C"].entries()) {
    // Oldest first, so the slots follow creation order.
    orders.push(
      await createOrder({
        customerName: `${tag} ${name}`,
        orderedAt: new Date(Date.now() - (10 - index) * 60_000),
      }),
    );
  }
  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  await expect(page.getByRole("row", { name: new RegExp(tag) })).toHaveCount(3);

  const pickTogether = page.getByRole("button", { name: /^Pick together/ });
  await expect(pickTogether).toBeDisabled();
  for (const order of orders) {
    await tick(page, order.number);
  }
  await expect(pickTogether).toHaveText("Pick together (3)");
  await pickTogether.click();

  await expect(page).toHaveURL(/\/pick\/batch\/[0-9a-f-]+$/);
  await expect(page.getByRole("heading", { name: /^Batch \d+$/ })).toBeVisible();
  for (const [index, order] of orders.entries()) {
    const slot = page.getByTestId(`slot-${index + 1}`);
    await expect(slot).toContainText(`#${order.number}`);
    await expect(slot).toContainText("Picking");
  }

  await page.goto("/pick");
  await page.reload();
  await expect(page.getByRole("heading", { name: "My picks" })).toBeVisible();
  for (const order of orders) {
    await expect(page.getByRole("table", { name: "Slots" })).toContainText(`#${order.number}`);
  }
  await page.getByRole("link", { name: "Open batch" }).click();
  await expect(page).toHaveURL(/\/pick\/batch\//);
});

test("Pick together moves none and says which order someone else took", async ({
  page,
  browser,
}) => {
  const tag = `E2E batch ${crypto.randomUUID()}`;
  const free = await createOrder({ customerName: `${tag} free` });
  const taken = await createOrder({ customerName: `${tag} taken` });
  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  for (const order of [free, taken]) {
    await tick(page, order.number);
  }

  // Another picker begins one of them before this one taps Pick together.
  const other = await browser.newContext();
  try {
    const rival = await other.newPage();
    await signInAs(rival, ["PICKER"]);
    await rival.goto("/queue/pending");
    await rival.getByRole("searchbox", { name: "Search orders" }).fill(`${tag} taken`);
    await rival
      .getByRole("row", { name: new RegExp(taken.number) })
      .getByRole("button", { name: "Begin Picking" })
      .click();
    await expect(rival).toHaveURL(inZone(`/pick/${taken.id}`));
  } finally {
    await other.close();
  }

  await page.getByRole("button", { name: "Pick together (2)" }).click();
  const panel = page.getByRole("alert").filter({ hasText: "so none were" });
  await expect(panel).toContainText(`#${taken.number}: E2E PICKER is working on this order.`);
  await expect(page).toHaveURL(inZone("/queue/pending"));
  await expect(
    page.getByRole("row", { name: new RegExp(free.number) }).getByRole("button", {
      name: "Begin Picking",
    }),
  ).toBeVisible();
});

test("the batch list picks lines from chips; a takeover elsewhere drops the order live", async ({
  page,
  browser,
}) => {
  const tag = `E2E batch ${crypto.randomUUID()}`;
  const orders = [];
  for (const [index, name] of ["A", "B", "C"].entries()) {
    // Same SKU on every order: one card with three chips. Oldest first, so slots follow creation.
    orders.push(
      await createOrder({
        customerName: `${tag} ${name}`,
        orderedAt: new Date(Date.now() - (10 - index) * 60_000),
      }),
    );
  }
  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  for (const order of orders) {
    await tick(page, order.number);
  }
  await page.getByRole("button", { name: "Pick together (3)" }).click();
  await expect(page).toHaveURL(/\/pick\/batch\/[0-9a-f-]+$/);

  const groups = page.getByTestId("batch-group");
  await expect(groups).toHaveCount(1);
  const group = groups.first();
  await expect(group.getByRole("heading", { name: "E2E item" })).toBeVisible();
  await expect(group.getByTestId("group-left")).toHaveText("6 of 6 left");

  // Tap slot 1's chip: one unit per tap, then it's picked and can't be tapped again.
  const slot1 = group.getByRole("button", { name: /^Slot 1, order/ });
  await slot1.click();
  await expect(page.getByTestId("chip-1")).toContainText("1 of 2");
  await expect(group.getByTestId("group-left")).toHaveText("5 of 6 left");
  await slot1.click();
  await expect(page.getByTestId("chip-1")).toHaveAttribute("data-status", "PICKED");
  await expect(group.getByTestId("group-left")).toHaveText("4 of 6 left");
  await expect(slot1).toBeDisabled();

  // Slot 2 through the chip menu: one of its two.
  await page.getByTestId("chip-2").getByRole("button", { name: "More for E2E item" }).click();
  await page.getByRole("menuitem", { name: "Quantity" }).click();
  const dialog = page.getByRole("dialog", { name: "How many E2E item?" });
  await dialog.getByRole("textbox", { name: "Picked so far" }).fill("1");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("chip-2")).toContainText("1 of 2");
  await expect(group.getByTestId("group-left")).toHaveText("3 of 6 left");

  await page.reload();
  await expect(page.getByTestId("chip-1")).toHaveAttribute("data-status", "PICKED");
  await expect(page.getByTestId("chip-2")).toContainText("1 of 2");

  // Someone else takes slot 3's order over: it leaves the list without a reload here.
  const taken = orders[2] as (typeof orders)[number];
  const other = await (await browser.newContext()).newPage();
  try {
    await signInAs(other, ["PICKER", "PACKER"]);
    await other.goto(`/orders/${taken.id}`);
    await other.getByRole("button", { name: "Take over" }).click();
    await other
      .getByRole("dialog", { name: "Take over this order?" })
      .getByRole("button", { name: "Take over" })
      .click();
    await expect(other.getByTestId("claim-chip")).toContainText("Claimed by E2E PICKER+PACKER");
  } finally {
    await other.context().close();
  }
  await expect(page.getByTestId("chip-3")).toHaveCount(0);
  await expect(group.getByTestId("group-left")).toHaveText("1 of 4 left");
  await expect(page.getByTestId("slot-3")).toContainText("Left: E2E PICKER+PACKER took it over");
});

test("voiding the missing units from the Out of Stock banner lets the picker finish", async ({
  page,
}) => {
  await beginPicking(page, 2);
  const card = page.getByTestId("pick-card").first();

  await card.getByRole("button", { name: "More for E2E item" }).click();
  await page.getByRole("menuitem", { name: "Out of Stock" }).click();
  const outOfStock = page.getByRole("dialog", { name: "E2E item is out of stock" });
  await outOfStock.getByRole("textbox", { name: "How many did you find?" }).fill("1");
  await outOfStock.getByRole("textbox", { name: "Note" }).fill("Only one on the shelf");
  await outOfStock.getByRole("button", { name: "Mark Out of Stock" }).click();
  await expect(card.getByTestId("pick-status")).toHaveText(/Out of stock/);

  await page.getByTestId("oos-banner").getByRole("button", { name: "Void E2E item" }).click();
  const dialog = page.getByRole("dialog", { name: "Void E2E item" });
  await dialog.getByRole("textbox", { name: "How many to void" }).fill("1");
  await dialog.getByRole("radio", { name: "Out of stock" }).click();
  await dialog.getByRole("button", { name: "Void", exact: true }).click();
  await expect(dialog).toBeHidden();

  // One unit left to pick, and it was found: the line is Picked and the banner is gone.
  await expect(card).toContainText("1 of 1");
  await expect(card.getByTestId("pick-status")).toHaveText(/Picked/);
  await expect(page.getByTestId("oos-banner")).toHaveCount(0);
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked");

  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page).toHaveURL(inZone("/queue/pending"));
});
