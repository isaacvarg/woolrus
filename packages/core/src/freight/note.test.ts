import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import { pushNoteEarly, pushToWoo } from "../shipping/woo-push";
import { forceStatus } from "../workflow/service";
import { freightBoard } from "./board";
import { bookFreight, requoteFreight } from "./booking";
import { orderFreightBooking, resetNoteDraft, sendNoteEarly, updateNoteDraft } from "./note";
import { markPickedUp } from "./pickup";

// SPEC-freight "The customer note draft" (#247): rendered from the carrier's template at booking,
// re-rendered on change unless an Admin edited it, sent at pickup (ASK / AUTO) or early.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRawUnsafe(`DELETE FROM pgboss.job WHERE name IN ('woo.push', 'woo.pushNotes')`);
});

const jobs = (name: string) =>
  db.$queryRawUnsafe<{ data: { orderId: string; noteId?: string } }[]>(
    `SELECT data FROM pgboss.job WHERE name = $1`,
    name,
  );

const TEMPLATE =
  "Hi {customer_first_name}, order {order_number} left with {carrier} on {pickup_date}: " +
  "{pallet_count} pallets, BOL {bol}, {tracking_url}. {store_name}";

const bookingOf = (orderId: string) => db.freightBooking.findUniqueOrThrow({ where: { orderId } });

async function setup({ template = TEMPLATE as string | null } = {}) {
  const shipFromAddress = { name: "Desk", company: "Woolrus Soap Co" };
  await db.settings.upsert({
    where: { id: 1 },
    create: { id: 1, shipFromAddress },
    update: { shipFromAddress },
  });
  const zone = await db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });
  const admin = await createActor(db, ["ADMIN"], { zoneIds: [zone.id] });
  const scheduler = await createActor(db, ["SCHEDULER"], { zoneIds: [zone.id] });
  const { order } = await createOrder(db, {
    zoneId: zone.id,
    status: "QA",
    number: "27031",
    customerName: "Maria Lopez",
    lines: [{ quantity: 2, pickStatus: "PICKED" }],
    packages: [
      { pallet: true, weightOz: 8000, items: [{ line: 0, quantity: 1 }] },
      { pallet: true, weightOz: 6000, items: [{ line: 0, quantity: 1 }] },
    ],
  });
  await forceStatus(db, admin, {
    orderId: order.id,
    expectedVersion: order.version,
    to: "READY",
    reason: "test",
  });
  const carrier = await db.freightCarrier.create({
    data: {
      name: "DDS Freight",
      trackingUrl: "https://track.example/{bol}",
      noteTemplate: template,
    },
  });
  const book = async (changes: { bolNumber?: string; pickupDate?: string | null } = {}) =>
    bookFreight(db, scheduler, {
      orderId: order.id,
      expectedVersion: (await bookingOf(order.id)).version,
      carrierId: carrier.id,
      costCents: 42_500,
      bolNumber: changes.bolNumber ?? "BOL-1",
      pickupDate: changes.pickupDate === undefined ? "2026-12-02" : changes.pickupDate,
    });
  return { orderId: order.id, zoneId: zone.id, admin, scheduler, carrier, book };
}

const rendered = (bol: string, date = "Dec 2, 2026") =>
  `Hi Maria, order 27031 left with DDS Freight on ${date}: 2 pallets, BOL ${bol}, ` +
  `https://track.example/${bol}. Woolrus Soap Co`;

