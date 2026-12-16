import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { coverBoxes, createLinkedLabel, labelsByBox, setBoxTracking } from "../../test/labels";
import { StoreError } from "../adapters/woocommerce/errors";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { createStoreAdapter } from "../adapters/woocommerce/http";
import { noteText, pushToWoo } from "./woo-push";

// The woo.push job with tracking off (SPEC-shipping success criteria 4, 6 and 7).

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

/** A shipped order that exists in the fake store, with one tracked label per package. */
async function shipped(store: FakeStoreAdapter, numbers: string[] = ["9400111"]) {
  const woo = store.addOrder();
  const built = await createOrder(db, {
    status: "COMPLETED",
    packages: numbers.map(() => ({ label: "ACTIVE" as const })),
  });
  for (const [i, pkg] of built.packages.entries()) {
    await setBoxTracking(db, pkg.id, numbers[i] as string);
  }
  const order = await db.order.update({
    where: { id: built.order.id },
    data: { wooOrderId: woo.id, wooPushStatus: "PENDING" },
  });
  return { order, wooId: woo.id };
}

const addNote = async (
  orderId: string,
  content: string,
  visibility: "INTERNAL" | "CUSTOMER",
  authorId?: string,
) => db.note.create({ data: { orderId, content, visibility, authorId } });

const state = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const methods = (store: FakeStoreAdapter) => store.calls.map((c) => c.method);

describe("pushToWoo tracking off", () => {
  it("posts the tracking note, then every note, then completes, and records SUCCEEDED", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store, ["1Z999", "9400111"]);
    const author = await createActor(db, ["PACKER"]);
    await addNote(order.id, "Customer <b>hi</b>", "CUSTOMER");
    await addNote(order.id, "Careful with glass", "INTERNAL", author.userId ?? undefined);

    await expect(pushToWoo(db, store, { orderId: order.id })).resolves.toEqual({
      outcome: "succeeded",
    });

    expect(methods(store).filter((m) => m.startsWith("add") || m === "completeOrder")).toEqual([
      "addOrderNote",
      "addOrderNote",
      "addOrderNote",
      "completeOrder",
    ]);
    const notes = store.notesOf(wooId);
    expect(notes[0]).toMatchObject({ customer_note: true });
    expect(notes[0]?.note).toContain("Package 1: USPS 1Z999");
    expect(notes[0]?.note).toContain("Package 2: USPS 9400111");
    expect(notes[0]?.note).not.toMatch(/shipstation/i);
    expect(notes[1]).toMatchObject({ customer_note: true, note: "Customer &lt;b&gt;hi&lt;/b&gt;" });
    expect(notes[2]).toMatchObject({ customer_note: false });
    expect(notes[2]?.note).toMatch(/^\[.+ · Order: .+\] Careful with glass$/);
    expect((await store.getOrder(wooId))?.status).toBe("completed");
    expect(await state(order.id)).toMatchObject({
      wooPushStatus: "SUCCEEDED",
      wooPushError: null,
      wooPushAttempts: 1,
    });
    expect((await state(order.id)).wooPushedAt).not.toBeNull();
    expect((await db.note.findMany()).every((n) => n.wooNoteId !== null)).toBe(true);
    expect(await db.auditEvent.count({ where: { action: "woo.push" } })).toBe(1);
  });

  it("makes no tracking-plugin call and posts the tracking note once across a rerun", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store);
    await pushToWoo(db, store, { orderId: order.id });
    await db.order.update({ where: { id: order.id }, data: { wooPushStatus: "PENDING" } });
    await pushToWoo(db, store, { orderId: order.id });
    expect(store.notesOf(wooId)).toHaveLength(1);
    expect(methods(store).some((m) => /tracking/i.test(m))).toBe(false);
  });

  it("skips an order that isn't waiting for a push", async () => {
    const store = new FakeStoreAdapter();
    const { order } = await shipped(store);
    await db.order.update({ where: { id: order.id }, data: { wooPushStatus: "SUCCEEDED" } });
    await expect(pushToWoo(db, store, { orderId: order.id })).resolves.toEqual({
      outcome: "skipped",
    });
    expect(store.calls).toHaveLength(0);
  });
});

