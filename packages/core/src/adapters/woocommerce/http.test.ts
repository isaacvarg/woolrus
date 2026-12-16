import { describe, expect, it } from "vitest";
import error401 from "./__fixtures__/error-401.json" with { type: "json" };
import error404 from "./__fixtures__/error-404.json" with { type: "json" };
import errorNoRoute from "./__fixtures__/error-no-route.json" with { type: "json" };
import orderNoteCreated from "./__fixtures__/order-note-created.json" with { type: "json" };
import orderNotes from "./__fixtures__/order-notes.json" with { type: "json" };
import orders from "./__fixtures__/orders.json" with { type: "json" };
import products from "./__fixtures__/products.json" with { type: "json" };
import refundCreated from "./__fixtures__/refund-created.json" with { type: "json" };
import refundDeclined from "./__fixtures__/refund-declined.json" with { type: "json" };
import refunds from "./__fixtures__/refunds.json" with { type: "json" };
import dimensionUnit from "./__fixtures__/setting-dimension-unit.json" with { type: "json" };
import weightUnit from "./__fixtures__/setting-weight-unit.json" with { type: "json" };
import shipmentCreated from "./__fixtures__/shipment-tracking-created.json" with { type: "json" };
import shipmentCreatedCustom from "./__fixtures__/shipment-tracking-created-custom.json" with {
  type: "json",
};
import shipmentGone from "./__fixtures__/shipment-tracking-gone.json" with { type: "json" };
import shipmentIndex from "./__fixtures__/shipment-tracking-index.json" with { type: "json" };
import shipmentRejected from "./__fixtures__/shipment-tracking-rejected.json" with { type: "json" };
import shipments from "./__fixtures__/shipment-trackings.json" with { type: "json" };
import shipmentNoOrder from "./__fixtures__/shipment-trackings-no-order.json" with { type: "json" };
import variations from "./__fixtures__/variations-12.json" with { type: "json" };
import { StoreError, type StoreErrorKind, storeErrorMessageKey } from "./errors";
import { createStoreAdapter, type StoreHttpOptions, type StoreRequestLog } from "./http";

const config = {
  url: "https://shop.example.test/",
  consumerKey: "ck_test_key_123",
  consumerSecret: "cs_test_secret_456",
};

type Reply = Response | Error;
type Call = { url: URL; init: RequestInit };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=UTF-8", ...headers },
  });
const html = (status: number) =>
  new Response("<!doctype html><title>Not here</title>", {
    status,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });

/** An adapter whose fetch answers from `replies` in order (the last one repeats). */
function setup(...replies: Reply[]) {
  return setupWith({}, ...replies);
}

function setupWith(options: StoreHttpOptions, ...replies: Reply[]) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const logs: StoreRequestLog[] = [];
  const adapter = createStoreAdapter(config, {
    fetch: async (input, init) => {
      calls.push({ url: new URL(String(input)), init: init ?? {} });
      const reply = replies[Math.min(calls.length - 1, replies.length - 1)] as Reply;
      if (reply instanceof Error) throw reply;
      return reply.clone();
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (entry) => logs.push(entry),
    ...options,
  });
  return { adapter, calls, sleeps, logs };
}

async function kindOf(promise: Promise<unknown>): Promise<StoreErrorKind> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(StoreError);
  return (error as StoreError).kind;
}

