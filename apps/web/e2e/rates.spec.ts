import { expect, type Page, test } from "@playwright/test";
import { signInAs } from "./support/auth";
import { createOrder, deleteCreatedOrders } from "./support/orders";
import {
  ensureShipFrom,
  packAndFinish,
  rateRows,
  runRateFetch,
  showAllQuotes,
} from "./support/rates";
import { withSettingsLock } from "./support/settings-lock";

// Rates on Packing → QA against both fakes (SHIPPING_PROVIDERS=fake). Provider accounts are
// global, so the test takes its turn through withSettingsLock and leaves both providers off and
// without credentials, as carriers.spec.ts expects.

const api = "/api/v1/shipping";

test.afterAll(() => deleteCreatedOrders());

type CarrierConfig = {
  id: string;
  name: string;
  enabled: boolean;
  services: { id: string; code: string; enabled: boolean }[];
};

const credentials = {
  SHIPSTATION: { apiKey: "e2e-rates" },
  BRIDGE_SOURCE: { apiKey: "e2e-rates", customerId: "E2E" },
} as const;

async function ok(response: Promise<{ ok(): boolean; status(): number; url(): string }>) {
  const r = await response;
  expect(r.ok(), `${r.status()} ${r.url()}`).toBe(true);
}

/**
 * Turns a provider on and syncs it, with exactly one service on: `service` of `carrier`.
 */
async function enableOnly(
  admin: Page,
  provider: keyof typeof credentials,
  carrier: string,
  service: string,
) {
  await ok(
    admin.request.put(`${api}/providers/${provider}/credentials`, {
      data: { credentials: credentials[provider] },
    }),
  );
  await ok(admin.request.post(`${api}/providers/${provider}/enabled`, { data: { enabled: true } }));
  await ok(admin.request.post(`${api}/providers/${provider}/sync`));
  const config: { provider: string; carriers: CarrierConfig[] }[] = await (
    await admin.request.get(`${api}/config`)
  ).json();
  for (const c of config.find((p) => p.provider === provider)?.carriers ?? []) {
    await ok(
      admin.request.post(`${api}/carriers/${c.id}/enabled`, {
        data: { enabled: c.name === carrier },
      }),
    );
    for (const s of c.services) {
      await ok(
        admin.request.post(`${api}/services/${s.id}/enabled`, {
          data: { enabled: c.name === carrier && s.code === service },
        }),
      );
    }
  }
}

async function resetProviders(admin: Page) {
  for (const provider of Object.keys(credentials)) {
    await admin.request.delete(`${api}/providers/${provider}/credentials`);
  }
}

test("packing → QA fetches merged rates from both providers; a refresh skips a disabled one", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const admin = await (await browser.newContext()).newPage();
  const qa = await (await browser.newContext()).newPage();
  try {
    await signInAs(admin, ["ADMIN"]);
    await signInAs(qa, ["QA"]);
    await withSettingsLock(async () => {
      try {
        await ensureShipFrom();
        await enableOnly(admin, "SHIPSTATION", "Demo Ground", "demo_ground");
        await enableOnly(admin, "BRIDGE_SOURCE", "Demo Ground", "GND");

        const name = `E2E ${crypto.randomUUID()}`;
        const order = await createOrder({ customerName: name, quantity: 1, status: "PACKING" });
        await packAndFinish(page, order, name);
        expect(await runRateFetch(order.id)).toEqual({ status: "done" });

        await qa.goto(`/orders/${order.id}?tab=shipping`);
        const shipping = qa.getByRole("region", { name: "Shipping" });
        await expect(shipping.getByTestId("ship-to")).toContainText("1 Main St");
        // 9 oz: Bridge Source's Demo Ground at $5.47 beats ShipStation's at $5.58, but it only
        // quotes, so ShipStation's is the one selected. The card shows only that service until
        // every quote is asked for (issue #318).
        const chosen = shipping.getByTestId("chosen-rate");
        await expect(chosen).toContainText("ShipStation");
        await expect(shipping.getByTestId("shipment-price")).toHaveText("$5.58");
        await expect(qa.getByRole("table", { name: "Rates for package 1" })).toHaveCount(0);
        await showAllQuotes(qa);
        const rows = rateRows(qa);
        await expect(rows).toHaveCount(2);
        await expect(rows.nth(0)).toContainText("Bridge Source");
        await expect(rows.nth(0)).toContainText("$5.47");
        await expect(rows.nth(0)).not.toContainText("Selected");
        await expect(rows.nth(1)).toContainText("ShipStation");
        await expect(rows.nth(1)).toContainText("$5.58");
        await expect(rows.nth(1)).toContainText("Selected");

        await ok(
          admin.request.post(`${api}/providers/BRIDGE_SOURCE/enabled`, {
            data: { enabled: false },
          }),
        );
        await shipping.getByRole("button", { name: "Refresh rates" }).click();
        await expect(qa.getByText("Fetching the rates again.")).toBeVisible();
        expect(await runRateFetch(order.id)).toEqual({ status: "done" });
        await qa.reload();

        await showAllQuotes(qa);
        await expect(rows).toHaveCount(1);
        await expect(rows.nth(0)).toContainText("ShipStation");
        await expect(rows.nth(0)).toContainText("Selected");
      } finally {
        await resetProviders(admin);
      }
    });
  } finally {
    await admin.context().close();
    await qa.context().close();
  }
});

