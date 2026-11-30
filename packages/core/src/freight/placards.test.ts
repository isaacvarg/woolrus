import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { completePack } from "../packing/complete";
import { getPackView } from "../packing/queries";
import { addPallet, setWeight } from "../packing/service";
import type { UserActor } from "../permissions";
import { updateSettings } from "../settings/service";
import { placardsUnmet } from "./gates";
import { markPaperworkPrinted } from "./paperwork";
import { setPlacardApplied } from "./placards";

// SPEC-freight "Require placards" (#249): with `freightRequirePlacards` on, the packer can't finish
// packing until every pallet's placard is printed and ticked Applied. Off (the default), placards
// stay optional and the packer sees nothing of them.

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const key = () => crypto.randomUUID();

/** A freight order in Packing on `pallets` packed pallets, claimed by a packer in its zone. */
async function freightPacked(pallets = 2) {
  const zone = await db.zone.create({
    data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
  });
  const packer = await createActor(db, ["PACKER"], { zoneIds: [zone.id] });
  const qa = await createActor(db, ["QA"], { zoneIds: [zone.id] });
  const built = await createOrder(db, {
    zoneId: zone.id,
    status: "PACKING",
    version: 2,
    claimedById: packer.userId,
    lines: [{ quantity: pallets, pickStatus: "PICKED" }],
    packages: Array.from({ length: pallets }, () => ({
      pallet: true,
      weightOz: 6400,
      items: [{ line: 0, quantity: 1 }],
    })),
  });
  const ids = built.packages.map((p) => p.id);
  return { zone, packer, qa, ids, ...built };
}

async function requirePlacards(on: boolean) {
  const admin = await createActor(db, ["ADMIN"]);
  await updateSettings(db, admin, { freightRequirePlacards: on });
}

const finish = (packer: UserActor, orderId: string) =>
  completePack(db, packer, { orderId, expectedVersion: 2, after: "queue" });

const printPlacards = (qa: UserActor, orderId: string, placards: string[]) =>
  markPaperworkPrinted(db, qa, { orderId, placards });

const missing = (...numbers: number[]) =>
  numbers.map((n) => ({ messageKey: "errors.freight.placardsMissing", params: { package: n } }));

const placardsOf = async (packer: UserActor, orderId: string) =>
  (await getPackView(db, packer, { orderId })).packages.map((p) => p.placard);

describe("with Require placards off (the default)", () => {
  it("finishes packing with no placard printed, and the screen shows no placard state", async () => {
    const { packer, order } = await freightPacked(2);

    const view = await getPackView(db, packer, { orderId: order.id });
    expect(view.packages.map((p) => p.placard)).toEqual([null, null]);
    expect(view.unmet).toEqual([]);

    await finish(packer, order.id);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("QA");
  });
});

describe("with Require placards on", () => {
  beforeEach(() => requirePlacards(true));

  it("refuses to finish until every pallet is printed and applied", async () => {
    const { packer, qa, order, ids } = await freightPacked(2);
    const [first, second] = ids as [string, string];

    await expect(finish(packer, order.id)).rejects.toMatchObject({
      messageKey: "errors.workflow.gateFailed",
      unmet: missing(1, 2),
    });

    await printPlacards(qa, order.id, ids);
    // Printed isn't enough: each one has to be on its pallet.
    await expect(finish(packer, order.id)).rejects.toMatchObject({ unmet: missing(1, 2) });

    await setPlacardApplied(db, packer, { packageId: first, applied: true });
    const result = await setPlacardApplied(db, packer, { packageId: second, applied: true });
    expect(result.unmet).toEqual([]);

    await finish(packer, order.id);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("QA");
  });

  it("shows each pallet's placard state on the packing screen", async () => {
    const { packer, qa, order, ids } = await freightPacked(2);
    const [first] = ids as [string, string];

    let view = await getPackView(db, packer, { orderId: order.id });
    expect(view.packages.map((p) => p.placard)).toEqual([
      { printedAt: null, appliedAt: null },
      { printedAt: null, appliedAt: null },
    ]);
    expect(view.unmet).toEqual(missing(1, 2));

    await printPlacards(qa, order.id, ids);
    await setPlacardApplied(db, packer, { packageId: first, applied: true });
    view = await getPackView(db, packer, { orderId: order.id });
    expect(view.packages.map((p) => p.placard)).toEqual([
      { printedAt: expect.any(Date), appliedAt: expect.any(Date) },
      { printedAt: expect.any(Date), appliedAt: null },
    ]);
    expect(view.unmet).toEqual(missing(2));
  });

  it("ignores discarded pallets", async () => {
    const { packer, qa, order, ids } = await freightPacked(2);
    const [first, second] = ids as [string, string];
    await printPlacards(qa, order.id, ids);
    await setPlacardApplied(db, packer, { packageId: first, applied: true });
    expect(await placardsUnmet(db, order.id)).toEqual(missing(2));

    // A repack threw the second pallet away.
    await db.package.update({ where: { id: second }, data: { discardedAt: new Date() } });
    expect(await placardsUnmet(db, order.id)).toEqual([]);
  });
});

