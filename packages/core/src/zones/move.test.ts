import type { Db, WorkflowStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { boxRates, createOrder, type OrderSpec } from "../../test/factories";
import { carrierFlow, type ZoneFlow } from "../workflow/machine";
import { completePacking } from "../workflow/service";
import { landingStatus, moveOrderToZone } from "./move";

// SPEC-zones "Moving an order" (#237): an Admin moves an order to another zone. Finished work is
// kept and the order lands on the first stage of the new zone's order it hasn't completed.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const qaFirst: ZoneFlow = { stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" };
const packFirstFreight: ZoneFlow = { stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" };

describe("landingStatus", () => {
  const cases: [WorkflowStatus, ZoneFlow, ZoneFlow, WorkflowStatus][] = [
    // Standard → pick → QA → pack freight
    ["PENDING", carrierFlow, qaFirst, "PENDING"],
    ["PICKING", carrierFlow, qaFirst, "PICKING"],
    ["PACKING", carrierFlow, qaFirst, "QA"],
    // Parcel boxes don't count as packed for freight, and QA hasn't been done yet.
    ["QA", carrierFlow, qaFirst, "QA"],
    // Picked and QA'd: only packing (boxes → pallets) is left.
    ["READY", carrierFlow, qaFirst, "PACKING"],
    // pick → QA → pack freight → Standard
    ["PENDING", qaFirst, carrierFlow, "PENDING"],
    ["PICKING", qaFirst, carrierFlow, "PICKING"],
    ["QA", qaFirst, carrierFlow, "PACKING"],
    ["PACKING", qaFirst, carrierFlow, "PACKING"],
    // Pallets aren't parcels: packing again, then QA of the packages.
    ["READY", qaFirst, carrierFlow, "PACKING"],
    // Standard → pick → pack → QA freight
    ["QA", carrierFlow, packFirstFreight, "PACKING"],
    ["READY", carrierFlow, packFirstFreight, "PACKING"],
    // Between freight zones the pallets stand; line QA doesn't verify packages.
    ["READY", qaFirst, packFirstFreight, "QA"],
    ["READY", packFirstFreight, qaFirst, "READY"],
    ["QA", packFirstFreight, qaFirst, "QA"],
    ["PACKING", packFirstFreight, qaFirst, "QA"],
  ];
  it.each(cases)("%s from %o to %o lands in %s", (status, from, to, expected) => {
    expect(landingStatus(status, from, to)).toBe(expected);
  });
});

describe("moveOrderToZone", () => {
  const freightZone = () =>
    db.zone.create({
      data: { name: "Freight", position: 1, stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" },
    });
  const admin = () => createActor(db, ["ADMIN"]);
  const orderRow = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
  const reason = "customer asked for a pallet";

  /** An order in Standard, moved to Freight by an Admin. */
  async function move(spec: OrderSpec, zone?: { id: string }) {
    const freight = zone ?? (await freightZone());
    const actor = await admin();
    const built = await createOrder(db, { version: 4, ...spec });
    const result = await moveOrderToZone(db, actor, {
      orderId: built.order.id,
      zoneId: freight.id,
      reason,
      expectedVersion: 4,
    });
    return { freight, actor, ...built, result, row: await orderRow(built.order.id) };
  }

  const picked = [{ quantity: 2, pickStatus: "PICKED" as const }];

  it("moves a Pending order to the new zone's Pending, manually placed and audited", async () => {
    const { freight, actor, order, result, row } = await move({ status: "PENDING" });

    expect(row).toMatchObject({
      zoneId: freight.id,
      zoneSource: "MANUAL",
      zoneRuleId: null,
      status: "PENDING",
      version: 5,
    });
    expect(result.version).toBe(5);
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: order.id, action: "order.moveZone" },
    });
    expect(audit).toMatchObject({ actorId: actor.userId, orderId: order.id });
    expect(audit.before).toMatchObject({ zone: "Standard", status: "PENDING", version: 4 });
    expect(audit.after).toMatchObject({ zone: "Freight", status: "PENDING", version: 5, reason });
    // The status didn't change, so there's no stage event.
    expect(await db.orderStageEvent.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("keeps a Picking order in Picking with its claim and picks", async () => {
    const freight = await freightZone();
    const picker = await createActor(db, ["PICKER"], {
      zoneIds: [await standardZoneId(db), freight.id],
    });
    const claimedAt = new Date();
    const { row, items } = await move(
      {
        status: "PICKING",
        claimedById: picker.userId,
        claimedAt,
        lines: [{ quantity: 3, pickStatus: "PICKED", pickedQuantity: 1 }],
      },
      freight,
    );

    expect(row).toMatchObject({ status: "PICKING", claimedById: picker.userId, claimedAt });
    const line = await db.orderItem.findUniqueOrThrow({ where: { id: items[0]?.id } });
    expect(line.pickedQuantity).toBe(1);
  });

  it("releases the claim of a holder who doesn't work in the new zone", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const { row } = await move({
      status: "PICKING",
      claimedById: picker.userId,
      claimedAt: new Date(),
      lines: [{ quantity: 3, pickStatus: "PICKED", pickedQuantity: 1 }],
    });

    expect(row).toMatchObject({ status: "PICKING", claimedById: null, claimedAt: null });
  });

  it("sends a picked parcel order in Packing to the freight zone's QA, releasing the claim", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const { order, row, packages } = await move({
      status: "PACKING",
      claimedById: packer.userId,
      claimedAt: new Date(),
      lines: picked,
      packages: [{ items: [{ line: 0, quantity: 1 }] }],
    });

    expect(row).toMatchObject({ status: "QA", claimedById: null, claimedAt: null });
    expect(await db.package.count({ where: { orderId: order.id } })).toBe(packages.length);
    const event = await db.orderStageEvent.findFirstOrThrow({ where: { orderId: order.id } });
    expect(event).toMatchObject({ fromStatus: "PACKING", toStatus: "QA", reason });
  });

  it("keeps a QA order's packages but clears its rates when it moves to freight", async () => {
    const { order, row } = await move({
      status: "QA",
      lines: picked,
      packages: [
        {
          items: [{ line: 0, quantity: 2, verified: true }],
          rates: [{ selected: true }, { selected: false }],
        },
      ],
    });

    expect(row.status).toBe("QA");
    const pkg = await db.package.findFirstOrThrow({ where: { orderId: order.id } });
    expect(pkg).toMatchObject({ ratesStatus: "NONE", ratesFetchedAt: null });
    expect(await db.shippingRate.count({ where: boxRates(pkg.id) })).toBe(0);
    expect(await db.packageItem.count({ where: { packageId: pkg.id } })).toBe(1);
  });

  it("sends a Ready order without labels back to Packing, packages kept and rates cleared", async () => {
    const { order, row } = await move({
      status: "READY",
      lines: picked,
      packages: [
        { items: [{ line: 0, quantity: 2, verified: true }], rates: [{ selected: true }] },
      ],
    });

    expect(row.status).toBe("PACKING");
    const pkg = await db.package.findFirstOrThrow({
      where: { orderId: order.id },
      include: { items: true },
    });
    expect(pkg.items).toHaveLength(1);
    expect(pkg.items[0]?.qaVerifiedQuantity).toBe(0);
    expect(await db.shippingRate.count({ where: boxRates(pkg.id) })).toBe(0);
  });

  it("keeps an On hold order held, with the stage it resumes to recomputed", async () => {
    const { row } = await move({
      status: "ON_HOLD",
      heldFromStatus: "PACKING",
      holdReason: "waiting on stock",
      lines: picked,
    });

    expect(row).toMatchObject({
      status: "ON_HOLD",
      heldFromStatus: "QA",
      holdReason: "waiting on stock",
    });
  });

  it("moves a freight order back to Standard: QA'd lines land in Packing", async () => {
    const freight = await freightZone();
    const actor = await admin();
    const standard = await standardZoneId(db);
    const { order } = await createOrder(db, { zoneId: freight.id, status: "QA", lines: picked });

    await moveOrderToZone(db, actor, {
      orderId: order.id,
      zoneId: standard,
      reason: "not freight after all",
      expectedVersion: order.version,
    });

    expect(await orderRow(order.id)).toMatchObject({ zoneId: standard, status: "PACKING" });
  });

  it("moves a packed freight order back to Standard, where its pallets must become boxes", async () => {
    const freight = await freightZone();
    const actor = await admin();
    const standard = await standardZoneId(db);
    const { order } = await createOrder(db, {
      zoneId: freight.id,
      status: "PACKING",
      lines: picked,
      packages: [{ pallet: true, weightOz: 9_600, items: [{ line: 0, quantity: 2 }] }],
    });
    const { version } = await moveOrderToZone(db, actor, {
      orderId: order.id,
      zoneId: standard,
      reason: "ships as parcels",
      expectedVersion: order.version,
    });

    expect(await orderRow(order.id)).toMatchObject({ zoneId: standard, status: "PACKING" });
    const packer = await createActor(db, ["PACKER"]);
    await db.order.update({
      where: { id: order.id },
      data: { claimedById: packer.userId, claimedAt: new Date() },
    });
    await expect(
      completePacking(db, packer, { orderId: order.id, expectedVersion: version }),
    ).rejects.toMatchObject({
      unmet: [{ messageKey: "errors.workflow.gate.packageNotBox", params: { package: 1 } }],
    });
  });

  it("cancels a booking still waiting for a quote when a freight order leaves freight", async () => {
    const freight = await freightZone();
    const actor = await admin();
    const { order } = await createOrder(db, {
      zoneId: freight.id,
      status: "READY",
      lines: picked,
      packages: [{ pallet: true, weightOz: 9_600, items: [{ line: 0, quantity: 2 }] }],
    });
    const booking = await db.freightBooking.create({
      data: { orderId: order.id, currency: order.currency },
    });

    await moveOrderToZone(db, actor, {
      orderId: order.id,
      zoneId: await standardZoneId(db),
      reason: "ships as parcels",
      expectedVersion: order.version,
    });

    expect(await db.freightBooking.findUniqueOrThrow({ where: { id: booking.id } })).toMatchObject({
      status: "CANCELLED",
    });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: booking.id, action: "cancel" },
    });
    expect(audit).toMatchObject({ actorId: actor.userId });
  });

  describe("refusals", () => {
    const refused = async (spec: OrderSpec, messageKey: string) => {
      const freight = await freightZone();
      const actor = await admin();
      const { order } = await createOrder(db, spec);
      await expect(
        moveOrderToZone(db, actor, {
          orderId: order.id,
          zoneId: freight.id,
          reason,
          expectedVersion: order.version,
        }),
      ).rejects.toMatchObject({ messageKey });
      expect((await orderRow(order.id)).zoneId).toBe(await standardZoneId(db));
    };

    it.each(["COMPLETED", "CANCELLED"] as const)("refuses a %s order", async (status) => {
      await refused({ status }, "errors.zones.orderClosed");
    });

    it("refuses an order with a live label", async () => {
      await refused(
        {
          status: "QA",
          lines: picked,
          packages: [{ items: [{ line: 0, quantity: 2 }], label: "ACTIVE" }],
        },
        "errors.zones.liveLabels",
      );
    });

    it("lets a voided label through", async () => {
      const { row } = await move({
        status: "QA",
        lines: picked,
        packages: [{ items: [{ line: 0, quantity: 2 }], label: "VOIDED" }],
      });
      expect(row.zoneSource).toBe("MANUAL");
    });

    // This file imports nothing from `freight/booking`: the check must hold without it (fail closed).
    it("refuses a booked freight order, as freight reports it", async () => {
      const freight = await freightZone();
      const actor = await admin();
      const { order } = await createOrder(db, { zoneId: freight.id, status: "READY" });
      const carrier = await db.freightCarrier.create({ data: { name: "DDS" } });
      await db.freightBooking.create({
        data: {
          orderId: order.id,
          currency: "USD",
          status: "BOOKED",
          carrierId: carrier.id,
          costCents: 100,
          bolNumber: "BOL-1",
        },
      });

      await expect(
        moveOrderToZone(db, actor, {
          orderId: order.id,
          zoneId: await standardZoneId(db),
          reason,
          expectedVersion: order.version,
        }),
      ).rejects.toMatchObject({ messageKey: "errors.zones.freightBooked" });
    });

    it("cancels an open freight booking when the order leaves freight, audited on the order", async () => {
      const freight = await freightZone();
      const actor = await admin();
      const { order } = await createOrder(db, { zoneId: freight.id, status: "READY" });
      const booking = await db.freightBooking.create({
        data: { orderId: order.id, currency: "USD", requoteNeeded: true },
      });

      await moveOrderToZone(db, actor, {
        orderId: order.id,
        zoneId: await standardZoneId(db),
        reason,
        expectedVersion: order.version,
      });
      expect(await db.freightBooking.findUnique({ where: { id: booking.id } })).toMatchObject({
        status: "CANCELLED",
        version: 2,
      });
      expect(
        await db.auditEvent.findFirst({
          where: { entityType: "FreightBooking", entityId: booking.id, action: "cancel" },
        }),
      ).toMatchObject({ orderId: order.id });
    });

    it("keeps an open freight booking when the order moves to another freight zone", async () => {
      const freight = await freightZone();
      const other = await db.zone.create({
        data: {
          name: "Freight 2",
          position: 3,
          stageOrder: "PICK_PACK_QA",
          shippingMode: "FREIGHT",
        },
      });
      const actor = await admin();
      const { order } = await createOrder(db, { zoneId: freight.id, status: "READY" });
      await db.freightBooking.create({ data: { orderId: order.id, currency: "USD" } });

      await moveOrderToZone(db, actor, {
        orderId: order.id,
        zoneId: other.id,
        reason,
        expectedVersion: order.version,
      });
      expect(await db.freightBooking.findUnique({ where: { orderId: order.id } })).toMatchObject({
        status: "NEEDS_QUOTE",
      });
    });

    it("refuses an archived zone, the order's own zone, a missing reason and a stale version", async () => {
      const actor = await admin();
      const freight = await freightZone();
      const archived = await db.zone.create({
        data: {
          name: "Old",
          position: 2,
          stageOrder: "PICK_PACK_QA",
          shippingMode: "CARRIER_LABELS",
          archivedAt: new Date(),
        },
      });
      const { order } = await createOrder(db, { status: "PENDING", version: 2 });
      const input = { orderId: order.id, zoneId: freight.id, reason, expectedVersion: 2 };

      await expect(
        moveOrderToZone(db, actor, { ...input, zoneId: archived.id }),
      ).rejects.toMatchObject({ messageKey: "errors.zones.archived" });
      await expect(
        moveOrderToZone(db, actor, { ...input, zoneId: await standardZoneId(db) }),
      ).rejects.toMatchObject({ messageKey: "errors.zones.sameZone" });
      await expect(moveOrderToZone(db, actor, { ...input, reason: "  " })).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
      await expect(
        moveOrderToZone(db, actor, { ...input, expectedVersion: 1 }),
      ).rejects.toMatchObject({ messageKey: "errors.workflow.stale" });
      await expect(
        moveOrderToZone(db, actor, { ...input, zoneId: crypto.randomUUID() }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    });

    it("is Admin only", async () => {
      const freight = await freightZone();
      const { order } = await createOrder(db, { status: "PENDING" });
      for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "SCHEDULER"] as const) {
        const actor = await createActor(db, [role], {
          zoneIds: [freight.id, await standardZoneId(db)],
        });
        await expect(
          moveOrderToZone(db, actor, {
            orderId: order.id,
            zoneId: freight.id,
            reason,
            expectedVersion: order.version,
          }),
        ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      }
    });
  });
});