describe("pushToWoo idempotency (SRS §7.1 #8)", () => {
  it.each(["listOrderNotes", "addOrderNote", "completeOrder"] as const)(
    "a job that died at %s and runs again posts nothing twice",
    async (dies) => {
      const store = new FakeStoreAdapter();
      const { order, wooId } = await shipped(store);
      await addNote(order.id, "Internal one", "INTERNAL");
      await addNote(order.id, "For the customer", "CUSTOMER");
      store.failNext(dies, new StoreError("unreachable", "boom"));
      await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);

      await pushToWoo(db, store, { orderId: order.id });

      const texts = store.notesOf(wooId).map((n) => n.note);
      expect(new Set(texts).size).toBe(texts.length);
      expect(texts).toHaveLength(3);
      expect(await state(order.id)).toMatchObject({
        wooPushStatus: "SUCCEEDED",
        wooPushAttempts: 2,
      });
    },
  );

  it("matches a note whose response was lost instead of posting it again", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store);
    await addNote(order.id, "Internal one", "INTERNAL");
    store.loseNextNoteResponse(new StoreError("unreachable", "response lost"));
    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);
    expect(store.notesOf(wooId)).toHaveLength(1);

    await pushToWoo(db, store, { orderId: order.id });

    expect(store.notesOf(wooId)).toHaveLength(2);
    expect((await state(order.id)).wooTrackingNoteId).toBe(store.notesOf(wooId)[0]?.id);
  });

  it("gives two identical notes a store note each", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store);
    await addNote(order.id, "same", "CUSTOMER");
    await addNote(order.id, "same", "CUSTOMER");
    await pushToWoo(db, store, { orderId: order.id });
    expect(store.notesOf(wooId).filter((n) => n.note === "same")).toHaveLength(2);
  });
});

describe("pushToWoo failures (FR-SHIP-07)", () => {
  it("keeps the order PENDING with the error while the store is down, then succeeds", async () => {
    const store = new FakeStoreAdapter();
    const { order } = await shipped(store);
    store.failNext("listOrderNotes", new StoreError("unreachable", "down"));

    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);
    expect(await state(order.id)).toMatchObject({
      status: "COMPLETED",
      wooPushStatus: "PENDING",
      wooPushError: "errors.sync.unreachable",
    });

    await pushToWoo(db, store, { orderId: order.id });
    expect(await state(order.id)).toMatchObject({ wooPushStatus: "SUCCEEDED", wooPushError: null });
  });

  it("ends FAILED at once on unauthorized, leaving the order Completed", async () => {
    const store = new FakeStoreAdapter();
    const { order } = await shipped(store);
    store.failNext("listOrderNotes", new StoreError("unauthorized", "401", 401));

    await expect(pushToWoo(db, store, { orderId: order.id })).resolves.toEqual({
      outcome: "failed",
      messageKey: "errors.sync.unauthorized",
    });
    expect(await state(order.id)).toMatchObject({
      status: "COMPLETED",
      wooPushStatus: "FAILED",
      wooPushError: "errors.sync.unauthorized",
    });
    expect(await db.auditEvent.count({ where: { action: "woo.push.failed" } })).toBe(1);
  });

  it.each(["notFound", "rejected"] as const)("ends FAILED at once on %s", async (kind) => {
    const store = new FakeStoreAdapter();
    const { order } = await shipped(store);
    store.failNext("completeOrder", new StoreError(kind, "no"));
    const result = await pushToWoo(db, store, { orderId: order.id });
    expect(result.outcome).toBe("failed");
    expect((await state(order.id)).wooPushStatus).toBe("FAILED");
  });

  it("ends FAILED when the last attempt still fails transiently", async () => {
    const store = new FakeStoreAdapter();
    const { order } = await shipped(store);
    store.failNext("listOrderNotes", new StoreError("rateLimited", "429", 429));
    await expect(
      pushToWoo(db, store, { orderId: order.id }, { finalAttempt: true }),
    ).resolves.toMatchObject({ outcome: "failed" });
    expect((await state(order.id)).wooPushStatus).toBe("FAILED");
  });

  it("retries an unexpected error, and ends FAILED with a generic reason on the last attempt", async () => {
    const store = new FakeStoreAdapter();
    const { order } = await shipped(store);
    vi.spyOn(store, "listOrderNotes").mockRejectedValueOnce(new TypeError("boom"));
    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(TypeError);
    expect((await state(order.id)).wooPushStatus).toBe("PENDING");

    vi.spyOn(store, "listOrderNotes").mockRejectedValueOnce(new TypeError("boom"));
    await expect(
      pushToWoo(db, store, { orderId: order.id }, { finalAttempt: true }),
    ).resolves.toEqual({ outcome: "failed", messageKey: "errors.internal" });
    expect(await state(order.id)).toMatchObject({
      wooPushStatus: "FAILED",
      wooPushError: "errors.internal",
    });
  });

  it("fails permanently when WooCommerce isn't configured", async () => {
    const store = new FakeStoreAdapter();
    const { order } = await shipped(store);
    await expect(pushToWoo(db, null, { orderId: order.id })).resolves.toMatchObject({
      outcome: "failed",
    });
  });
});

