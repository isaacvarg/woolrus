import { expect, type Page, test } from "@playwright/test";
import { FakeStoreAdapter, type StoreAdapter, syncOrders } from "@woolrus/core";
import { createDb } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { chooseOrderAction, createOrder, deleteCreatedOrders } from "./support/orders";
import { pickWholeLine } from "./support/picking";
import { withSettingsLock } from "./support/settings-lock";
import { inZone } from "./support/zones";

// The zones journey end to end (SPEC-zones success criterion 10, #238). A zone rule places a newly
// imported order in a pick → QA → pack freight zone; a Standard-only picker never sees it; the
// freight crew picks it, QA verifies the picked lines, the packer builds two pallets, and it
// reaches Ready with no rates fetched. Then an Admin moves another order into the zone from the
// order page and it shows in that zone's queue.
//
// The import is store-sync's real `syncOrders`, fed one order by an in-memory store, so the rule
// runs exactly as at import without the worker or the dev WooCommerce.

const db = createDb();
const zoneIds: string[] = [];
const importedIds: number[] = [];

test.afterAll(async () => {
  await deleteCreatedOrders();
  await db.order.deleteMany({ where: { wooOrderId: { in: importedIds.splice(0) } } });
  await db.zone.updateMany({ where: { id: { in: zoneIds } }, data: { archivedAt: new Date() } });
});

// The first visit to a page, and the first call of each procedure, compiles it in dev, which can
// take longer than the default 5 s.
const slowRender = { timeout: 30_000 };

// Far above the demo seed's ids, like the orders factory's; random because both projects run at once.
const randomWooId = () => 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000);

/** A store with one new `processing` order, shipped by `method`, for `syncOrders` to import. */
function storeWithOrder(
  customer: string,
  method: string,
  sku: string,
): {
  store: StoreAdapter;
  wooOrderId: number;
} {
  const wooOrderId = randomWooId();
  const fake = new FakeStoreAdapter();
  const name = { first_name: "E2E", last_name: customer };
  const created = fake.addOrder({
    billing: { ...name, email: "freight@example.test" },
    shipping: {
      ...name,
      address_1: "500 Industrial Blvd",
      city: "Austin",
      state: "TX",
      postcode: "78744",
      country: "US",
    },
    shipping_lines: [{ method_title: method, total: "0.00" }],
    // No product: a line whose product isn't in the catalog, so nothing touches real products.
    lines: [{ id: wooOrderId, product: 0, name: "E2E item", sku, quantity: 4 }],
  });
  const order = { ...created, id: wooOrderId, number: String(wooOrderId) };
  // The fake numbers orders from 1000, which other imports use: this one gets an id of its own.
  fake.getOrder = async (id) => (id === wooOrderId ? order : null);
  return { store: fake, wooOrderId };
}

/** Signs in a fresh user with `role` who works in `zoneId` only. */
async function crew(page: Page, role: "PICKER" | "QA" | "PACKER", zoneId: string) {
  const user = await signInAs(page, [role]);
  await db.userZone.deleteMany({ where: { userId: user.id } });
  await db.userZone.create({ data: { userId: user.id, zoneId } });
  return user;
}

async function openInQueue(page: Page, path: string, search: string, number: string) {
  await page.goto(path);
  await page.getByRole("searchbox", { name: "Search orders" }).fill(search, slowRender);
  return page.getByRole("row", { name: new RegExp(number) });
}

async function addPallet(page: Page, size: [string, string, string], weightLb: string) {
  await page.getByRole("button", { name: "Add pallet" }).click();
  const dialog = page.getByRole("dialog", { name: "Add a pallet" });
  await dialog.getByLabel("Length").fill(size[0]);
  await dialog.getByLabel("Width").fill(size[1]);
  await dialog.getByLabel("Height").fill(size[2]);
  await dialog.getByLabel("Weight (lb)").fill(weightLb);
  await dialog.getByRole("button", { name: "Add pallet" }).click();
  await expect(dialog).toBeHidden(slowRender);
}

