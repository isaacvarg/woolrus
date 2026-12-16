import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { createLinkedLabel, onBox, setBoxTracking } from "../../test/labels";
import { fakeProvider, verifiedQaOrder } from "../../test/qa-fixtures";
import { FakeStoreAdapter } from "../adapters/woocommerce/fake";
import type { Actor } from "../permissions";
import { writeOffLabel } from "./labels";
import { reopenShippedOrder } from "./reopen";
import { shipOrders } from "./ship";
import { pushToWoo } from "./woo-push";

// SPEC-shipping A1-5: void and send back.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

/** A Completed order with two packages, each holding an active label and a rate; its push is done. */
async function shipped() {
  const built = await verifiedQaOrder(db, 2);
  const orderId = built.order.id;
  await db.order.update({
    where: { id: orderId },
    data: {
      status: "COMPLETED",
      claimedById: null,
      completedAt: new Date(),
      wooPushStatus: "SUCCEEDED",
      wooTrackingNoteId: 77,
    },
  });
  const labelIds: string[] = [];
  for (const [i, p] of built.packages.entries()) {
    await db.package.update({ where: { id: p.id }, data: { ratesStatus: "READY" } });
    const label = await db.shippingLabel.create({
      data: {
        ...(await onBox(db, p.id)),
        status: "ACTIVE",
        provider: "SHIPSTATION",
        idempotencyKey: `k-${i}`,
        providerLabelId: `se-label-${i}`,
        carrierCode: "demo_ground",
        serviceCode: "demo_ground",
        currency: "USD",
      },
    });
    labelIds.push(label.id);
  }
  const provider = fakeProvider();
  const row = () => db.order.findUniqueOrThrow({ where: { id: orderId } });
  const { version } = await row();
  const run = (actor: Actor, to: "QA" | "PACKING", idempotencyKey: string = crypto.randomUUID()) =>
    reopenShippedOrder(
      db,
      actor,
      { orderId, expectedVersion: version, to, reason: "Faster service", idempotencyKey },
      { providers: [provider] },
    );
  return { orderId, labelIds, provider, row, run };
}

const statuses = async () =>
  (await db.shippingLabel.findMany({ orderBy: { idempotencyKey: "asc" } })).map((l) => l.status);
const audits = () => db.auditEvent.findMany({ where: { action: "order.reopenShipped" } });