describe("WooCommerce HTTP adapter", () => {
  it("lists orders with basic auth, GMT dates, 100 per page and the page count", async () => {
    const { adapter, calls } = setup(json(orders, 200, { "X-WP-TotalPages": "3" }));
    const result = await adapter.listOrders({
      status: "processing",
      modifiedAfter: new Date("2026-10-14T20:54:28.123Z"),
      page: 2,
    });

    expect(result.totalPages).toBe(3);
    expect(result.orders.map((o) => o.id)).toEqual([17, 16, 15]);

    const call = calls[0] as Call;
    expect(call.url.origin + call.url.pathname).toBe(
      "https://shop.example.test/wp-json/wc/v3/orders",
    );
    expect(Object.fromEntries(call.url.searchParams)).toEqual({
      per_page: "100",
      page: "2",
      dates_are_gmt: "true",
      status: "processing",
      modified_after: "2026-10-14T20:54:28",
    });
    const auth = new Headers(call.init.headers).get("authorization");
    expect(auth).toBe(
      `Basic ${Buffer.from("ck_test_key_123:cs_test_secret_456").toString("base64")}`,
    );
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("lists orders by id with include=", async () => {
    const { adapter, calls } = setup(json([orders[0]]));
    const result = await adapter.listOrders({ include: [17, 3], page: 1 });
    expect(result.totalPages).toBe(1);
    expect(calls[0]?.url.searchParams.get("include")).toBe("17,3");
  });

  it("gets one order, or null when the store says it doesn't exist", async () => {
    expect((await setup(json(orders[2])).adapter.getOrder(15))?.number).toBe("15");
    expect(await setup(json(error404, 404)).adapter.getOrder(99999)).toBeNull();
  });

  it("fetches products by id in batches of 100", async () => {
    const { adapter, calls } = setup(json(products));
    const ids = Array.from({ length: 150 }, (_, i) => i + 1);
    const result = await adapter.getProducts(ids);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url.searchParams.get("include")?.split(",")).toHaveLength(100);
    expect(calls[1]?.url.searchParams.get("include")?.split(",")).toHaveLength(50);
    expect(result).toHaveLength(6);
    expect(await setup().adapter.getProducts([])).toEqual([]);
  });

  it("pages through every variation of a product", async () => {
    const { adapter, calls } = setup(
      json([variations[0]], 200, { "X-WP-TotalPages": "2" }),
      json([variations[1]], 200, { "X-WP-TotalPages": "2" }),
    );
    const result = await adapter.listVariations(12);
    expect(result.map((v) => v.id)).toEqual([14, 13]);
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/wp-json/wc/v3/products/12/variations",
      "/wp-json/wc/v3/products/12/variations",
    ]);
    expect(calls.map((c) => c.url.searchParams.get("page"))).toEqual(["1", "2"]);
  });

  it("reads the store's weight and dimension units", async () => {
    const { adapter, calls } = setup(json(weightUnit), json(dimensionUnit));
    expect(await adapter.getUnits()).toEqual({ weight: "lbs", dimension: "in" });
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/wp-json/wc/v3/settings/products/woocommerce_weight_unit",
      "/wp-json/wc/v3/settings/products/woocommerce_dimension_unit",
    ]);
  });

  it("refuses a unit it can't convert", async () => {
    const { adapter } = setup(json({ ...weightUnit, value: "stone" }));
    expect(await kindOf(adapter.getUnits())).toBe("badResponse");
  });

  it("pings the v3 index and an authenticated endpoint", async () => {
    const { adapter, calls } = setup(json({ namespace: "wc/v3", routes: {} }), json([]));
    await adapter.ping();
    expect(calls.map((c) => c.url.pathname)).toEqual(["/wp-json/wc/v3", "/wp-json/wc/v3/orders"]);
  });

  describe("retries", () => {
    it("retries a 429 after the Retry-After delay, then succeeds", async () => {
      const { adapter, calls, sleeps } = setup(
        json({ code: "too_many" }, 429, { "Retry-After": "7" }),
        json(orders),
      );
      const result = await adapter.listOrders({ page: 1 });
      expect(result.orders).toHaveLength(3);
      expect(calls).toHaveLength(2);
      expect(sleeps).toEqual([7000]);
    });

    it("backs off exponentially on 5xx and gives up after 3 retries", async () => {
      const { adapter, calls, sleeps } = setup(html(503));
      expect(await kindOf(adapter.listOrders({ page: 1 }))).toBe("unreachable");
      expect(calls).toHaveLength(4);
      expect(sleeps).toEqual([500, 1000, 2000]);
    });

    it("reports rateLimited when 429 persists, and caps a huge Retry-After", async () => {
      const { adapter, sleeps } = setup(json({}, 429, { "Retry-After": "3600" }));
      expect(await kindOf(adapter.listOrders({ page: 1 }))).toBe("rateLimited");
      expect(sleeps).toEqual([60_000, 60_000, 60_000]);
    });

    it("retries network failures and timeouts, then reports unreachable", async () => {
      const timeout = new DOMException("The operation timed out.", "TimeoutError");
      const { adapter, calls } = setup(new TypeError("fetch failed"), timeout);
      expect(await kindOf(adapter.listOrders({ page: 1 }))).toBe("unreachable");
      expect(calls).toHaveLength(4);
    });

    it("tries once when retries are off (Test connection, with someone waiting)", async () => {
      const failing = setupWith({ retries: 0 }, new TypeError("fetch failed"));
      expect(await kindOf(failing.adapter.listOrders({ page: 1 }))).toBe("unreachable");
      expect(failing.calls).toHaveLength(1);
      expect(failing.sleeps).toEqual([]);
    });

    it("does not retry a 401", async () => {
      const { adapter, calls } = setup(json(error401, 401));
      expect(await kindOf(adapter.listOrders({ page: 1 }))).toBe("unauthorized");
      expect(calls).toHaveLength(1);
    });
  });

  describe("errors", () => {
    it.each([
      ["401", json(error401, 401), "unauthorized"],
      ["403", json({ code: "woocommerce_rest_cannot_view" }, 403), "unauthorized"],
      ["404 HTML page", html(404), "notWooCommerce"],
      [
        "404 rest_no_route (WordPress without WooCommerce)",
        json(errorNoRoute, 404),
        "notWooCommerce",
      ],
      ["200 HTML page", html(200), "notWooCommerce"],
      ["a body that fails the schema", json([{ id: "not a number" }]), "badResponse"],
      ["a 400", json({ code: "rest_invalid_param" }, 400), "badResponse"],
    ] as const)("maps %s to %s", async (_label, reply, kind) => {
      expect(await kindOf(setup(reply).adapter.listOrders({ page: 1 }))).toBe(kind);
    });

    it("never follows a redirect: the URL must be the store itself", async () => {
      // A redirect could lead off the https-only store URL, e.g. to an internal address.
      const redirect = new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest" },
      });
      const { adapter, calls } = setup(redirect);
      expect(await kindOf(adapter.ping())).toBe("notWooCommerce");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init.redirect).toBe("manual");
    });

    it("reports a non-WooCommerce site on ping", async () => {
      expect(await kindOf(setup(html(200)).adapter.ping())).toBe("notWooCommerce");
      expect(await kindOf(setup(json({ namespace: "wp/v2" })).adapter.ping())).toBe(
        "notWooCommerce",
      );
    });

    it("reports wrong credentials on ping", async () => {
      const { adapter } = setup(json({ namespace: "wc/v3", routes: {} }), json(error401, 401));
      expect(await kindOf(adapter.ping())).toBe("unauthorized");
    });

    it("maps every kind to an errors.sync message key", () => {
      expect(storeErrorMessageKey("unauthorized")).toBe("errors.sync.unauthorized");
      expect(new StoreError("unreachable").messageKey).toBe("errors.sync.unreachable");
    });
  });

  describe("logging", () => {
    it("logs method, path, status and duration for every attempt", async () => {
      const { adapter, logs } = setup(json({}, 429, { "Retry-After": "1" }), json(orders));
      await adapter.listOrders({ page: 1 });
      expect(logs).toHaveLength(2);
      expect(logs[0]).toMatchObject({
        method: "GET",
        path: "/wp-json/wc/v3/orders",
        status: 429,
        attempt: 1,
      });
      expect(logs[1]).toMatchObject({ status: 200, attempt: 2 });
      expect(typeof logs[1]?.durationMs).toBe("number");
    });

    it("never logs or throws credentials or customer data", async () => {
      const basic = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString(
        "base64",
      );
      const forbidden = [
        config.consumerKey,
        config.consumerSecret,
        basic,
        "ana@example.test",
        "Lopez",
      ];
      const outcomes: unknown[] = [];
      const logs: StoreRequestLog[] = [];

      for (const reply of [
        json(orders),
        json(error401, 401),
        html(503),
        new TypeError("fetch failed"),
      ]) {
        const run = setup(reply);
        outcomes.push(await run.adapter.listOrders({ page: 1 }).catch((e: unknown) => e));
        logs.push(...run.logs);
      }

      const errors = outcomes.filter((o) => o instanceof Error) as Error[];
      expect(errors).toHaveLength(3);
      const text =
        JSON.stringify(logs) + errors.map((e) => `${e.message} ${JSON.stringify(e)}`).join();
      for (const value of forbidden) expect(text).not.toContain(value);
    });
  });
});

