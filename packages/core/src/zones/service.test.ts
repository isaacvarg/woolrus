import type { CreateZoneInput } from "@woolrus/contracts";
import type { Db, WorkflowStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { UserActor } from "../permissions";
import {
  archiveZone,
  createZone,
  defaultZone,
  listZones,
  reorderZones,
  updateZone,
} from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let keys = 0;
const freight = (overrides: Partial<CreateZoneInput> = {}): CreateZoneInput => {
  keys += 1;
  return {
    idempotencyKey: `zone-key-${String(keys).padStart(4, "0")}`,
    name: "Freight",
    stageOrder: "PICK_QA_PACK",
    shippingMode: "FREIGHT",
    ...overrides,
  };
};

const auditActions = async (entityId: string) =>
  (await db.auditEvent.findMany({ where: { entityId }, orderBy: { at: "asc" } })).map(
    (e) => e.action,
  );

describe("zones", () => {
  let admin: UserActor;
  beforeEach(async () => {
    admin = await createActor(db, ["ADMIN"]);
  });

  it("always has Standard as the default zone (pick → pack → QA, carrier labels)", async () => {
    const standard = await defaultZone(db);
    expect(standard).toMatchObject({
      name: "Standard",
      stageOrder: "PICK_PACK_QA",
      shippingMode: "CARRIER_LABELS",
      isDefault: true,
      archivedAt: null,
    });
    expect((await defaultZone(db)).id).toBe(standard.id);
    expect(await db.zone.count()).toBe(1);
  });

  it("creates a zone after the others, lists them in position order, and audits it", async () => {
    const zone = await createZone(db, admin, freight());
    expect(zone).toMatchObject({
      name: "Freight",
      stageOrder: "PICK_QA_PACK",
      shippingMode: "FREIGHT",
      isDefault: false,
      archived: false,
      openOrders: 0,
    });
    const list = await listZones(db, admin, { includeArchived: false });
    expect(list.map((z) => z.name)).toEqual(["Standard", "Freight"]);
    expect(list[1]?.position).toBeGreaterThan(list[0]?.position ?? 0);
    expect(await auditActions(zone.id)).toEqual(["create"]);
  });

  it("returns the original zone when a create is replayed", async () => {
    const input = freight();
    const first = await createZone(db, admin, input);
    expect(await createZone(db, admin, input)).toEqual(first);
    expect(await db.zone.count()).toBe(2);
  });

  it("counts a zone's open orders, not its completed or cancelled ones", async () => {
    const standard = await defaultZone(db);
    for (const status of ["PENDING", "ON_HOLD", "COMPLETED", "CANCELLED"] as WorkflowStatus[]) {
      await createOrder(db, { status, zoneId: standard.id });
    }
    const [listed] = await listZones(db, admin, { includeArchived: false });
    expect(listed?.openOrders).toBe(2);
  });

  it("refuses pick → QA → pack with carrier labels, on create and on update", async () => {
    await expect(
      createZone(db, admin, freight({ shippingMode: "CARRIER_LABELS" })),
    ).rejects.toMatchObject({
      kind: "BAD_REQUEST",
      messageKey: "errors.zones.labelsNeedPackBeforeQa",
    });

    const zone = await createZone(db, admin, freight());
    await expect(
      updateZone(db, admin, { id: zone.id, shippingMode: "CARRIER_LABELS" }),
    ).rejects.toMatchObject({ messageKey: "errors.zones.labelsNeedPackBeforeQa" });

    const parcels = await createZone(
      db,
      admin,
      freight({ name: "Pallets", stageOrder: "PICK_PACK_QA", shippingMode: "CARRIER_LABELS" }),
    );
    await expect(
      updateZone(db, admin, { id: parcels.id, stageOrder: "PICK_QA_PACK" }),
    ).rejects.toMatchObject({ messageKey: "errors.zones.labelsNeedPackBeforeQa" });
  });

  it("changes a zone's flow and name with no open orders, audited with before and after", async () => {
    const zone = await createZone(db, admin, freight());
    await createOrder(db, { status: "COMPLETED", zoneId: zone.id });
    await createOrder(db, { status: "CANCELLED", zoneId: zone.id });

    const updated = await updateZone(db, admin, {
      id: zone.id,
      name: "Loose freight",
      stageOrder: "PICK_PACK_QA",
    });
    expect(updated).toMatchObject({ name: "Loose freight", stageOrder: "PICK_PACK_QA" });

    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: zone.id, action: "update" },
    });
    expect(audit.before).toMatchObject({ name: "Freight", stageOrder: "PICK_QA_PACK" });
    expect(audit.after).toMatchObject({ name: "Loose freight", stageOrder: "PICK_PACK_QA" });
  });

  it("refuses a flow change while the zone has an open order, but still allows a rename", async () => {
    const zone = await createZone(db, admin, freight());
    await createOrder(db, { status: "ON_HOLD", zoneId: zone.id });

    await expect(
      updateZone(db, admin, { id: zone.id, stageOrder: "PICK_PACK_QA" }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.zones.hasOpenOrders" });
    await expect(
      updateZone(db, admin, { id: zone.id, shippingMode: "FREIGHT", name: "Pallet freight" }),
    ).resolves.toMatchObject({ name: "Pallet freight" });
  });

  it("archives a zone with no open orders and refuses one with an open order", async () => {
    const busy = await createZone(db, admin, freight());
    await createOrder(db, { status: "PACKING", zoneId: busy.id });
    await expect(archiveZone(db, admin, { id: busy.id })).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.zones.hasOpenOrders",
    });

    const idle = await createZone(db, admin, freight({ name: "Will call" }));
    await createOrder(db, { status: "COMPLETED", zoneId: idle.id });
    expect(await archiveZone(db, admin, { id: idle.id })).toMatchObject({ archived: true });
    expect((await listZones(db, admin, { includeArchived: false })).map((z) => z.name)).toEqual([
      "Standard",
      "Freight",
    ]);
    expect(await listZones(db, admin, { includeArchived: true })).toHaveLength(3);
    expect(await auditActions(idle.id)).toEqual(["create", "archive"]);

    await expect(updateZone(db, admin, { id: idle.id, name: "Again" })).rejects.toMatchObject({
      messageKey: "errors.zones.archived",
    });
  });

  it("keeps Standard: it can't be archived and its flow can't change, but it can be renamed", async () => {
    const standard = await defaultZone(db);
    await expect(archiveZone(db, admin, { id: standard.id })).rejects.toMatchObject({
      messageKey: "errors.zones.defaultFixed",
    });
    await expect(
      updateZone(db, admin, { id: standard.id, shippingMode: "FREIGHT" }),
    ).rejects.toMatchObject({ messageKey: "errors.zones.defaultFixed" });
    await expect(
      updateZone(db, admin, { id: standard.id, stageOrder: "PICK_QA_PACK" }),
    ).rejects.toMatchObject({ messageKey: "errors.zones.defaultFixed" });
    // Sending the current flow back (a form saving every field) is not a change.
    await expect(
      updateZone(db, admin, {
        id: standard.id,
        name: "Parcels",
        stageOrder: "PICK_PACK_QA",
        shippingMode: "CARRIER_LABELS",
      }),
    ).resolves.toMatchObject({ name: "Parcels", isDefault: true });
  });

  it("refuses a name another unarchived zone has, ignoring case; an archived zone frees it", async () => {
    const zone = await createZone(db, admin, freight());
    await expect(createZone(db, admin, freight({ name: "freight" }))).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.zones.nameTaken",
    });
    await expect(updateZone(db, admin, { id: zone.id, name: "STANDARD" })).rejects.toMatchObject({
      messageKey: "errors.zones.nameTaken",
    });
    await archiveZone(db, admin, { id: zone.id });
    await expect(createZone(db, admin, freight())).resolves.toMatchObject({ name: "Freight" });
  });

  it("reorders the unarchived zones, audited, and refuses a list that doesn't match", async () => {
    const standard = await defaultZone(db);
    const a = await createZone(db, admin, freight({ name: "A" }));
    const b = await createZone(db, admin, freight({ name: "B" }));

    const list = await reorderZones(db, admin, { ids: [b.id, standard.id, a.id] });
    expect(list.map((z) => z.name)).toEqual(["B", "Standard", "A"]);
    expect(await auditActions(b.id)).toEqual(["create", "reorder"]);

    await expect(reorderZones(db, admin, { ids: [a.id, b.id] })).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.conflict",
    });
  });

  it("returns not found for an unknown zone", async () => {
    const id = "01900000-0000-7000-8000-000000000000";
    await expect(updateZone(db, admin, { id, name: "X" })).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
    await expect(archiveZone(db, admin, { id })).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });
});

describe("zone permissions", () => {
  it("lets only zone.manage list, create, update, archive and reorder zones", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const zone = await createZone(db, admin, freight());
    const standard = await defaultZone(db);

    for (const roles of [["PICKER"], ["PACKER"], ["QA"], ["SHIPPER"], ["REPORTS"]] as const) {
      const actor = await createActor(db, roles);
      const forbidden = { kind: "FORBIDDEN", messageKey: "errors.forbidden" };
      await expect(listZones(db, actor, { includeArchived: false })).rejects.toMatchObject(
        forbidden,
      );
      await expect(createZone(db, actor, freight({ name: "Nope" }))).rejects.toMatchObject(
        forbidden,
      );
      await expect(updateZone(db, actor, { id: zone.id, name: "Nope" })).rejects.toMatchObject(
        forbidden,
      );
      await expect(archiveZone(db, actor, { id: zone.id })).rejects.toMatchObject(forbidden);
      await expect(reorderZones(db, actor, { ids: [zone.id, standard.id] })).rejects.toMatchObject(
        forbidden,
      );
    }
    expect(await db.zone.count()).toBe(2);
  });
});