describe("the note draft", () => {
  it("is rendered from the carrier's template at booking", async () => {
    const { orderId, book } = await setup();
    expect((await bookingOf(orderId)).noteDraft).toBeNull();
    const booking = await book();
    expect(booking).toMatchObject({
      noteDraft: rendered("BOL-1"),
      noteDraftEdited: false,
      noteSent: false,
      noteChangedSinceEdit: false,
    });
  });

  it("is re-rendered when the booking changes", async () => {
    const { orderId, book } = await setup();
    await book();
    await book({ bolNumber: "BOL-2", pickupDate: null });
    expect((await bookingOf(orderId)).noteDraft).toBe(rendered("BOL-2", ""));
  });

  it("is re-rendered on a re-quote, when the pallets may change", async () => {
    const { orderId, admin, book } = await setup();
    await book();
    await db.package.updateMany({
      where: { orderId, number: 2 },
      data: { discardedAt: new Date() },
    });
    await db.$transaction((tx) => requoteFreight(tx, admin, orderId));
    expect((await bookingOf(orderId)).noteDraft).toContain(": 1 pallets,");
  });

  it("is none without a template, and nothing is sent at pickup", async () => {
    const { orderId, admin, book } = await setup({ template: null });
    const booking = await book();
    expect(booking.noteDraft).toBeNull();
    const done = await markPickedUp(db, admin, {
      orderId,
      expectedVersion: booking.version,
      note: { send: true, text: "Anything" },
    });
    expect(done.noteSent).toBe(false);
    expect(await db.note.count({ where: { orderId } })).toBe(0);
  });

  it("stops following the booking once edited, warns, and resets to the template; all audited", async () => {
    const { orderId, admin, book } = await setup();
    const booked = await book();
    const edited = await updateNoteDraft(db, admin, {
      orderId,
      expectedVersion: booked.version,
      text: "Hand-written note",
    });
    expect(edited).toMatchObject({
      noteDraft: "Hand-written note",
      noteDraftEdited: true,
      noteChangedSinceEdit: false,
      version: booked.version + 1,
    });

    await book({ pickupDate: "2026-12-03" });
    const after = await orderFreightBooking(db, admin, { orderId });
    expect(after.booking).toMatchObject({
      noteDraft: "Hand-written note",
      noteChangedSinceEdit: true,
    });

    const reset = await resetNoteDraft(db, admin, {
      orderId,
      expectedVersion: after.booking?.version ?? 0,
    });
    expect(reset).toMatchObject({
      noteDraft: rendered("BOL-1", "Dec 3, 2026"),
      noteDraftEdited: false,
      noteChangedSinceEdit: false,
    });
    const actions = (
      await db.auditEvent.findMany({ where: { orderId, entityType: "FreightBooking" } })
    ).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["noteDraft.update", "noteDraft.reset"]));
  });

  it("can't be edited by a Scheduler, who still sees it on the board and the order page", async () => {
    const { orderId, zoneId, scheduler, book } = await setup();
    const booked = await book();
    await expect(
      updateNoteDraft(db, scheduler, { orderId, expectedVersion: booked.version, text: "x" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(
      resetNoteDraft(db, scheduler, { orderId, expectedVersion: booked.version }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(
      sendNoteEarly(db, scheduler, { orderId, expectedVersion: booked.version }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    const board = await freightBoard(db, scheduler, { zoneId });
    expect(board.noteMode).toBe("ASK");
    expect(board.rows[0]?.booking.noteDraft).toBe(rendered("BOL-1"));
    const page = await orderFreightBooking(db, scheduler, { orderId });
    expect(page.booking?.noteDraft).toBe(rendered("BOL-1"));
  });

  it("refuses a stale edit", async () => {
    const { orderId, admin, book } = await setup();
    const booked = await book();
    await expect(
      updateNoteDraft(db, admin, { orderId, expectedVersion: booked.version - 1, text: "x" }),
    ).rejects.toMatchObject({ messageKey: "errors.freight.bookingStale" });
  });
});

describe("the note at pickup", () => {
  it("ASK: sends the edited text as a CUSTOMER note, queued with the push, audited", async () => {
    const { orderId, admin, book } = await setup();
    const booked = await book();
    const done = await markPickedUp(db, admin, {
      orderId,
      expectedVersion: booked.version,
      note: { send: true, text: "Your pallets are on their way." },
    });
    expect(done.noteSent).toBe(true);
    const note = await db.note.findFirstOrThrow({ where: { orderId } });
    expect(note).toMatchObject({
      visibility: "CUSTOMER",
      content: "Your pallets are on their way.",
      authorId: admin.userId,
      wooNoteId: null,
    });
    expect(await bookingOf(orderId)).toMatchObject({ noteId: note.id });
    expect(await jobs("woo.push")).toHaveLength(1);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { orderId, action: "note.send" },
    });
    expect(audit.after).toMatchObject({ noteId: note.id, at: "pickup" });
  });

  it("ASK: without a note, nothing is sent and the skip is audited", async () => {
    const { orderId, admin, book } = await setup();
    const booked = await book();
    await markPickedUp(db, admin, {
      orderId,
      expectedVersion: booked.version,
      note: { send: false },
    });
    expect(await db.note.count({ where: { orderId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { orderId, action: "note.skip" } })).toBe(1);
  });

  it("AUTO: sends the draft whatever the dialog says", async () => {
    const { orderId, admin, book } = await setup();
    await db.settings.update({ where: { id: 1 }, data: { freightNoteMode: "AUTO" } });
    const booked = await book();
    await markPickedUp(db, admin, {
      orderId,
      expectedVersion: booked.version,
      note: { send: false, text: "ignored" },
    });
    const note = await db.note.findFirstOrThrow({ where: { orderId } });
    expect(note.content).toBe(rendered("BOL-1"));
  });

  it("posts the customer note to the store before Completed", async () => {
    const { orderId, admin, book } = await setup();
    const store = new FakeStoreAdapter();
    const woo = store.addOrder();
    await db.order.update({ where: { id: orderId }, data: { wooOrderId: woo.id } });
    const booked = await book();
    await markPickedUp(db, admin, {
      orderId,
      expectedVersion: booked.version,
      note: { send: true },
    });
    await pushToWoo(db, store, { orderId });
    const posted = store.calls.filter((c) => c.method === "addOrderNote");
    expect(posted.at(-1)?.args[1]).toEqual({ note: rendered("BOL-1"), customerNote: true });
    expect(store.calls.at(-1)?.method).toBe("completeOrder");
  });
});

describe("sendNoteEarly", () => {
  it("creates the note, queues woo.pushNotes, and pickup doesn't send it again", async () => {
    const { orderId, admin, book } = await setup();
    const booked = await book();
    const sent = await sendNoteEarly(db, admin, {
      orderId,
      expectedVersion: booked.version,
      text: "Early word",
    });
    expect(sent).toMatchObject({ noteSent: true, noteDraft: "Early word" });
    const note = await db.note.findFirstOrThrow({ where: { orderId } });
    expect(note).toMatchObject({ visibility: "CUSTOMER", content: "Early word" });
    expect((await jobs("woo.pushNotes")).map((j) => j.data)).toEqual([
      { orderId, noteId: note.id },
    ]);
    const audit = await db.auditEvent.findFirstOrThrow({ where: { orderId, action: "note.send" } });
    expect(audit.after).toMatchObject({ at: "early" });

    await expect(
      sendNoteEarly(db, admin, { orderId, expectedVersion: sent.version }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.noteAlreadySent" });
    await expect(
      updateNoteDraft(db, admin, { orderId, expectedVersion: sent.version, text: "x" }),
    ).rejects.toMatchObject({ messageKey: "errors.freight.noteAlreadySent" });

    await markPickedUp(db, admin, {
      orderId,
      expectedVersion: sent.version,
      note: { send: true, text: "Again?" },
    });
    expect(await db.note.count({ where: { orderId } })).toBe(1);
  });

  it("refuses an order whose carrier has no template", async () => {
    const { orderId, admin, book } = await setup({ template: null });
    const booked = await book();
    await expect(
      sendNoteEarly(db, admin, { orderId, expectedVersion: booked.version }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.noNoteDraft" });
  });

  it("the woo.pushNotes job posts the note once, and woo.push later skips it", async () => {
    const { orderId, admin, book } = await setup();
    const store = new FakeStoreAdapter();
    const woo = store.addOrder();
    await db.order.update({ where: { id: orderId }, data: { wooOrderId: woo.id } });
    const booked = await book();
    const sent = await sendNoteEarly(db, admin, { orderId, expectedVersion: booked.version });
    const note = await db.note.findFirstOrThrow({ where: { orderId } });

    expect(await pushNoteEarly(db, store, { orderId, noteId: note.id })).toEqual({
      outcome: "succeeded",
    });
    expect(await pushNoteEarly(db, store, { orderId, noteId: note.id })).toEqual({
      outcome: "skipped",
    });
    expect((await db.note.findUniqueOrThrow({ where: { id: note.id } })).wooNoteId).not.toBeNull();

    await markPickedUp(db, admin, {
      orderId,
      expectedVersion: sent.version,
      note: { send: true },
    });
    await pushToWoo(db, store, { orderId });
    const customerNotes = store.calls.filter(
      (c) =>
        c.method === "addOrderNote" && (c.args[1] as { note: string }).note === rendered("BOL-1"),
    );
    expect(customerNotes).toHaveLength(1);
  });
});