// Opt-in: `WOO_LIVE=1 pnpm --filter @woolrus/core test -- adapters/woocommerce` with `pnpm stack:up`.
describe.skipIf(!process.env.WOO_LIVE)("WooCommerce HTTP adapter against the dev store", () => {
  const live = createStoreAdapter({
    url: process.env.WOO_URL || "http://localhost:8090",
    consumerKey: process.env.WOO_CONSUMER_KEY || "ck_woolrus_dev_key",
    consumerSecret: process.env.WOO_CONSUMER_SECRET || "cs_woolrus_dev_secret",
  });

  it("pings, reads units and lists one page of orders", async () => {
    await live.ping();
    expect(await live.getUnits()).toEqual({ weight: "lbs", dimension: "in" });
    const page = await live.listOrders({ page: 1 });
    expect(page.totalPages).toBeGreaterThanOrEqual(1);
    expect(page.orders.length).toBeGreaterThan(0);
  });

  it("adds a tracking item through AST, reads it back and matches the real fixture's shape", async () => {
    expect(await live.hasShipmentTracking()).toBe(true);
    const number = `LIVE${Date.now()}`;
    const { trackingId } = await live.addShipmentTracking(17, {
      trackingNumber: number,
      dateShipped: "2026-11-02",
      provider: { name: "USPS", custom: false },
    });
    const items = await live.listShipmentTrackings(17);
    expect(items.find((i) => i.trackingId === trackingId)).toMatchObject({
      provider: "USPS",
      trackingNumber: number,
    });
    await live.deleteShipmentTracking(17, trackingId);
    const left = await live.listShipmentTrackings(17);
    expect(left.some((i) => i.trackingId === trackingId)).toBe(false);
    // Already gone: counts as removed.
    await expect(live.deleteShipmentTracking(17, trackingId)).resolves.toBeUndefined();
  });
});