describe("noteText", () => {
  const base = {
    id: "n",
    visibility: "INTERNAL" as const,
    content: "a & b",
    authorName: null,
    target: { kind: "item" as const, id: "i", label: "Lavender soap ×2" },
    attachments: { photos: 2, voice: 1 },
    createdAt: new Date(),
  };
  it("prefixes internal notes, escapes markup and counts attachments", () => {
    expect(noteText({ ...base, authorName: "Ana" })).toBe(
      "[Ana · Line: Lavender soap ×2] a &amp; b\n(2 photos, 1 voice memo in Woolrus)",
    );
  });
});

describe("pushToWoo tracking on (SPEC-shipping success criteria 3, 6 and 7)", () => {
  const switchOn = () =>
    db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, wooTrackingEnabled: true },
      update: { wooTrackingEnabled: true },
    });

  const carriers = async (orderId: string, codes: string[]) => {
    const labels = await labelsByBox(db, orderId);
    for (const [i, label] of labels.entries()) {
      await db.shippingLabel.update({ where: { id: label.id }, data: { carrierCode: codes[i] } });
    }
  };

  it("adds one item per label with the right provider, then notes, then completes", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store, ["9400111", "1Z999", "AF123"]);
    await carriers(order.id, ["usps", "ups", "acme_freight"]);
    const acme = await db.shippingCarrier.create({
      data: {
        provider: "SHIPSTATION",
        externalId: "se-acme",
        code: "acme_freight",
        name: "acme",
        label: "Acme Freight",
        enabled: true,
      },
    });
    await db.shippingLabel.updateMany({
      where: { carrierCode: "acme_freight" },
      data: { carrierId: acme.id },
    });
    await addNote(order.id, "Careful", "INTERNAL");
    await switchOn();

    await expect(pushToWoo(db, store, { orderId: order.id })).resolves.toEqual({
      outcome: "succeeded",
    });

    expect(methods(store).filter((m) => m.startsWith("add") || m === "completeOrder")).toEqual([
      "addShipmentTracking",
      "addShipmentTracking",
      "addShipmentTracking",
      "addOrderNote",
      "completeOrder",
    ]);
    const added = store.calls
      .filter((c) => c.method === "addShipmentTracking")
      .map((c) => c.args[1]);
    expect(added).toEqual([
      {
        trackingNumber: "9400111",
        dateShipped: expect.any(String),
        provider: { name: "USPS", custom: false },
      },
      {
        trackingNumber: "1Z999",
        dateShipped: expect.any(String),
        provider: { name: "UPS", custom: false },
      },
      {
        trackingNumber: "AF123",
        dateShipped: expect.any(String),
        provider: { name: "Acme Freight", custom: true, link: null },
      },
    ]);
    const names = added.map((a) => (a as { provider: { name: string } }).provider.name);
    expect(names.join("|")).not.toMatch(/shipstation|,/i);
    expect(store.trackingsOf(wooId).map((t) => t.tracking_number)).toEqual([
      "9400111",
      "1Z999",
      "AF123",
    ]);
    // No tracking note while the plugin carries the numbers; the one note is the staff note.
    expect(store.notesOf(wooId)).toHaveLength(1);
    const links = await db.shippingLabelPackage.findMany();
    expect(links.every((l) => l.wooTrackingId !== null)).toBe(true);
    expect(await state(order.id)).toMatchObject({
      wooPushStatus: "SUCCEEDED",
      wooTrackingNoteId: null,
    });
  });

  it("adds nothing twice when the job dies after any call and runs again", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store, ["9400111", "1Z999"]);
    await switchOn();
    store.failNext("completeOrder", new StoreError("unreachable", "boom"));
    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);
    await pushToWoo(db, store, { orderId: order.id });

    expect(store.trackingsOf(wooId)).toHaveLength(2);
    expect(methods(store).filter((m) => m === "addShipmentTracking")).toHaveLength(2);
    expect(await state(order.id)).toMatchObject({ wooPushStatus: "SUCCEEDED" });
  });

  it("matches an item whose response was lost by its tracking number", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store, ["9400111", "1Z999"]);
    await switchOn();
    store.loseNextTrackingResponse(new StoreError("unreachable", "response lost"));
    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);
    await pushToWoo(db, store, { orderId: order.id });

    expect(store.trackingsOf(wooId).map((t) => t.tracking_number)).toEqual(["9400111", "1Z999"]);
    const links = await db.shippingLabelPackage.findMany({
      orderBy: { package: { number: "asc" } },
    });
    expect(links.map((l) => l.wooTrackingId)).toEqual(
      store.trackingsOf(wooId).map((t) => t.tracking_id),
    );
  });

  it("fails the push permanently when the plugin was removed while the switch is on", async () => {
    const store = new FakeStoreAdapter();
    store.setShipmentTrackingPlugin(false);
    const { order, wooId } = await shipped(store);
    await switchOn();

    await expect(pushToWoo(db, store, { orderId: order.id })).resolves.toEqual({
      outcome: "failed",
      messageKey: "errors.sync.trackingUnavailable",
    });
    expect(await state(order.id)).toMatchObject({
      wooPushStatus: "FAILED",
      wooPushError: "errors.sync.trackingUnavailable",
    });
    expect(store.notesOf(wooId)).toHaveLength(0);
    expect((await store.getOrder(wooId))?.status).not.toBe("completed");
    expect(await db.auditEvent.count({ where: { action: "woo.push.failed" } })).toBe(1);
  });
});