describe("reopenShippedOrder", () => {
  it.each(["QA", "PACKING"] as const)(
    "voids both labels and sends the order back to %s",
    async (to) => {
      const { orderId, labelIds, row, run } = await shipped();
      const packagesBefore = await db.package.findMany({ orderBy: { number: "asc" } });
      const admin = await createActor(db, ["ADMIN"]);

      expect(await run(admin, to)).toEqual({ orderId, reopened: true, blocked: [] });

      expect(await row()).toMatchObject({
        status: to,
        completedAt: null,
        wooTrackingNoteId: null,
        wooPushStatus: "SUCCEEDED",
      });
      expect(await statuses()).toEqual(["VOIDED", "VOIDED"]);
      expect(await db.shippingRate.count()).toBe(0);
      const packages = await db.package.findMany({ orderBy: { number: "asc" } });
      expect(packages.map((p) => [p.id, p.weightOz, p.ratesStatus])).toEqual(
        packagesBefore.map((p) => [p.id, p.weightOz, "NONE"]),
      );
      const items = await db.packageItem.findMany();
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((i) => i.qaVerifiedQuantity > 0)).toBe(to === "QA");
      expect(
        await db.orderStageEvent.findFirst({ where: { orderId, toStatus: to } }),
      ).toMatchObject({ fromStatus: "COMPLETED", reason: "Faster service" });
      const user = await db.user.findUniqueOrThrow({ where: { id: admin.userId ?? "" } });
      expect(await db.note.findMany({ where: { orderId } })).toMatchObject([
        {
          visibility: "INTERNAL",
          content: `Labels voided and order sent back to ${to === "QA" ? "QA" : "Packing"} by ${user.name || user.email}: Faster service`,
        },
      ]);
      expect((await audits()).map((a) => a.after)).toEqual([
        { status: to, reason: "Faster service", voidedLabelIds: labelIds.toSorted() },
      ]);
    },
  );

  it("stays Completed on a rejected void, reopens after a write-off, and replays a key", async () => {
    const { orderId, labelIds, provider, row, run } = await shipped();
    const spy = vi
      .spyOn(provider, "voidLabel")
      .mockResolvedValueOnce({ approved: true })
      .mockResolvedValue({ approved: false, message: "In transit" });
    const admin = await createActor(db, ["ADMIN"]);

    const refused = await run(admin, "QA", "first");
    expect(refused).toEqual({
      orderId,
      reopened: false,
      blocked: [
        {
          labelId: labelIds[1],
          packageNumber: 2,
          status: "VOID_REJECTED",
          error: "errors.qa.voidRejected",
        },
      ],
    });
    expect(await row()).toMatchObject({ status: "COMPLETED", wooTrackingNoteId: 77 });
    expect(await db.shippingRate.count()).toBe(2);
    expect(await db.note.count()).toBe(0);

    await writeOffLabel(db, admin, { labelId: labelIds[1] as string, reason: "In transit" });
    expect(await run(admin, "QA", "first")).toEqual(refused);
    expect((await row()).status).toBe("COMPLETED");

    const done = await run(admin, "QA", "second");
    expect(done.reopened).toBe(true);
    const { version } = await row();
    expect(await run(admin, "QA", "second")).toEqual(done);
    expect(await row()).toMatchObject({ status: "QA", version });
    expect(await statuses()).toEqual(["VOIDED", "WRITTEN_OFF"]);
    expect(await audits()).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("refuses a stale version, a provider without void and an order not Completed", async () => {
    const { orderId, provider, run, row } = await shipped();
    const admin = await createActor(db, ["ADMIN"]);
    const input = { orderId, to: "QA" as const, reason: "x", idempotencyKey: "stale" };
    await expect(
      reopenShippedOrder(
        db,
        admin,
        { ...input, expectedVersion: (await row()).version + 1 },
        { providers: [provider] },
      ),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });

    const unsupported = await reopenShippedOrder(
      db,
      admin,
      { ...input, idempotencyKey: "none", expectedVersion: (await row()).version },
      { providers: [] },
    );
    expect(unsupported.blocked.map((b) => [b.status, b.error])).toEqual([
      ["ACTIVE", "errors.qa.voidUnsupported"],
      ["ACTIVE", "errors.qa.voidUnsupported"],
    ]);

    await db.order.update({ where: { id: orderId }, data: { status: "READY" } });
    await expect(run(admin, "QA")).rejects.toMatchObject({
      messageKey: "errors.workflow.illegalTransition",
    });
    expect(await statuses()).toEqual(["ACTIVE", "ACTIVE"]);
  });

  it("sends a combined order back as one, from any member", async () => {
    const { orderId: leadId, provider, row } = await shipped();
    const admin = await createActor(db, ["ADMIN"]);
    const { order: member } = await createOrder(db, { status: "COMPLETED" });
    const group = await db.orderGroup.create({
      data: { leadOrderId: leadId, createdById: admin.userId as string },
    });
    await db.order.updateMany({
      where: { id: { in: [leadId, member.id] } },
      data: { groupId: group.id, wooTrackingNoteId: 5 },
    });

    const result = await reopenShippedOrder(
      db,
      admin,
      {
        orderId: member.id,
        expectedVersion: member.version,
        to: "PACKING",
        reason: "x",
        idempotencyKey: "group",
      },
      { providers: [provider] },
    );

    expect(result.reopened).toBe(true);
    expect(await statuses()).toEqual(["VOIDED", "VOIDED"]);
    for (const o of [await row(), await db.order.findUniqueOrThrow({ where: { id: member.id } })]) {
      expect(o).toMatchObject({ status: "PACKING", wooTrackingNoteId: null });
      expect(await db.note.count({ where: { orderId: o.id } })).toBe(1);
    }
  });

  it("ships again after being sent back: the customer gets the new numbers once (A1-7)", async () => {
    const { orderId, row, run } = await shipped();
    const admin = await createActor(db, ["ADMIN"]);
    const store = new FakeStoreAdapter();
    const { id: wooId } = store.addOrder();
    const packages = await db.package.findMany({ orderBy: { number: "asc" } });
    for (const p of packages) await setBoxTracking(db, p.id, `OLD${p.number}`);
    await db.order.update({
      where: { id: orderId },
      data: { wooOrderId: wooId, wooPushStatus: "PENDING", wooTrackingNoteId: null },
    });
    await pushToWoo(db, store, { orderId });

    expect((await run(admin, "QA")).reopened).toBe(true);
    // QA buys new labels and verifies the order.
    for (const p of packages) {
      await createLinkedLabel(db, {
        orderId,
        packageIds: [p.id],
        trackingNumbers: [`NEW${p.number}`],
      });
    }
    await db.order.update({ where: { id: orderId }, data: { status: "READY" } });
    const { results } = await shipOrders(db, admin, {
      orderIds: [orderId],
      confirmUnprinted: true,
      idempotencyKey: "again",
    });
    expect(results).toMatchObject([{ ok: true }]);
    expect(await pushToWoo(db, store, { orderId })).toEqual({ outcome: "succeeded" });

    const notes = store.notesOf(wooId);
    const told = notes.filter((n) => n.customer_note).map((n) => n.note);
    expect(told).toHaveLength(2);
    expect(told[1]).toMatch(/^The earlier tracking numbers for this order are no longer used\./);
    expect(told[1]).toContain("NEW1");
    expect(told[1]).toContain("NEW2");
    expect(told[1]).not.toContain("OLD");
    expect(notes.filter((n) => n.note.includes("order sent back to QA"))).toHaveLength(1);
    expect(await row()).toMatchObject({ status: "COMPLETED", wooPushStatus: "SUCCEEDED" });
  });
});
