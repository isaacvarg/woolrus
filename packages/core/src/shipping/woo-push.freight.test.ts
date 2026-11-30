import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { StoreError } from "../adapters/woocommerce/errors";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { pushNoteEarly, pushToWoo } from "./woo-push";

// SPEC-freight "Picked up": woo.push for a picked-up freight order. The BOL is the tracking number,
// as an AST item when tracking is on and the carrier has an AST provider, otherwise one tracking
// note; then unposted notes, then Completed. A replay posts nothing twice.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const switchTracking = (on: boolean) =>
  db.settings.upsert({
    where: { id: 1 },
    create: { id: 1, wooTrackingEnabled: on },
    update: { wooTrackingEnabled: on },
  });

const pickedUpAt = new Date("2026-11-27T22:15:00Z");

/** A picked-up freight order that exists in the fake store, waiting for its push. */
async function pickedUp(
  store: FakeStoreAdapter,
  carrier: { trackingUrl?: string; astProvider?: string } = {},
) {
  const woo = store.addOrder();
  const zone = await db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });
  const { order } = await createOrder(db, {
    zoneId: zone.id,
    status: "COMPLETED",
    lines: [{ quantity: 1, pickStatus: "PICKED" }],
    packages: [{ pallet: true, weightOz: 8000, items: [{ line: 0, quantity: 1 }] }],
  });
  const dds = await db.freightCarrier.create({ data: { name: "DDS Freight", ...carrier } });
  await db.freightBooking.create({
    data: {
      orderId: order.id,
      currency: "USD",
      status: "PICKED_UP",
      carrierId: dds.id,
      costCents: 42_500,
      bolNumber: "BOL-104233",
      bookedAt: pickedUpAt,
      pickedUpAt,
    },
  });
  await db.order.update({
    where: { id: order.id },
    data: { wooOrderId: woo.id, wooPushStatus: "PENDING" },
  });
  return { orderId: order.id, wooId: woo.id };
}

const posts = (store: FakeStoreAdapter) =>
  store.calls.map((c) => c.method).filter((m) => m.startsWith("add") || m === "completeOrder");
const state = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

describe("woo.push for freight, tracking off", () => {
  it("posts one tracking note with the carrier, BOL and tracking link, then notes, then completes", async () => {
    const store = new FakeStoreAdapter();
    const { orderId, wooId } = await pickedUp(store, {
      trackingUrl: "https://track.dds.example/?pro={bol}",
      astProvider: "DDS",
    });
    await db.note.create({ data: { orderId, content: "Dock 4", visibility: "INTERNAL" } });

    await expect(pushToWoo(db, store, { orderId })).resolves.toEqual({ outcome: "succeeded" });

    expect(posts(store)).toEqual(["addOrderNote", "addOrderNote", "completeOrder"]);
    const [tracking] = store.notesOf(wooId);
    expect(tracking).toMatchObject({ customer_note: true });
    expect(tracking?.note).toContain("DDS Freight");
    expect(tracking?.note).toContain("BOL-104233");
    expect(tracking?.note).toContain("https://track.dds.example/?pro=BOL-104233");
    expect(store.calls.some((c) => /tracking/i.test(c.method))).toBe(false);
    expect((await store.getOrder(wooId))?.status).toBe("completed");
    expect(await state(orderId)).toMatchObject({ wooPushStatus: "SUCCEEDED" });
    expect((await state(orderId)).wooTrackingNoteId).toBe(tracking?.id);
  });

  it("leaves the link out when the carrier has no tracking URL", async () => {
    const store = new FakeStoreAdapter();
    const { orderId, wooId } = await pickedUp(store);
    await pushToWoo(db, store, { orderId });
    const note = store.notesOf(wooId)[0]?.note ?? "";
    expect(note).toContain("DDS Freight, BOL BOL-104233");
    expect(note).not.toContain("http");
  });
});

describe("woo.push for freight, tracking on", () => {
  it("adds one AST item with the BOL under the carrier's provider, and no tracking note", async () => {
    const store = new FakeStoreAdapter();
    const { orderId, wooId } = await pickedUp(store, { astProvider: "Dayton Freight" });
    await switchTracking(true);

    await pushToWoo(db, store, { orderId });

    expect(posts(store)).toEqual(["addShipmentTracking", "completeOrder"]);
    expect(store.calls.find((c) => c.method === "addShipmentTracking")?.args[1]).toEqual({
      trackingNumber: "BOL-104233",
      dateShipped: "2026-11-27",
      provider: { name: "Dayton Freight", custom: false },
    });
    expect(store.notesOf(wooId)).toHaveLength(0);
    expect(await state(orderId)).toMatchObject({ wooPushStatus: "SUCCEEDED" });
  });

  it("falls back to the tracking note when the carrier has no AST provider", async () => {
    const store = new FakeStoreAdapter();
    const { orderId, wooId } = await pickedUp(store);
    await switchTracking(true);

    await pushToWoo(db, store, { orderId });

    expect(posts(store)).toEqual(["addOrderNote", "completeOrder"]);
    expect(store.notesOf(wooId)[0]?.note).toContain("BOL-104233");
    expect(store.calls.some((c) => /tracking/i.test(c.method))).toBe(false);
  });
});