describe("pushToWoo after a re-ship (SPEC-shipping A1-7)", () => {
  const NOTE = "Labels voided and order sent back to QA by Ana: Faster service";
  const replaced = /^The earlier tracking numbers for this order are no longer used\.\n/;

  const tracking = (on: boolean) =>
    db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, wooTrackingEnabled: on },
      update: { wooTrackingEnabled: on },
    });

  /** What reopening and shipping again leaves: the old labels dead, a new one on the first box. */
  async function reship(
    orderId: string,
    number: string,
    members = [orderId],
    dead: "VOIDED" | "WRITTEN_OFF" = "VOIDED",
  ) {
    const old = await labelsByBox(db, orderId);
    await db.shippingLabel.updateMany({ where: { orderId }, data: { status: dead } });
    await createLinkedLabel(db, {
      orderId,
      packageIds: [old[0]?.packages[0]?.packageId as string],
      trackingNumbers: [number],
    });
    for (const id of members) {
      await addNote(id, NOTE, "INTERNAL");
      await db.order.update({
        where: { id },
        data: { wooPushStatus: "PENDING", wooTrackingNoteId: null },
      });
    }
    return old.map((l) => l.id);
  }

  const numbersOf = (store: FakeStoreAdapter, wooId: number) =>
    store.trackingsOf(wooId).map((t) => t.tracking_number);
  const reopenNotes = (store: FakeStoreAdapter, wooId: number) =>
    store.notesOf(wooId).filter((n) => n.note.includes(NOTE));

  it("tracking on: deletes the old items, adds the new one, and a retry repeats nothing", async () => {
    const store = new FakeStoreAdapter();
    await tracking(true);
    const { order, wooId } = await shipped(store, ["OLD1", "OLD2"]);
    await pushToWoo(db, store, { orderId: order.id });
    const [first] = await reship(order.id, "NEW1");
    // Removed by hand in the store: counts as removed.
    const gone = store.trackingsOf(wooId)[1]?.tracking_id as string;
    await store.deleteShipmentTracking(wooId, gone);
    store.calls.length = 0;

    store.failNext("completeOrder", new StoreError("unreachable", "boom"));
    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);
    await pushToWoo(db, store, { orderId: order.id });

    expect(numbersOf(store, wooId)).toEqual(["NEW1"]);
    expect(methods(store).filter((m) => m === "deleteShipmentTracking")).toHaveLength(1);
    expect(methods(store).filter((m) => m === "addShipmentTracking")).toHaveLength(1);
    expect(reopenNotes(store, wooId)).toHaveLength(1);
    const labels = await db.shippingLabel.findMany({ include: { packages: true } });
    for (const l of labels) {
      expect(l.wooTrackingRemovedAt !== null).toBe(l.status === "VOIDED");
      expect(l.packages[0]?.wooTrackingId).not.toBeNull();
    }
    expect(labels.some((l) => l.id === first)).toBe(true);
  });

  it("tracking off: posts one new note that retires the earlier numbers", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store, ["OLD1"]);
    await pushToWoo(db, store, { orderId: order.id });
    await reship(order.id, "NEW1");

    store.failNext("completeOrder", new StoreError("unreachable", "boom"));
    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);
    await pushToWoo(db, store, { orderId: order.id });

    const notes = store.notesOf(wooId).filter((n) => n.customer_note);
    expect(notes).toHaveLength(2);
    expect(notes[0]?.note).not.toMatch(replaced);
    expect(notes[1]?.note).toMatch(replaced);
    expect(notes[1]?.note).toContain("Package 1: USPS NEW1");
    expect(notes[1]?.note).not.toContain("OLD1");
    expect(reopenNotes(store, wooId)).toHaveLength(1);
  });

  it("doesn't mention earlier numbers when the dead label never reached the customer", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await shipped(store, ["OLD1"]);
    await reship(order.id, "NEW1");
    await pushToWoo(db, store, { orderId: order.id });
    expect(store.notesOf(wooId)[0]?.note).toMatch(/^Your order has shipped:/);
  });

  it.each(["only sent back", "shipped again too"])(
    "a push overtaken by a send-back, %s, doesn't stand for the next one",
    async (how) => {
      const store = new FakeStoreAdapter();
      const { order, wooId } = await shipped(store, ["OLD1"]);
      await db.order.update({ where: { id: order.id }, data: { completedAt: new Date(1000) } });
      const ship = async () => {
        await reship(order.id, "NEW1");
        await db.order.update({
          where: { id: order.id },
          data: { status: "COMPLETED", completedAt: new Date(2000) },
        });
      };
      const complete = store.addOrderNote.bind(store);
      vi.spyOn(store, "addOrderNote").mockImplementationOnce(async (...args) => {
        await db.order.update({
          where: { id: order.id },
          data: { status: "QA", completedAt: null, wooTrackingNoteId: null },
        });
        if (how === "shipped again too") await ship();
        return complete(...args);
      });

      expect(await pushToWoo(db, store, { orderId: order.id })).toEqual({ outcome: "skipped" });
      expect(await state(order.id)).toMatchObject({
        wooTrackingNoteId: null,
        wooPushStatus: "PENDING",
      });

      if (how === "only sent back") await ship();
      await pushToWoo(db, store, { orderId: order.id });
      expect(store.notesOf(wooId).filter((n) => n.note.includes("NEW1"))).toHaveLength(1);
      expect(await state(order.id)).toMatchObject({ wooPushStatus: "SUCCEEDED" });
    },
  );

  it.each(["unauthorized", "unreachable"] as const)(
    "a push overtaken by a re-ship that then fails (%s) leaves the new one pending",
    async (kind) => {
      const store = new FakeStoreAdapter();
      const { order } = await shipped(store, ["OLD1"]);
      await db.order.update({ where: { id: order.id }, data: { completedAt: new Date(1000) } });
      vi.spyOn(store, "addOrderNote").mockImplementationOnce(async () => {
        await reship(order.id, "NEW1");
        await db.order.update({ where: { id: order.id }, data: { completedAt: new Date(2000) } });
        throw new StoreError(kind, "boom");
      });
      const run = pushToWoo(db, store, { orderId: order.id });
      if (kind === "unauthorized") expect(await run).toEqual({ outcome: "skipped" });
      else await expect(run).rejects.toBeInstanceOf(StoreError);
      expect(await state(order.id)).toMatchObject({ wooPushStatus: "PENDING", wooPushError: null });
      expect(await db.auditEvent.count({ where: { action: "woo.push.failed" } })).toBe(0);
    },
  );

  it.each([true, false])(
    "retires a written-off label's number too (tracking on: %s)",
    async (on) => {
      const store = new FakeStoreAdapter();
      await tracking(on);
      const { order, wooId } = await shipped(store, ["OLD1"]);
      await pushToWoo(db, store, { orderId: order.id });
      await reship(order.id, "NEW1", [order.id], "WRITTEN_OFF");
      await pushToWoo(db, store, { orderId: order.id });
      if (on) expect(numbersOf(store, wooId)).toEqual(["NEW1"]);
      else {
        const told = store.notesOf(wooId).filter((n) => n.customer_note);
        expect(told.at(-1)?.note).toMatch(replaced);
      }
    },
  );

  it.each([
    ["VOID_REJECTED", false],
    ["VOID_REQUESTED", false],
    ["VOID_REJECTED", true],
    ["VOID_REQUESTED", true],
  ] as const)("still sends the number of a %s label (tracking on: %s)", async (status, on) => {
    const store = new FakeStoreAdapter();
    await tracking(on);
    const { order, wooId } = await shipped(store, ["BOX1", "BOX2"]);
    const [, second] = await labelsByBox(db, order.id);
    await db.shippingLabel.update({ where: { id: second?.id }, data: { status } });
    await pushToWoo(db, store, { orderId: order.id });
    if (on) expect(numbersOf(store, wooId)).toEqual(["BOX1", "BOX2"]);
    else expect(store.notesOf(wooId)[0]?.note).toContain("Package 2: USPS BOX2");
  });

  it("keeps the item of a number that a live label has again", async () => {
    const store = new FakeStoreAdapter();
    await tracking(true);
    const { order, wooId } = await shipped(store, ["SAME"]);
    await pushToWoo(db, store, { orderId: order.id });
    const [before] = store.trackingsOf(wooId);
    await reship(order.id, "SAME");
    await pushToWoo(db, store, { orderId: order.id });
    expect(store.trackingsOf(wooId)).toEqual([before]);
  });

  it.each(["still combined", "split out"])(
    "clears the old item from a combined order's member, %s",
    async (how) => {
      const store = new FakeStoreAdapter();
      await tracking(true);
      const lead = await shipped(store, ["OLD1"]);
      const member = await shipped(store, []);
      const ids = [lead.order.id, member.order.id];
      const admin = await createActor(db, ["ADMIN"]);
      const group = await db.orderGroup.create({
        data: { leadOrderId: lead.order.id, createdById: admin.userId as string },
      });
      await db.order.updateMany({ where: { id: { in: ids } }, data: { groupId: group.id } });
      for (const orderId of ids) await pushToWoo(db, store, { orderId });
      expect(numbersOf(store, member.wooId)).toEqual(["OLD1"]);

      await reship(lead.order.id, "NEW1", ids);
      if (how === "split out") {
        await db.order.updateMany({ where: { id: { in: ids } }, data: { groupId: null } });
        await db.orderGroup.update({
          where: { id: group.id },
          data: { formerMemberIds: ids, dissolvedAt: new Date() },
        });
      }
      for (const orderId of ids) await pushToWoo(db, store, { orderId });

      expect(numbersOf(store, lead.wooId)).toEqual(["NEW1"]);
      expect(numbersOf(store, member.wooId)).toEqual(how === "split out" ? [] : ["NEW1"]);
    },
  );

  // Opt-in, like the adapter's live tests: `WOO_LIVE=1` with `pnpm stack:up`.
  it.skipIf(!process.env.WOO_LIVE)(
    "replaces the tracking in the dev store's real AST",
    async () => {
      const config = {
        url: "http://localhost:8090",
        consumerKey: "ck_woolrus_dev_key",
        consumerSecret: "cs_woolrus_dev_secret",
      };
      const orders = `${config.url}/wp-json/wc/v3/orders`;
      const headers = {
        authorization: `Basic ${Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString("base64")}`,
        "content-type": "application/json",
      };
      const created = await fetch(orders, { method: "POST", headers, body: "{}" });
      const { id: wooId } = (await created.json()) as { id: number };
      try {
        const live = createStoreAdapter(config);
        const liveNumbers = async () =>
          (await live.listShipmentTrackings(wooId)).map((t) => t.trackingNumber);
        await tracking(true);
        const { order } = await shipped(new FakeStoreAdapter(), ["OLD1", "OLD2"]);
        await db.order.update({ where: { id: order.id }, data: { wooOrderId: wooId } });
        await pushToWoo(db, live, { orderId: order.id });
        expect(await liveNumbers()).toEqual(["OLD1", "OLD2"]);

        await reship(order.id, "NEW1");
        for (let run = 0; run < 2; run++) {
          await db.order.update({ where: { id: order.id }, data: { wooPushStatus: "PENDING" } });
          expect(await pushToWoo(db, live, { orderId: order.id })).toEqual({
            outcome: "succeeded",
          });
          expect(await liveNumbers()).toEqual(["NEW1"]);
        }
        const notes = await live.listOrderNotes(wooId);
        expect(notes.filter((n) => n.note.includes(NOTE))).toHaveLength(1);
      } finally {
        await fetch(`${orders}/${wooId}?force=true`, { method: "DELETE", headers });
      }
    },
    60_000,
  );
});

