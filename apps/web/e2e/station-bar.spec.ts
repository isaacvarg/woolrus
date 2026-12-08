import { expect, type Page, test } from "@playwright/test";
import type { Role, WorkflowStatus } from "@woolrus/db";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";

// Issue #310: on the pick, pack and QA screens the app's top bar and the order's header (number,
// badges, drawer and order links, customer, progress) stay pinned while the lines scroll under them.

test.afterAll(deleteCreatedOrders);

const screens: { name: string; path: string; status: WorkflowStatus; role: Role }[] = [
  { name: "Pick", path: "pick", status: "PICKING", role: "PICKER" },
  { name: "Pack", path: "pack", status: "PACKING", role: "PACKER" },
  { name: "QA", path: "qa", status: "QA", role: "QA" },
];

/** Bottom edge of the app's top bar, or 0 where it's hidden (desktop, sidebar open). */
async function topBarBottom(page: Page): Promise<number> {
  const bar = page.getByTestId("app-bar");
  if (!(await bar.isVisible())) return 0;
  const box = await bar.boundingBox();
  return box ? box.y + box.height : 0;
}

for (const screen of screens) {
  test(`${screen.name} screen: the top bar and order header stay pinned while scrolling`, async ({
    page,
  }) => {
    const order = await createOrder({ status: screen.status, quantity: 2, rushOrderLine: true });
    await signInAs(page, [screen.role]);
    // Short enough that the screen scrolls even with one line.
    await page.setViewportSize({ width: page.viewportSize()?.width ?? 1280, height: 420 });
    await page.goto(`/${screen.path}/${order.id}`);
    const header = page.getByTestId("station-bar");
    await expect(
      header.getByRole("heading", { name: `${screen.name} #${order.number}` }),
    ).toBeVisible({ timeout: 20_000 });

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    const top = await topBarBottom(page);
    if (await page.getByTestId("app-bar").isVisible()) {
      const bar = await page.getByTestId("app-bar").boundingBox();
      expect(bar?.y).toBe(0);
    }
    await expect.poll(async () => (await header.boundingBox())?.y).toBeCloseTo(top, 0);
    await expect(
      header.getByRole("heading", { name: `${screen.name} #${order.number}` }),
    ).toBeInViewport();
    await expect(header.getByText(order.customerName)).toBeInViewport();
  });
}