describe("woo.push for freight, replays (fake store)", () => {
  it.each([
    ["the AST item", { astProvider: "DDS" }, true, "completeOrder"],
    ["the tracking note", {}, false, "completeOrder"],
  ] as const)(
    "posts %s once when the job dies and runs again",
    async (_what, carrier, tracking, dies) => {
      const store = new FakeStoreAdapter();
      const { orderId, wooId } = await pickedUp(store, carrier);
      await switchTracking(tracking);
      await db.note.create({ data: { orderId, content: "Liftgate", visibility: "CUSTOMER" } });
      store.failNext(dies, new StoreError("unreachable", "boom"));
      await expect(pushToWoo(db, store, { orderId })).rejects.toBeInstanceOf(StoreError);

      await pushToWoo(db, store, { orderId });

      expect(store.trackingsOf(wooId)).toHaveLength(tracking ? 1 : 0);
      expect(store.notesOf(wooId)).toHaveLength(tracking ? 1 : 2);
      expect(await state(orderId)).toMatchObject({
        wooPushStatus: "SUCCEEDED",
        wooPushAttempts: 2,
      });
    },
  );

  it("matches an AST item whose response was lost by the BOL", async () => {
    const store = new FakeStoreAdapter();
    const { orderId, wooId } = await pickedUp(store, { astProvider: "DDS" });
    await switchTracking(true);
    store.loseNextTrackingResponse(new StoreError("unreachable", "response lost"));
    await expect(pushToWoo(db, store, { orderId })).rejects.toBeInstanceOf(StoreError);

    await pushToWoo(db, store, { orderId });

    expect(store.trackingsOf(wooId).map((t) => t.tracking_number)).toEqual(["BOL-104233"]);
  });

  it("matches a tracking note whose response was lost", async () => {
    const store = new FakeStoreAdapter();
    const { orderId, wooId } = await pickedUp(store);
    store.loseNextNoteResponse(new StoreError("unreachable", "response lost"));
    await expect(pushToWoo(db, store, { orderId })).rejects.toBeInstanceOf(StoreError);

    await pushToWoo(db, store, { orderId });

    expect(store.notesOf(wooId)).toHaveLength(1);
  });
});

describe("woo.push for freight, escaping", () => {
  it("posts the BOL and carrier in the tracking note as plain text", async () => {
    const store = new FakeStoreAdapter();
    const { orderId, wooId } = await pickedUp(store);
    await db.freightBooking.update({
      where: { orderId },
      data: { bolNumber: "<b>BOL</b>&1" },
    });

    await pushToWoo(db, store, { orderId });

    const note = store.notesOf(wooId)[0]?.note ?? "";
    expect(note).toContain("BOL &lt;b&gt;BOL&lt;/b&gt;&amp;1");
    expect(note).not.toContain("<b>");
  });
});

describe("woo.push and an early customer note at once", () => {
  /** A store whose first notes read is taken at once but answered only on `release`. */
  class SlowFirstRead extends FakeStoreAdapter {
    #reads = 0;
    #release!: () => void;
    readonly released = new Promise<void>((resolve) => {
      this.#release = resolve;
    });
    #listed!: () => void;
    readonly listed = new Promise<void>((resolve) => {
      this.#listed = resolve;
    });
    release() {
      this.#release();
    }
    override async listOrderNotes(orderId: number) {
      const notes = await super.listOrderNotes(orderId);
      if (this.#reads++ === 0) {
        this.#listed();
        await this.released;
      }
      return notes;
    }
  }

  it("posts the customer note once when the early job is mid-post as pickup's push runs", async () => {
    const store = new SlowFirstRead();
    const { orderId, wooId } = await pickedUp(store);
    const note = await db.note.create({
      data: { orderId, content: "Your pallets left today.", visibility: "CUSTOMER" },
    });

    const early = pushNoteEarly(db, store, { orderId, noteId: note.id });
    await store.listed;
    const push = pushToWoo(db, store, { orderId });
    await new Promise((resolve) => setTimeout(resolve, 300));
    store.release();
    await Promise.all([early, push]);

    const customerNotes = store.notesOf(wooId).filter((n) => n.note === "Your pallets left today.");
    expect(customerNotes).toHaveLength(1);
    expect(await state(orderId)).toMatchObject({ wooPushStatus: "SUCCEEDED" });
  });
});
