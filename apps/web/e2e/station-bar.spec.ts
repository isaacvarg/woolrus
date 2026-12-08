import { expect, type Locator, type Page, test } from "@playwright/test";
import type { Role, WorkflowStatus } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// Issue #310: on the pick, pack, QA and batch pick screens the app's top bar and the order's header
// (number, badges, drawer and order links, customer, progress) stay pinned while the lines scroll
// under them.

test.afterAll(deleteCreatedOrders);

const screens: { name: string; path: string; status: WorkflowStatus; role: Role }[] = [
  { name: "Pick", path: "pick", status: "PICKING", role: "PICKER" },
  { name: "Pack", path: "pack", status: "PACKING", role: "PACKER" },
  { name: "QA", path: "qa", status: "QA", role: "QA" },
];

/** Short enough that a screen scrolls even with one line. */
async function shortViewport(page: Page) {
  await page.setViewportSize({ width: page.viewportSize()?.width ?? 1280, height: 420 });
}

/**
 * Scrolls to the bottom, then checks the top bar sits at the top (where it shows) and the header
 * right under it, with `pinned` still in view.
 */
async function expectPinnedAfterScroll(page: Page, pinned: Locator[]) {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  // The top bar is hidden on desktop with the sidebar open; then the header pins at the very top.
  const appBar = page.getByTestId("app-bar");
  let top = 0;
  if (await appBar.isVisible()) {
    const bar = await appBar.boundingBox();
    expect(bar?.y).toBe(0);
    top = bar ? bar.y + bar.height : 0;
  }
  const header = page.getByTestId("station-bar");
  await expect.poll(async () => (await header.boundingBox())?.y).toBeCloseTo(top, 0);
  for (const locator of pinned) await expect(locator).toBeInViewport();
}

for (const screen of screens) {
  test(`${screen.name} screen: the top bar and order header stay pinned while scrolling`, async ({
    page,
  }) => {
    const order = await createOrder({ status: screen.status, quantity: 2, rushOrderLine: true });
    await signInAs(page, [screen.role]);
    await shortViewport(page);
    await page.goto(`/${screen.path}/${order.id}`);
    const header = page.getByTestId("station-bar");
    const heading = header.getByRole("heading", { name: `${screen.name} #${order.number}` });
    await expect(heading).toBeVisible({ timeout: 20_000 });

    await expectPinnedAfterScroll(page, [heading, header.getByText(order.customerName)]);
  });
}

test("Pick screen: the opened menu drawer covers the pinned bars", async ({ page }) => {
  const order = await createOrder({ status: "PICKING", quantity: 2 });
  await signInAs(page, ["PICKER"]);
  await page.goto(`/pick/${order.id}`);
  const appBar = page.getByTestId("app-bar");
  await expect(page.getByTestId("station-bar")).toBeVisible({ timeout: 20_000 });
  // On desktop with the sidebar open there is no menu button and nothing overlaps.
  test.skip(!(await appBar.isVisible()), "the sidebar is docked, not a drawer");

  await page.getByLabel("Open menu").click();
  for (const bar of [appBar, page.getByTestId("station-bar")]) {
    const box = await bar.boundingBox();
    if (!box) throw new Error("bar has no box");
    const x = box.x + 20;
    const y = box.y + box.height / 2;
    await expect
      .poll(() =>
        page.evaluate(
          (point) => !!document.elementFromPoint(point.x, point.y)?.closest(".drawer-side"),
          { x, y },
        ),
      )
      .toBe(true);
  }
});

test("Batch pick screen: the top bar and batch header stay pinned while scrolling", async ({
  page,
}) => {
  const tag = `E2E pinned ${crypto.randomUUID()}`;
  const orders = [
    await createOrder({ customerName: `${tag} A` }),
    await createOrder({ customerName: `${tag} B` }),
  ];
  await signInAs(page, ["PICKER"]);
  await page.goto("/queue/pending");
  await page.getByRole("searchbox", { name: "Search orders" }).fill(tag);
  for (const order of orders) {
    const box = page.getByRole("checkbox", { name: `Select #${order.number}` });
    await page.locator("label", { has: box }).click();
    await expect(box).toBeChecked();
  }
  await page.getByRole("button", { name: "Pick together (2)" }).click();
  await expect(page).toHaveURL(/\/pick\/batch\/[0-9a-f-]+$/);
  await shortViewport(page);
  const header = page.getByTestId("station-bar");
  const heading = header.getByRole("heading", { name: /^Batch / });
  await expect(heading).toBeVisible({ timeout: 20_000 });

  await expectPinnedAfterScroll(page, [heading, header.getByText(/2 of 2 orders still in it/)]);
});