describe("order notes and completing (recorded fixtures)", () => {
  it("lists every note of the order, parsed", async () => {
    const { adapter, calls } = setup(json(orderNotes));
    const notes = await adapter.listOrderNotes(17);
    expect(calls[0]?.url.pathname).toBe("/wp-json/wc/v3/orders/17/notes");
    expect(notes.length).toBe(orderNotes.length);
    expect(notes[0]).toMatchObject({ id: expect.any(Number), customerNote: expect.any(Boolean) });
  });

  it("posts a note as JSON and returns its id", async () => {
    const { adapter, calls } = setup(json(orderNoteCreated, 201));
    await expect(
      adapter.addOrderNote(17, { note: "Fixture note", customerNote: true }),
    ).resolves.toEqual({ noteId: orderNoteCreated.id });
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      note: "Fixture note",
      customer_note: true,
    });
  });

  it("puts status completed", async () => {
    const { adapter, calls } = setup(json({ id: 17, status: "completed" }));
    await adapter.completeOrder(17);
    expect(calls[0]?.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ status: "completed" });
  });

  it("never retries a write: a 503 is one call and an unreachable error", async () => {
    const { adapter, calls } = setup(json({ code: "x" }, 503));
    expect(await kindOf(adapter.completeOrder(17))).toBe("unreachable");
    expect(calls).toHaveLength(1);
  });

  it("maps 401 to unauthorized, 404 to notFound and another 4xx to rejected", async () => {
    expect(await kindOf(setup(json(error401, 401)).adapter.completeOrder(1))).toBe("unauthorized");
    expect(await kindOf(setup(json(error404, 404)).adapter.completeOrder(1))).toBe("notFound");
    expect(await kindOf(setup(json({ code: "bad" }, 400)).adapter.completeOrder(1))).toBe(
      "rejected",
    );
  });
});