const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

test("a rule sends an imported order to Freight, where the crew picks, QAs and packs it to Ready", async ({
  page,
}) => {
  // Five screens' first dev compiles, and the other project's turn on the settings lock.
  test.setTimeout(240_000);
  const tag = `E2E ${crypto.randomUUID().slice(0, 8)}`;
  const freight = await db.zone.create({
    data: {
      name: `${tag} Freight`,
      position: 1000,
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
    },
  });
  zoneIds.push(freight.id);
  const standard = await db.zone.findFirstOrThrow({ where: { isDefault: true } });
  const parcel = await createOrder({ customerName: `${tag} parcel` });

  // Import: the rule (this test's own shipping method, so it matches nothing else) places it.
  // Not "Freight": the dev seed's rule sends those to its own Freight zone, and it comes first.
  const { store, wooOrderId } = storeWithOrder(
    `${tag} pallet`,
    `${tag} LTL pallet`,
    `${tag.replace(" ", "-")}-PAIL`,
  );
  importedIds.push(wooOrderId);
  const order = await withSettingsLock(async () => {
    const last = await db.zoneRule.aggregate({ _max: { position: true } });
    const rule = await db.zoneRule.create({
      data: {
        name: `${tag} Freight shipping`,
        position: (last._max.position ?? -1) + 1,
        zoneId: freight.id,
        conditions: [{ type: "shippingMethod", contains: `${tag} LTL` }],
      },
    });
    try {
      const run = await syncOrders(db, store, { type: "ORDERS_WEBHOOK", orderIds: [wooOrderId] });
      expect(run).toMatchObject({ status: "SUCCEEDED", imported: 1 });
      const imported = await db.order.findUniqueOrThrow({ where: { wooOrderId } });
      expect(imported).toMatchObject({
        status: "PENDING",
        zoneId: freight.id,
        zoneSource: "RULE",
        zoneRuleId: rule.id,
      });
      return imported;
    } finally {
      // Inside the lock: a rule deleted mid-test would make the other run's reorder stale.
      await db.zoneRule.delete({ where: { id: rule.id } });
    }
  });

  // A Standard-only picker sees the parcel order in Pending, never the freight one.
  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await expect(page).toHaveURL(`/z/${standard.id}/queue/pending`, slowRender);
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  await expect(page.getByRole("row", { name: new RegExp(parcel.number) })).toBeVisible(slowRender);
  await expect(page.getByRole("row", { name: new RegExp(order.number) })).toHaveCount(0);
  expect((await page.goto(`/z/${freight.id}/queue/pending`))?.status()).toBe(404);

  // A freight picker picks it; Done sends it to QA, which comes first in this zone.
  await crew(page, "PICKER", freight.id);
  const pending = await openInQueue(page, `/z/${freight.id}/queue/pending`, tag, order.number);
  await pending.getByRole("button", { name: "Begin Picking" }).click(slowRender);
  await expect(page).toHaveURL(`/z/${freight.id}/pick/${order.id}`, slowRender);
  await expect(page.getByRole("heading", { name: `Pick #${order.number}` })).toBeVisible(
    slowRender,
  );
  await pickWholeLine(page.getByTestId("pick-card"));
  await expect(page.getByTestId("pick-progress")).toHaveText("1 of 1 lines picked", slowRender);
  await expect(page.getByRole("button", { name: "Done, open in Packing" })).toHaveCount(0);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page).toHaveURL(inZone("/queue/pending"), slowRender);
  await expect.poll(async () => (await orderRow(order.id)).status, slowRender).toBe("QA");

  // QA verifies the picked lines: no packages yet, no rate or label sections.
  await crew(page, "QA", freight.id);
  const inQa = await openInQueue(page, `/z/${freight.id}/queue/qa`, tag, order.number);
  await inQa.getByRole("button", { name: "Start QA" }).click(slowRender);
  await expect(page).toHaveURL(`/z/${freight.id}/qa/${order.id}`, slowRender);
  const lines = page.getByTestId("qa-lines");
  await expect(lines.getByRole("heading", { name: /Picked items/ })).toBeVisible(slowRender);
  await expect(page.getByTestId("qa-package")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh rates" })).toHaveCount(0);
  const line = lines.getByTestId("qa-row");
  await expect(line.getByTestId("qa-row-progress")).toHaveText("0 of 4");
  await line.click();
  await expect(line).toHaveAttribute("data-verified", "true", slowRender);
  await page.getByTestId("qa-complete").click();
  await expect.poll(async () => (await orderRow(order.id)).status, slowRender).toBe("PACKING");

  // The packer builds two pallets: one unit on the second, the rest on the first.
  await crew(page, "PACKER", freight.id);
  const inPacking = await openInQueue(page, `/z/${freight.id}/queue/packing`, tag, order.number);
  await inPacking.getByRole("button", { name: "Start packing" }).click(slowRender);
  await expect(page).toHaveURL(`/z/${freight.id}/pack/${order.id}`, slowRender);
  await expect(page.getByRole("heading", { name: `Pack #${order.number}` })).toBeVisible(
    slowRender,
  );
  await expect(page.getByRole("button", { name: "Add package" })).toHaveCount(0);
  await addPallet(page, ["48", "40", "50"], "600");
  await addPallet(page, ["48", "40", "30"], "180");
  await expect(page.getByTestId("pack-package")).toHaveCount(2);
  const item = page.getByTestId("pack-item");
  await item.getByRole("button", { name: "Put one E2E item in the selected package" }).click();
  await expect(item.getByTestId("pack-left")).toHaveText("3 left", slowRender);
  await page.getByRole("button", { name: "Actions for package 1" }).click();
  await page.getByRole("menuitem", { name: "Put everything left here" }).click();
  await expect(item).toHaveCount(0, slowRender);
  await page.getByRole("button", { name: "Done", exact: true }).click();

  // Ready, on two pallets with their items, and nothing was ever quoted or bought.
  await expect.poll(async () => (await orderRow(order.id)).status, slowRender).toBe("READY");
  const pallets = await db.package.findMany({
    where: { orderId: order.id },
    orderBy: { number: "asc" },
    select: { kind: true, ratesStatus: true, items: { select: { quantity: true } } },
  });
  expect(
    pallets.map((p) => [p.kind, p.ratesStatus, p.items.reduce((n, i) => n + i.quantity, 0)]),
  ).toEqual([
    ["PALLET", "NONE", 3],
    ["PALLET", "NONE", 1],
  ]);
  expect(await db.shippingRate.count({ where: { package: { orderId: order.id } } })).toBe(0);
  expect(await db.shippingLabel.count({ where: { package: { orderId: order.id } } })).toBe(0);

  // An Admin moves the parcel order to Freight from its order page: it shows in Freight's Pending.
  await signInAs(page, ["ADMIN"]);
  await page.goto(`/orders/${parcel.id}`);
  await expect(page.getByTestId("order-zone")).toHaveText("Standard", slowRender);
  await chooseOrderAction(page, "Move to zone");
  const dialog = page.getByRole("dialog", { name: "Move to zone" });
  await dialog.getByText(`${tag} Freight`, { exact: true }).click();
  await dialog.getByRole("textbox", { name: "Reason" }).fill("customer asked for a pallet");
  await dialog.getByRole("button", { name: "Move to zone" }).click();
  await expect(page.getByTestId("order-zone")).toHaveText(`${tag} Freight`, slowRender);
  const moved = await openInQueue(page, `/z/${freight.id}/queue/pending`, tag, parcel.number);
  await expect(moved).toBeVisible(slowRender);
  const left = await openInQueue(page, `/z/${standard.id}/queue/pending`, tag, parcel.number);
  await expect(page.getByRole("heading", { name: "Pending" })).toBeVisible(slowRender);
  await expect(left).toHaveCount(0);
});
