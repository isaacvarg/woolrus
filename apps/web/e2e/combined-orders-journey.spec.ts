import { type Browser, devices, expect, type Page, test } from "@playwright/test";
import { createStoreAdapter, pushToWoo, syncOrders } from "@woolrus/core";
import { createDb, type Order } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import { pickWholeLine } from "./support/picking";
import { rateWithDemo, runDemoPurchase } from "./support/qa";
import { withSettingsLock } from "./support/settings-lock";
import { createStoreOrder, deleteStoreOrder } from "./support/woo";
import { inZone } from "./support/zones";

// SPEC-combined-orders, the journey end to end (#273): an Admin combines two orders to one address
// from Combine suggestions; on a tablet a picker picks both on one screen and a packer packs them
// into one box; QA buys one label, a shipper ships it, and both orders are Completed with the same
// tracking.
//
// With the dev stack (`pnpm stack:up`, E2E_DEV_STACK=1) the two orders are real dev-store orders,
// imported by store-sync, and each one's Woo push is checked as in the go-live journey. Without it
// (CI) they are made in the database and the journey stops at Completed. The jobs a worker would run
// (rates.fetch, labels.purchase, woo.push) are run in this process against the fakes.

const db = createDb();
const devStack = Boolean(process.env.E2E_DEV_STACK);
const store = createStoreAdapter({
  url: process.env.WOO_URL ?? "http://localhost:8090",
  consumerKey: process.env.WOO_CONSUMER_KEY ?? "",
  consumerSecret: process.env.WOO_CONSUMER_SECRET ?? "",
});

// The first visit to a page, and the first call of each procedure, compiles it in dev.
const slowRender = { timeout: 30_000 };

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Two orders to one address nothing else ships to: from the dev store, or made in the database. */
async function twoOrdersToOneAddress(): Promise<{
  orders: [Order, Order];
  storeOrderIds: number[];
}> {
  if (devStack) {
    const lastName = `Combine ${crypto.randomUUID().slice(0, 8)}`;
    const first = await createStoreOrder(lastName);
    const second = await createStoreOrder(lastName);
    const imported = await syncOrders(db, store, {
      type: "ORDERS_WEBHOOK",
      orderIds: [first.id, second.id],
    });
    expect(imported).toMatchObject({ status: "SUCCEEDED" });
    const orders = await Promise.all(
      [first, second].map((o) => db.order.findUniqueOrThrow({ where: { wooOrderId: o.id } })),
    );
    return { orders: orders as [Order, Order], storeOrderIds: [first.id, second.id] };
  }
  const customerName = `E2E combine journey ${crypto.randomUUID()}`;
  const street = `${Math.floor(Math.random() * 1_000_000)} Journey Rd`;
  const first = await createOrder({
    customerName,
    street,
    quantity: 1,
    ownProduct: true,
    orderedAt: new Date(Date.now() - 60 * 60_000),
  });
  const second = await createOrder({ customerName, street, quantity: 1 });
  // Both ordered the same product, as the two store orders do.
  const { productId } = await db.orderItem.findFirstOrThrow({ where: { orderId: first.id } });
  await db.orderItem.updateMany({ where: { orderId: second.id }, data: { productId } });
  const orders = await Promise.all(
    [first, second].map((o) => db.order.findUniqueOrThrow({ where: { id: o.id } })),
  );
  return { orders: orders as [Order, Order], storeOrderIds: [] };
}

/** A page in a new browser context the size of the floor's tablets. */
async function tabletPage(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const context = await browser.newContext({ ...devices["Galaxy Tab S9"], baseURL });
  return context.newPage();
}

test.afterAll(async () => {
  await deleteCreatedOrders();
});