test("a corrected address shows beside the original, and Use original address re-rates", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const admin = await (await browser.newContext()).newPage();
  const qa = await (await browser.newContext()).newPage();
  try {
    await signInAs(admin, ["ADMIN"]);
    await signInAs(qa, ["QA"]);
    await withSettingsLock(async () => {
      try {
        await ensureShipFrom();
        await enableOnly(admin, "SHIPSTATION", "Demo Ground", "demo_ground");

        const name = `E2E ${crypto.randomUUID()}`;
        // The fake ShipStation abbreviates "Street".
        const order = await createOrder({
          customerName: name,
          quantity: 1,
          status: "PACKING",
          street: "1 Main Street",
        });
        await packAndFinish(page, order, name);
        expect(await runRateFetch(order.id)).toEqual({ status: "done" });

        await qa.goto(`/orders/${order.id}?tab=shipping`);
        const shipTo = qa.getByRole("region", { name: "Shipping" }).getByTestId("ship-to");
        await expect(shipTo).toContainText("Corrected");
        await expect(shipTo.getByTestId("ship-to-original")).toContainText("1 Main Street");
        await expect(shipTo.getByTestId("ship-to-corrected")).toContainText("1 Main St ·");
        await expect(shipTo).toContainText("Changed the street.");
        await showAllQuotes(qa);
        await expect(rateRows(qa)).toHaveCount(1);

        await shipTo.getByRole("button", { name: "Use original address" }).click();
        await expect(
          qa.getByText("Using the original address. Fetching rates again."),
        ).toBeVisible();
        await expect(rateRows(qa)).toHaveCount(0);
        expect(await runRateFetch(order.id)).toEqual({ status: "done" });
        await qa.reload();

        // Issue #318: no badge says so, only the line under the address.
        await expect(shipTo).not.toContainText("Not checked");
        await expect(shipTo).toContainText("No shipping provider checked this address.");
        await expect(shipTo).toContainText("1 Main Street");
        await expect(shipTo.getByTestId("ship-to-original")).toHaveCount(0);
        await expect(shipTo.getByRole("button", { name: "Use original address" })).toHaveCount(0);
        await showAllQuotes(qa);
        await expect(rateRows(qa)).toHaveCount(1);
        await expect(rateRows(qa).nth(0)).toContainText("Selected");
      } finally {
        await resetProviders(admin);
      }
    });
  } finally {
    await admin.context().close();
    await qa.context().close();
  }
});

test("a Picker sees an order's rates but can't refresh them or change the ship-to", async ({
  page,
}) => {
  const order = await createOrder({ status: "QA" });
  await signInAs(page, ["PICKER"]);
  await page.goto(`/orders/${order.id}?tab=shipping`);
  // Created straight in QA with no package: nothing to show yet.
  await expect(page.getByRole("region", { name: "Shipping" })).toHaveCount(0);

  for (const action of ["rates/refresh", "ship-to/recheck", "ship-to/use-original"]) {
    const refused = await page.request.post(`/api/v1/orders/${order.id}/${action}`);
    expect(refused.status(), action).toBe(403);
  }
  const read = await page.request.get(`/api/v1/orders/${order.id}/shipping`);
  expect(read.ok()).toBe(true);
});

test("a quote-only rate is badged and can't be selected; the cheapest buyable one is selected", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const admin = await (await browser.newContext()).newPage();
  const qa = await (await browser.newContext()).newPage();
  try {
    await signInAs(admin, ["ADMIN"]);
    await signInAs(qa, ["QA"]);
    await withSettingsLock(async () => {
      try {
        await ensureShipFrom();
        await enableOnly(admin, "SHIPSTATION", "Demo Ground", "demo_ground");
        await enableOnly(admin, "BRIDGE_SOURCE", "Demo Ground", "GND");

        const name = `E2E ${crypto.randomUUID()}`;
        const order = await createOrder({ customerName: name, quantity: 1, status: "PACKING" });
        await packAndFinish(page, order, name);
        // Bridge Source's account has no bookingEnabled, so it only quotes.
        expect(await runRateFetch(order.id)).toEqual({ status: "done" });

        await qa.goto(`/orders/${order.id}?tab=shipping`);
        // 9 oz: Bridge Source's $5.47 beats ShipStation's $5.58, but can't be bought.
        await showAllQuotes(qa);
        const rows = rateRows(qa);
        await expect(rows).toHaveCount(2);
        await expect(rows.nth(0)).toContainText("Bridge Source");
        await expect(rows.nth(0)).toContainText("Quote only");
        await expect(rows.nth(0)).not.toContainText("Selected");
        await expect(rows.nth(1)).toContainText("ShipStation");
        await expect(rows.nth(1)).toContainText("Selected");
        await expect(rows.nth(1)).not.toContainText("Quote only");
        // Issue #296: the package card shows what was packed, not just the rates.
        const card = qa.getByTestId("shipment");
        await expect(card.getByTestId("package-weight")).toContainText("9 oz");
        await expect(card.getByTestId("package-dimensions")).toContainText(" in");
      } finally {
        await resetProviders(admin);
      }
    });
  } finally {
    await admin.context().close();
    await qa.context().close();
  }
});