describe("ticking Applied", () => {
  it("records who applied it and when, and audits it", async () => {
    const { packer, qa, order, ids } = await freightPacked(1);
    const [only] = ids as [string];
    await printPlacards(qa, order.id, ids);
    const now = new Date("2026-11-25T18:00:00Z");

    await setPlacardApplied(db, packer, { packageId: only, applied: true }, { now });

    const row = await db.package.findUniqueOrThrow({ where: { id: only } });
    expect(row).toMatchObject({ placardAppliedAt: now, placardAppliedById: packer.userId });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { action: "package.setPlacardApplied", entityId: only },
    });
    expect(audit).toMatchObject({
      orderId: order.id,
      actorId: packer.userId,
      before: expect.objectContaining({ placardApplied: false }),
      after: expect.objectContaining({ placardApplied: true }),
    });
  });

  it("can be unticked", async () => {
    const { packer, qa, order, ids } = await freightPacked(1);
    const [only] = ids as [string];
    await printPlacards(qa, order.id, ids);
    await setPlacardApplied(db, packer, { packageId: only, applied: true });

    await setPlacardApplied(db, packer, { packageId: only, applied: false });

    const row = await db.package.findUniqueOrThrow({ where: { id: only } });
    expect(row).toMatchObject({ placardAppliedAt: null, placardAppliedById: null });
  });

  it("refuses a placard that isn't printed", async () => {
    const { packer, ids } = await freightPacked(1);

    await expect(
      setPlacardApplied(db, packer, { packageId: ids[0] ?? "", applied: true }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.placardNotPrinted" });
  });

  it("refuses a box, and needs the packer's claim", async () => {
    const { packer, qa, order, ids } = await freightPacked(1);
    await printPlacards(qa, order.id, ids);
    const other = await createActor(db, ["PACKER"]);
    await expect(
      setPlacardApplied(db, other, { packageId: ids[0] ?? "", applied: true }),
    ).rejects.toMatchObject({ messageKey: "errors.workflow.claimRequired" });

    const boxed = await createOrder(db, {
      status: "PACKING",
      claimedById: packer.userId,
      packages: [{}],
    });
    await expect(
      setPlacardApplied(db, packer, { packageId: boxed.packages[0]?.id ?? "", applied: true }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.packing.kindNotAllowed" });
  });

  it("is forbidden to roles that don't pack", async () => {
    const { ids } = await freightPacked(1);
    const scheduler = await createActor(db, ["SCHEDULER"]);

    await expect(
      setPlacardApplied(db, scheduler, { packageId: ids[0] ?? "", applied: true }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });
});

describe("a pallet change after applying", () => {
  beforeEach(() => requirePlacards(true));

  async function allApplied(pallets: number) {
    const built = await freightPacked(pallets);
    await printPlacards(built.qa, built.order.id, built.ids);
    for (const packageId of built.ids)
      await setPlacardApplied(db, built.packer, { packageId, applied: true });
    return built;
  }

  it("clears that pallet's printed and applied state on a new weight", async () => {
    const { packer, order, ids } = await allApplied(2);

    await setWeight(db, packer, { packageId: ids[1] ?? "", weightOz: 7000 });

    expect(await placardsOf(packer, order.id)).toEqual([
      { printedAt: expect.any(Date), appliedAt: expect.any(Date) },
      { printedAt: null, appliedAt: null },
    ]);
    const cleared = await db.package.findUniqueOrThrow({ where: { id: ids[1] } });
    expect(cleared.placardAppliedById).toBeNull();
    await expect(finish(packer, order.id)).rejects.toMatchObject({ unmet: missing(2) });
  });

  it("clears every pallet's when one is added", async () => {
    const { packer, order } = await allApplied(2);

    await addPallet(db, packer, {
      orderId: order.id,
      lengthIn: 48,
      widthIn: 40,
      heightIn: 30,
      weightOz: 3200,
      idempotencyKey: key(),
    });

    expect(await placardsOf(packer, order.id)).toEqual([
      { printedAt: null, appliedAt: null },
      { printedAt: null, appliedAt: null },
      { printedAt: null, appliedAt: null },
    ]);
  });
});