describe("pushToWoo with a label covering two boxes (SPEC-shipment-plans)", () => {
  /** A shipped 2-box order on one label: box 1 tracks as 1Z1, box 2 as 1Z2. */
  async function sharedShipped(store: FakeStoreAdapter) {
    const woo = store.addOrder();
    const built = await createOrder(db, {
      status: "COMPLETED",
      packages: [{ label: "ACTIVE" }, {}],
    });
    const [one, two] = built.packages;
    await setBoxTracking(db, one?.id as string, "1Z1");
    const label = await db.shippingLabel.findFirstOrThrow({
      where: { packages: { some: { packageId: one?.id as string } } },
    });
    await coverBoxes(db, label.id, [two?.id as string], ["1Z2"]);
    const order = await db.order.update({
      where: { id: built.order.id },
      data: { wooOrderId: woo.id, wooPushStatus: "PENDING" },
    });
    return { order, wooId: woo.id, label };
  }
  const switchOn = () =>
    db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, wooTrackingEnabled: true },
      update: { wooTrackingEnabled: true },
    });

  it("lists each box in the tracking note", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId } = await sharedShipped(store);
    await pushToWoo(db, store, { orderId: order.id });
    const note = store.notesOf(wooId)[0]?.note;
    expect(note).toContain("Package 1: USPS 1Z1");
    expect(note).toContain("Package 2: USPS 1Z2");
  });

  it("adds one tracking item per box, stores each on its link, and never twice on a retry", async () => {
    const store = new FakeStoreAdapter();
    const { order, wooId, label } = await sharedShipped(store);
    await switchOn();
    store.failNext("completeOrder", new StoreError("unreachable", "boom"));
    await expect(pushToWoo(db, store, { orderId: order.id })).rejects.toBeInstanceOf(StoreError);
    await pushToWoo(db, store, { orderId: order.id });

    const items = store.trackingsOf(wooId);
    expect(items.map((t) => t.tracking_number)).toEqual(["1Z1", "1Z2"]);
    expect(methods(store).filter((m) => m === "addShipmentTracking")).toHaveLength(2);
    const links = await db.shippingLabelPackage.findMany({
      where: { labelId: label.id },
      orderBy: { position: "asc" },
    });
    expect(links.map((l) => l.wooTrackingId)).toEqual(items.map((t) => t.tracking_id));
    expect(await state(order.id)).toMatchObject({ wooPushStatus: "SUCCEEDED" });
  });
});