describe("refunds (recorded fixtures)", () => {
  it("lists every refund of the order, parsed, across pages", async () => {
    const { adapter, calls } = setup(
      json(refunds, 200, { "X-WP-TotalPages": "2" }),
      json([], 200, { "X-WP-TotalPages": "2" }),
    );
    const list = await adapter.listRefunds(35);
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/wp-json/wc/v3/orders/35/refunds",
      "/wp-json/wc/v3/orders/35/refunds",
    ]);
    expect(calls[1]?.url.searchParams.get("page")).toBe("2");
    expect(list).toEqual([
      expect.objectContaining({
        id: 38,
        amount: "29.00",
        reason: "Wrong scent [Woolrus R35-1/2]",
        refundedPayment: false,
      }),
      expect.objectContaining({ id: 37, amount: "0.00", reason: "Restock only [Woolrus R35-1/1]" }),
    ]);
  });

  it("posts the amount, reason, flags and lines (shipping as quantity 0) as decimals", async () => {
    const { adapter, calls } = setup(json(refundCreated, 201));
    const refund = await adapter.createRefund(35, {
      amountCents: 2900,
      reason: "Wrong scent [Woolrus R35-1/2]",
      apiRefund: true,
      restockItems: false,
      lineItems: [
        { id: 32, quantity: 1, refundCents: 2205, taxes: [{ id: 1, cents: 195 }] },
        { id: 33, quantity: 0, refundCents: 500, taxes: [] },
      ],
    });
    expect(refund).toMatchObject({ id: 38, amount: "29.00" });
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.url.pathname).toBe("/wp-json/wc/v3/orders/35/refunds");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      amount: "29.00",
      reason: "Wrong scent [Woolrus R35-1/2]",
      api_refund: true,
      // wc/v3 reads `api_restock`; a missing one means "restock" (RestApiParameterUtil).
      api_restock: false,
      line_items: [
        {
          id: 32,
          quantity: 1,
          refund_total: "22.05",
          refund_tax: [{ id: 1, refund_total: "1.95" }],
        },
        { id: 33, quantity: 0, refund_total: "5.00", refund_tax: [] },
      ],
    });
  });

  it("reads WooCommerce's refusal (a 500 with its code) as rejected, other 5xx as unreachable", async () => {
    const input = {
      amountCents: 800,
      reason: "x",
      apiRefund: true,
      restockItems: false,
      lineItems: [],
    };
    const declined = setup(json(refundDeclined, 500));
    expect(await kindOf(declined.adapter.createRefund(35, input))).toBe("rejected");
    expect(declined.calls).toHaveLength(1);
    const down = setup(json({ code: "internal_server_error" }, 500));
    expect(await kindOf(down.adapter.createRefund(35, input))).toBe("unreachable");
    expect(down.calls).toHaveLength(1);
    expect(await kindOf(setup(html(502)).adapter.createRefund(35, input))).toBe("unreachable");
  });
});

