import { readFileSync } from "node:fs";
import type { Db, Role } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { acceptInvitation } from "../identity/sign-in";
import { createStationUser, listUsers, setUserZones } from "../identity/users";
import type { UserActor } from "../permissions";
import { zonesOf } from "./access";
import { archiveZone, createZone } from "./service";

// SPEC-zones "Zone access": an Admin sets each user's zones on the user edit page (`user.manage`,
// audited), station-only users too; new users get the default zone; the migration gives every
// existing user Standard (success criterion 1).

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let keys = 0;
async function zone(admin: UserActor, name: string): Promise<string> {
  keys += 1;
  return (
    await createZone(db, admin, {
      idempotencyKey: `user-zone-${String(keys).padStart(4, "0")}`,
      name,
      stageOrder: "PICK_PACK_QA",
      shippingMode: "CARRIER_LABELS",
    })
  ).id;
}

const zoneNames = async (actor: UserActor) => (await zonesOf(db, actor)).map((z) => z.name);

describe("setUserZones", () => {
  let admin: UserActor;
  let standard: string;
  let annex: string;
  beforeEach(async () => {
    admin = await createActor(db, ["ADMIN"]);
    standard = await standardZoneId(db);
    annex = await zone(admin, "Annex");
  });

  it("replaces a user's zones, audits the change and returns them on the summary", async () => {
    const picker = await createActor(db, ["PICKER"]);

    const summary = await setUserZones(db, admin, { id: picker.userId, zoneIds: [annex] });
    expect(summary.zoneIds).toEqual([annex]);
    expect(await zoneNames(picker)).toEqual(["Annex"]);

    await setUserZones(db, admin, { id: picker.userId, zoneIds: [annex, standard, annex] });
    expect(await zoneNames(picker)).toEqual(["Standard", "Annex"]);
    const listed = (await listUsers(db, admin)).users.find((u) => u.id === picker.userId);
    expect(listed?.zoneIds).toEqual([standard, annex]);

    await setUserZones(db, admin, { id: picker.userId, zoneIds: [] });
    expect(await zoneNames(picker)).toEqual([]);

    const audits = await db.auditEvent.findMany({
      where: { entityId: picker.userId, action: "user.zones.update" },
      orderBy: { at: "asc" },
    });
    expect(audits.map((a) => [a.before, a.after])).toEqual([
      [{ zoneIds: [standard] }, { zoneIds: [annex] }],
      [{ zoneIds: [annex] }, { zoneIds: [standard, annex].sort() }],
      [{ zoneIds: [standard, annex].sort() }, { zoneIds: [] }],
    ]);
  });

  it("sets zones for station-only users too", async () => {
    const stationUser = await createStationUser(db, admin, {
      name: "Luis",
      roles: ["PICKER"],
      pin: "482916",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(stationUser.zoneIds).toEqual([standard]);

    const updated = await setUserZones(db, admin, { id: stationUser.id, zoneIds: [annex] });
    expect(updated).toMatchObject({ stationOnly: true, zoneIds: [annex] });
  });

  it("refuses archived and unknown zones, and an unknown user", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const old = await zone(admin, "Old");
    await archiveZone(db, admin, { id: old });

    for (const zoneIds of [[old], [crypto.randomUUID()]]) {
      await expect(setUserZones(db, admin, { id: picker.userId, zoneIds })).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
    }
    expect(await zoneNames(picker)).toEqual(["Standard"]);
    await expect(
      setUserZones(db, admin, { id: crypto.randomUUID(), zoneIds: [annex] }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("leaves archived zones off the summary, so saving the user's other zones still works", async () => {
    const picker = await createActor(db, ["PICKER"]);
    const old = await zone(admin, "Old");
    await setUserZones(db, admin, { id: picker.userId, zoneIds: [standard, old] });
    await archiveZone(db, admin, { id: old });

    const listed = (await listUsers(db, admin)).users.find((u) => u.id === picker.userId);
    expect(listed?.zoneIds).toEqual([standard]);
    const saved = await setUserZones(db, admin, {
      id: picker.userId,
      zoneIds: [...(listed?.zoneIds ?? []), annex],
    });
    expect(saved.zoneIds).toEqual([standard, annex]);
  });

  it("releases the user's claims in the zones taken away, audited", async () => {
    const picker = await createActor(db, ["PICKER"], { zoneIds: [standard, annex] });
    const claim = { status: "PICKING" as const, claimedById: picker.userId, claimedAt: new Date() };
    const kept = await createOrder(db, claim);
    const lost = await createOrder(db, { ...claim, zoneId: annex });

    await setUserZones(db, admin, { id: picker.userId, zoneIds: [standard] });

    const row = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
    expect(await row(kept.order.id)).toMatchObject({ claimedById: picker.userId });
    expect(await row(lost.order.id)).toMatchObject({
      claimedById: null,
      claimedAt: null,
      version: lost.order.version + 1,
    });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: lost.order.id, action: "order.release" },
    });
    expect(audit).toMatchObject({ actorId: admin.userId, orderId: lost.order.id });
  });

  it.each(["PICKER", "PACKER", "QA", "SHIPPER"] satisfies Role[])("forbids a %s", async (role) => {
    const actor = await createActor(db, [role]);
    await expect(
      setUserZones(db, actor, { id: actor.userId, zoneIds: [annex] }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(await zoneNames(actor)).toEqual(["Standard"]);
  });

  it("doesn't limit an Admin, whatever their rows say", async () => {
    const other = await createActor(db, ["ADMIN"]);
    await setUserZones(db, admin, { id: other.userId, zoneIds: [] });
    expect(await zoneNames(other)).toEqual(["Standard", "Annex"]);
  });
});

describe("new users", () => {
  it("get the default zone when they accept an invitation or sign in as an ADMIN_EMAILS admin", async () => {
    const invited = await db.user.create({
      data: { name: "New", email: "new@example.test", roles: [] },
    });
    await acceptInvitation(db, invited, []);
    const boss = await db.user.create({
      data: { name: "Boss", email: "boss@example.test", roles: [] },
    });
    await acceptInvitation(db, boss, ["boss@example.test"]);

    const standard = await standardZoneId(db);
    for (const user of [invited, boss]) {
      expect(await db.userZone.findMany({ where: { userId: user.id } })).toMatchObject([
        { zoneId: standard },
      ]);
    }
  });
});

const migration = readFileSync(
  new URL(
    "../../../db/prisma/migrations/20261124150000_zones_user_access/migration.sql",
    import.meta.url,
  ),
  "utf8",
);

class Rollback extends Error {}

describe("user zones backfill", () => {
  it("gives every existing user, Admins included, the default zone", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    const packer = await createActor(db, ["PACKER"]);
    const standard = await standardZoneId(db);
    await zone(admin, "Annex");

    const section = /-- backfill:begin([\s\S]*)-- backfill:end/.exec(migration)?.[1];
    if (!section) throw new Error("migration has no backfill section");

    let rows: { user_id: string; zone_id: string }[] = [];
    await db
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe("DELETE FROM user_zones");
        await tx.$executeRawUnsafe(section);
        // Running it twice changes nothing.
        await tx.$executeRawUnsafe(section);
        rows = await tx.$queryRawUnsafe(
          "SELECT user_id::text, zone_id::text FROM user_zones ORDER BY user_id",
        );
        throw new Rollback();
      })
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(rows).toEqual(
      [admin, picker, packer]
        .map((a) => ({ user_id: a.userId, zone_id: standard }))
        .sort((a, b) => a.user_id.localeCompare(b.user_id)),
    );
  });
});