test("combine from suggestions, pick and pack on a tablet, one label, ship, both Completed", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "the journey moves to a tablet itself");
  test.setTimeout(300_000);
  // A timeout names no step, so progress goes to the log: the last line says where it stopped.
  const progress = (step: string) => console.log(`combined journey: ${step}`);

  const settings = await db.settings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  const { orders, storeOrderIds } = await twoOrdersToOneAddress();
  const ids = orders.map((o) => o.id);
  let tablet: Page | undefined;
  let rated: { cleanup(): Promise<void> } | undefined;
  try {
    await withSettingsLock(async () => {
      try {
        // Tracking off: each member's Woo order gets the tracking number as a customer note.
        await db.settings.update({ where: { id: 1 }, data: { wooTrackingEnabled: false } });

        // 1. Combine suggestions (desktop, Admin): the pair is suggested and combined.
        await signInAs(page, ["ADMIN"]);
        await page.goto("/orders/combine");
        const [a, b] = orders.map((o) => escapeRegExp(o.number));
        const card = page.getByRole("article", {
          name: new RegExp(`^Combine #(${a}|${b}) and #(${a}|${b})$`),
        });
        await expect(card).toBeVisible(slowRender);
        await card.getByRole("button", { name: "Combine" }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByRole("textbox", { name: "Reason" })).toHaveValue("Same address");
        await dialog.getByRole("button", { name: "Combine" }).click();
        await expect(card).toBeHidden(slowRender);
        progress("combined");

        const { group } = await db.order.findUniqueOrThrow({
          where: { id: orders[0].id },
          select: { group: { select: { id: true, leadOrderId: true } } },
        });
        if (!group) throw new Error("the orders weren't combined");
        const lead = orders.find((o) => o.id === group.leadOrderId) as Order;
        const member = orders.find((o) => o.id !== group.leadOrderId) as Order;
        expect(await db.order.count({ where: { id: { in: ids }, groupId: group.id } })).toBe(2);
        for (const [order, other] of [
          [lead, member],
          [member, lead],
        ] as const) {
          await page.goto(`/orders/${order.id}`);
          await expect(page.getByTestId("ships-with")).toContainText(
            `Ships with #${other.number}.`,
            slowRender,
          );
        }
        const { name } = await db.orderItem.findFirstOrThrow({ where: { orderId: lead.id } });
        const product = escapeRegExp(name);

        // 2. Pick (tablet): one Pending row with the Combined badge, both orders on one screen.
        tablet = await tabletPage(browser, baseURL);
        await signInAs(tablet, ["PICKER"]);
        await tablet.goto("/queue/pending");
        await tablet.getByRole("searchbox", { name: "Search orders" }).fill(lead.number);
        const rows = tablet.getByRole("row").filter({ hasText: `#${lead.number}` });
        await expect(rows).toHaveCount(1, slowRender);
        await expect(rows.getByTestId("combined-badge")).toContainText(/Combined\s*×2/);
        await rows.getByRole("button", { name: "Begin Picking" }).click();
        await expect(tablet).toHaveURL(inZone(`/pick/${lead.id}`), slowRender);
        const pick = tablet.getByTestId("pick-card");
        await expect(pick).toHaveCount(1, slowRender);
        await expect(pick.getByTestId("order-chip")).toHaveText([
          new RegExp(`#${escapeRegExp(lead.number)}`),
          new RegExp(`#${escapeRegExp(member.number)}`),
        ]);
        await pickWholeLine(pick);
        await expect(tablet.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked");
        await tablet.getByRole("button", { name: "Done", exact: true }).click();
        await expect(tablet).toHaveURL(inZone("/queue/pending"), slowRender);
        for (const id of ids) {
          expect((await db.order.findUniqueOrThrow({ where: { id } })).status).toBe("PACKING");
        }
        progress("picked");

        // 3. Pack (tablet): both orders' units into one box on the lead.
        await tablet.context().clearCookies();
        await signInAs(tablet, ["PACKER"]);
        await tablet.goto("/queue/packing");
        await tablet.getByRole("searchbox", { name: "Search orders" }).fill(lead.number);
        await tablet
          .getByRole("row", { name: new RegExp(`#${escapeRegExp(lead.number)}`) })
          .getByRole("button", { name: "Start packing" })
          .click(slowRender);
        await expect(tablet).toHaveURL(inZone(`/pack/${lead.id}`), slowRender);
        const item = tablet.getByTestId("pack-item");
        await expect(item).toHaveCount(1, slowRender);
        await expect(item.getByTestId("order-chip")).toHaveText([
          `#${lead.number} ×1`,
          `#${member.number} ×1`,
        ]);
        await tablet.getByRole("button", { name: "Add package" }).click();
        const boxes = tablet.getByRole("dialog", { name: "Choose a box" });
        await boxes.getByLabel("Length").fill("12");
        await boxes.getByLabel("Width").fill("9");
        await boxes.getByLabel("Height").fill("4");
        await boxes.getByRole("button", { name: "Use this size" }).click();
        await expect(boxes).toBeHidden();
        const put = item.getByRole("button", {
          name: new RegExp(`^Put one ${product} in the selected package$`),
        });
        await put.click();
        await expect(item.getByTestId("pack-left")).toHaveText("1 left");
        await put.click();
        await expect(tablet.getByTestId("pack-all-packed")).toBeVisible();
        const box = tablet.getByTestId("pack-package");
        await expect(box).toHaveCount(1);
        await expect(box.getByTestId("order-chip")).toHaveText([
          `#${lead.number}`,
          `#${member.number}`,
        ]);
        await box.getByLabel("lb", { exact: true }).fill("1");
        await box.getByLabel("oz", { exact: true }).fill("0");
        await box.getByRole("button", { name: "Save weight" }).click();
        await expect(box.getByTestId("pack-weight")).toHaveText("1 lb");
        await tablet.getByRole("button", { name: "Done", exact: true }).click();
        await expect(tablet).toHaveURL(inZone("/queue/packing"), slowRender);
        for (const id of ids) {
          expect((await db.order.findUniqueOrThrow({ where: { id } })).status).toBe("QA");
        }
        expect(await db.package.count({ where: { orderId: lead.id, discardedAt: null } })).toBe(1);
        expect(await db.package.count({ where: { orderId: member.id } })).toBe(0);
        progress("packed");

        // 4. QA (desktop): the rates job's work, then verify both orders' units and buy one label.
        rated = await rateWithDemo(lead.id);
        // Leave the last screen first: signed out, its refetch would redirect to sign-in and abort
        // the next goto.
        await page.goto("about:blank");
        await page.context().clearCookies();
        const qa = await signInAs(page, ["QA"]);
        await page.goto("/queue/qa");
        await page.getByRole("searchbox", { name: "Search orders" }).fill(lead.number);
        await page
          .getByRole("row", { name: new RegExp(`#${escapeRegExp(lead.number)}`) })
          .getByRole("button", { name: "Start QA" })
          .click(slowRender);
        await expect(page).toHaveURL(inZone(`/qa/${lead.id}`), slowRender);
        const qaRows = page.getByTestId("qa-row");
        await expect(qaRows).toHaveCount(2, slowRender);
        // One shared box: a row per order's unit, each with its order's chip.
        await expect(qaRows.getByTestId("order-chip")).toHaveText([
          `#${lead.number}`,
          `#${member.number}`,
        ]);
        for (const row of await qaRows.all()) await row.click();
        // The pack checks a custom-size box trips (the estimate, the size), then the box itself.
        const acknowledge = page.getByRole("button", { name: "Acknowledge" });
        while ((await acknowledge.count()) > 0) {
          const left = await acknowledge.count();
          await acknowledge.first().click();
          await expect(acknowledge).toHaveCount(left - 1);
        }
        await page.getByRole("button", { name: "Confirm box" }).click();
        await page.getByTestId("qa-complete").click(slowRender);
        await expect(page.getByTestId("qa-next-order")).toBeVisible(slowRender);
        await runDemoPurchase(lead.id, qa.id);
        const labels = await db.shippingLabel.findMany({
          where: { orderId: { in: ids }, status: "ACTIVE" },
        });
        expect(labels).toHaveLength(1);
        const tracking = labels[0]?.trackingNumber as string;
        expect(tracking).toBeTruthy();
        for (const id of ids) {
          expect((await db.order.findUniqueOrThrow({ where: { id } })).status).toBe("READY");
        }
        progress("label bought");

        // 5. Ship (desktop): one tick ships the group (the label was never printed: confirm).
        // Leave the last screen first: signed out, its refetch would redirect to sign-in and abort
        // the next goto.
        await page.goto("about:blank");
        await page.context().clearCookies();
        await signInAs(page, ["SHIPPER"]);
        await page.goto("/queue/ready");
        await page.getByRole("searchbox", { name: "Search orders" }).fill(lead.number);
        const tick = page.getByRole("checkbox", { name: `Select #${lead.number}` });
        await page.locator("label", { has: tick }).click(slowRender);
        await page.getByRole("button", { name: "Ship (1)" }).click();
        await page.getByRole("button", { name: "Ship anyway" }).click();
        await expect(page.getByText(/shipped\./)).toBeVisible(slowRender);
        for (const id of ids) {
          expect(await db.order.findUniqueOrThrow({ where: { id } })).toMatchObject({
            status: "COMPLETED",
            wooPushStatus: "PENDING",
          });
        }
        progress("shipped");

        // Both orders show the same tracking.
        for (const order of [lead, member]) {
          await page.goto(`/orders/${order.id}`);
          await expect(page.getByTestId("order-status")).toHaveText("Completed", slowRender);
          await page.goto(`/orders/${order.id}?tab=shipping`);
          await expect(page.getByText(tracking).first()).toBeVisible(slowRender);
        }

        // 6. The worker's woo.push for each member, against the dev store.
        if (devStack) {
          for (const order of [lead, member]) {
            expect(await pushToWoo(db, store, { orderId: order.id })).toEqual({
              outcome: "succeeded",
            });
            const wooOrderId = Number(order.wooOrderId);
            expect((await store.getOrder(wooOrderId))?.status).toBe("completed");
            const notes = await store.listOrderNotes(wooOrderId);
            expect(notes.filter((n) => n.customerNote && n.note.includes(tracking))).toHaveLength(
              1,
            );
          }
          progress("pushed to Woo");
        }
      } finally {
        // Before the lock goes: the next test sets its own tracking and provider switch.
        await db.settings.update({
          where: { id: 1 },
          data: { wooTrackingEnabled: settings.wooTrackingEnabled },
        });
        await rated?.cleanup().catch(() => {});
      }
    });
  } finally {
    await tablet?.context().close();
    // Groups point at their orders: drop them before the orders (made ones go in afterAll).
    const groups = await db.orderGroup.findMany({
      where: { leadOrderId: { in: ids } },
      select: { id: true },
    });
    await db.order.updateMany({ where: { id: { in: ids } }, data: { groupId: null } });
    await db.orderGroup.deleteMany({ where: { id: { in: groups.map((g) => g.id) } } });
    for (const id of storeOrderIds) await deleteStoreOrder(id);
  }
});