describe("AST shipment tracking (recorded fixtures)", () => {
  const root = "/wp-json/wc-shipment-tracking/v3";

  it("sees the plugin by its namespace index, and its absence as false", async () => {
    const present = setup(json(shipmentIndex));
    await expect(present.adapter.hasShipmentTracking()).resolves.toBe(true);
    expect(present.calls[0]?.url.pathname).toBe(root);
    await expect(setup(json(errorNoRoute, 404)).adapter.hasShipmentTracking()).resolves.toBe(false);
  });

  it("doesn't take a store that is down for a store without the plugin", async () => {
    expect(
      await kindOf(
        setupWith({ retries: 0 }, json({ code: "x" }, 503)).adapter.hasShipmentTracking(),
      ),
    ).toBe("unreachable");
    expect(await kindOf(setup(json(error401, 401)).adapter.hasShipmentTracking())).toBe(
      "unauthorized",
    );
  });

  it("lists an order's items, parsed; a custom provider reads back with no name", async () => {
    const { adapter, calls } = setup(json(shipments));
    const items = await adapter.listShipmentTrackings(17);
    expect(calls[0]?.url.pathname).toBe(`${root}/orders/17/shipment-trackings`);
    expect(items).toEqual([
      expect.objectContaining({ provider: "USPS", trackingNumber: "9400111899223344556677" }),
      expect.objectContaining({
        provider: "",
        trackingNumber: "AF123",
        link: "https://acme.test/track/AF123",
      }),
    ]);
  });

  it("posts a known provider by name and returns the item's id", async () => {
    const { adapter, calls } = setup(json(shipmentCreated, 201));
    await expect(
      adapter.addShipmentTracking(17, {
        trackingNumber: "9400111899223344556677",
        dateShipped: "2026-11-02",
        provider: { name: "USPS", custom: false },
      }),
    ).resolves.toEqual({ trackingId: shipmentCreated.tracking_id });
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.url.pathname).toBe(`${root}/orders/17/shipment-trackings`);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      tracking_number: "9400111899223344556677",
      date_shipped: "2026-11-02",
      tracking_provider: "USPS",
    });
  });

  it("posts an unknown carrier as a custom provider, with its link only when there is one", async () => {
    const { adapter, calls } = setup(json(shipmentCreatedCustom, 201));
    await adapter.addShipmentTracking(17, {
      trackingNumber: "AF123",
      dateShipped: "2026-11-02",
      provider: { name: "Acme Freight", custom: true, link: "https://acme.test/track/AF123" },
    });
    await adapter.addShipmentTracking(17, {
      trackingNumber: "AF124",
      dateShipped: "2026-11-02",
      provider: { name: "Acme Freight", custom: true, link: null },
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      tracking_number: "AF123",
      date_shipped: "2026-11-02",
      custom_tracking_provider: "Acme Freight",
      custom_tracking_link: "https://acme.test/track/AF123",
    });
    expect(JSON.parse(String(calls[1]?.init.body))).not.toHaveProperty("custom_tracking_link");
  });

  it("deletes an item by its id; one already gone counts as removed, a missing plugin doesn't", async () => {
    const id = shipmentCreated.tracking_id;
    const { adapter, calls } = setup(json(shipmentCreated));
    await expect(adapter.deleteShipmentTracking(17, id)).resolves.toBeUndefined();
    expect(calls[0]?.init.method).toBe("DELETE");
    expect(calls[0]?.url.pathname).toBe(`${root}/orders/17/shipment-trackings/${id}`);
    await expect(
      setup(json(shipmentGone, 404)).adapter.deleteShipmentTracking(17, id),
    ).resolves.toBeUndefined();
    expect(
      await kindOf(setup(json(errorNoRoute, 404)).adapter.deleteShipmentTracking(17, id)),
    ).toBe("trackingUnavailable");
  });

  it("maps a missing route to trackingUnavailable, a missing order to notFound, a bad body to rejected", async () => {
    const item = {
      trackingNumber: "1",
      dateShipped: "2026-11-02",
      provider: { name: "USPS", custom: false as const },
    };
    expect(await kindOf(setup(json(errorNoRoute, 404)).adapter.listShipmentTrackings(17))).toBe(
      "trackingUnavailable",
    );
    expect(await kindOf(setup(json(errorNoRoute, 404)).adapter.addShipmentTracking(17, item))).toBe(
      "trackingUnavailable",
    );
    expect(
      await kindOf(setup(json(shipmentNoOrder, 404)).adapter.listShipmentTrackings(99999)),
    ).toBe("notFound");
    expect(
      await kindOf(setup(json(shipmentRejected, 400)).adapter.addShipmentTracking(17, item)),
    ).toBe("rejected");
  });

  it("never retries adding an item", async () => {
    const { adapter, calls } = setup(json({ code: "x" }, 503));
    await kindOf(
      adapter.addShipmentTracking(17, {
        trackingNumber: "1",
        dateShipped: "2026-11-02",
        provider: { name: "USPS", custom: false },
      }),
    );
    expect(calls).toHaveLength(1);
  });
});
