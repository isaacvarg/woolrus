import type { PickGroupFilter, PickGroupMatch } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { FakeLumexiaClient } from "../adapters/lumexia/fake";
import type { UserActor } from "../permissions";
import { getSettings, updateSettings } from "../settings/service";
import {
  createPickGroup,
  deletePickGroup,
  listPickGroupItemTypes,
  listPickGroups,
  movePickGroup,
  updatePickGroup,
} from "./groups";

// SPEC-picking A2 "Pick groups" (admin half), success criteria 25 and 27.

const db: Db = testDb();
afterAll(() => db.$disconnect());

const OIL = "0190a000-0000-7000-8000-0000000000a1";
const SAMPLE_TYPE = "0190a000-0000-7000-8000-0000000000a2";
const GONE = "0190a000-0000-7000-8000-0000000000ff";

let keys = 0;
const key = () => `key-${String(++keys).padStart(8, "0")}`;
const nameContains = (value: string): PickGroupFilter => ({ type: "nameContains", value });
const create = (
  actor: UserActor,
  name: string,
  filters = [nameContains(name)],
  match: PickGroupMatch = "any",
) => createPickGroup(db, actor, { idempotencyKey: key(), name, filters, match });
const auditFor = (entityId: string) =>
  db.auditEvent.findMany({ where: { entityId }, orderBy: { at: "asc" } });

let admin: UserActor;
let picker: UserActor;
beforeEach(async () => {
  await resetDb(db);
  admin = await createActor(db, ["ADMIN"]);
  picker = await createActor(db, ["PICKER"]);
});

describe("createPickGroup", () => {
  it("appends the group last, trimmed, with its filters, and audits it", async () => {
    const samples = await create(admin, "Samples");
    const pails = await createPickGroup(db, admin, {
      idempotencyKey: key(),
      name: "Pails",
      filters: [
        { type: "skuContains", value: "-PAIL" },
        { type: "itemType", lumexiaItemTypeId: OIL.toUpperCase() },
      ],
      match: "any",
    });
    expect(pails.position).toBeGreaterThan(samples.position);
    // Item type ids are stored the way Postgres prints uuids.
    expect(pails.filters).toEqual([
      { type: "skuContains", value: "-PAIL" },
      { type: "itemType", lumexiaItemTypeId: OIL },
    ]);

    const [audit] = await auditFor(pails.id);
    expect(audit).toMatchObject({ entityType: "PickGroup", action: "create", before: null });
    expect(audit?.after).toEqual(pails);
  });

  it("replays a create with the same key", async () => {
    const input = {
      idempotencyKey: key(),
      name: "Samples",
      filters: [nameContains("Sample")],
      match: "any" as const,
    };
    const first = await createPickGroup(db, admin, input);
    expect(await createPickGroup(db, admin, input)).toEqual(first);
    expect((await listPickGroups(db, admin)).groups).toHaveLength(1);
  });

  it("is forbidden to a picker", async () => {
    await expect(create(picker, "Samples")).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(await db.pickGroup.count()).toBe(0);
  });

  it("refuses a duplicate name ignoring case, the catch-all's included", async () => {
    await create(admin, "Samples");
    await expect(create(admin, " SAMPLES")).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.pickGroup.nameTaken",
    });
    await updateSettings(db, admin, { pickGroupCatchAllName: "Leftovers" });
    await expect(create(admin, "leftovers")).rejects.toMatchObject({
      messageKey: "errors.pickGroup.nameTaken",
    });
  });

  it("refuses the catch-all's default name in any language while the catch-all has no name", async () => {
    for (const name of ["everything else", "TODO LO DEMÁS"]) {
      await expect(create(admin, name)).rejects.toMatchObject({
        kind: "CONFLICT",
        messageKey: "errors.pickGroup.nameTaken",
      });
    }
    // Once the catch-all has its own name, the default is free.
    await updateSettings(db, admin, { pickGroupCatchAllName: "Leftovers" });
    await expect(create(admin, "Everything else")).resolves.toMatchObject({
      name: "Everything else",
    });
  });

  it("is refused by the database too: lower(name) unique, 1–10 filters", async () => {
    await create(admin, "Samples");
    const insert = (name: string, filters: string) =>
      db.$executeRaw`INSERT INTO pick_groups (id, name, position, filters, updated_at)
        VALUES (gen_random_uuid(), ${name}, 9, ${filters}::jsonb, now())`;
    const one = JSON.stringify([nameContains("x")]);
    await expect(insert("SAMPLES", one)).rejects.toThrow(/pick_groups_name_lower/);
    await expect(insert("Empty", "[]")).rejects.toThrow(/pick_groups_filters_count/);
    await expect(
      insert("Eleven", JSON.stringify(Array(11).fill(nameContains("x")))),
    ).rejects.toThrow(/pick_groups_filters_count/);
    await expect(insert("Object", "{}")).rejects.toThrow(/pick_groups_filters_count/);
    await expect(insert("Ten", JSON.stringify(Array(10).fill(nameContains("x"))))).resolves.toBe(1);
  });
});

describe("updatePickGroup", () => {
  it("renames and replaces the filters, audited with before and after", async () => {
    const group = await create(admin, "Samples");
    const updated = await updatePickGroup(db, admin, {
      id: group.id,
      name: "Sample sizes",
      filters: [nameContains("Sample"), { type: "skuContains", value: "-SMP" }],
      match: "any",
    });
    expect(updated).toMatchObject({ id: group.id, name: "Sample sizes", position: group.position });
    expect(updated.filters).toHaveLength(2);

    const audit = (await auditFor(group.id)).at(-1);
    expect(audit).toMatchObject({ action: "update" });
    expect(audit?.before).toEqual(group);
    expect(audit?.after).toEqual(updated);
  });

  it("keeps its own name in another case, refuses another group's or the catch-all's", async () => {
    const group = await create(admin, "Samples");
    await create(admin, "Pails");
    await updateSettings(db, admin, { pickGroupCatchAllName: "Leftovers" });
    await expect(
      updatePickGroup(db, admin, {
        id: group.id,
        name: "SAMPLES",
        filters: group.filters,
        match: group.match,
      }),
    ).resolves.toMatchObject({ name: "SAMPLES" });
    for (const name of ["pails", "LEFTOVERS"]) {
      await expect(
        updatePickGroup(db, admin, {
          id: group.id,
          name,
          filters: group.filters,
          match: group.match,
        }),
      ).rejects.toMatchObject({ messageKey: "errors.pickGroup.nameTaken" });
    }
  });

  it("is forbidden to a picker, and an unknown id is not found", async () => {
    const group = await create(admin, "Samples");
    await expect(
      updatePickGroup(db, picker, {
        id: group.id,
        name: "X",
        filters: group.filters,
        match: group.match,
      }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(
      updatePickGroup(db, admin, {
        id: GONE,
        name: "X",
        filters: group.filters,
        match: group.match,
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", messageKey: "errors.pickGroup.notFound" });
  });
});

// SPEC-picking A3, success criterion 30.
describe("pick group match", () => {
  it("is stored on create and returned by the list", async () => {
    const pails = await create(admin, "Pails", [nameContains("Pail")], "all");
    expect(pails.match).toBe("all");
    expect((await listPickGroups(db, admin)).groups).toEqual([
      expect.objectContaining({ name: "Pails", match: "all" }),
    ]);
  });

  it("is replaced by an update, audited in before and after", async () => {
    const pails = await create(admin, "Pails");
    const updated = await updatePickGroup(db, admin, {
      id: pails.id,
      name: pails.name,
      filters: pails.filters,
      match: "all",
    });
    expect(updated.match).toBe("all");

    const audit = (await auditFor(pails.id)).at(-1);
    expect(audit?.before).toMatchObject({ match: "any" });
    expect(audit?.after).toMatchObject({ match: "all" });
  });

  it("reads back as any for a row written without one, as before the migration", async () => {
    await db.$executeRaw`INSERT INTO pick_groups (id, name, position, filters, updated_at)
      VALUES (gen_random_uuid(), 'Old', 1, ${JSON.stringify([nameContains("x")])}::jsonb, now())`;
    expect((await listPickGroups(db, admin)).groups).toEqual([
      expect.objectContaining({ name: "Old", match: "any" }),
    ]);
  });
});

describe("movePickGroup", () => {
  it("swaps with the neighbour, audited; first up and last down change nothing", async () => {
    const a = await create(admin, "A");
    const b = await create(admin, "B");
    const c = await create(admin, "C");
    const names = (list: { groups: { name: string }[] }) => list.groups.map((g) => g.name);

    expect(names(await movePickGroup(db, admin, { id: c.id, direction: "up" }))).toEqual([
      "A",
      "C",
      "B",
    ]);
    const audit = (await auditFor(c.id)).at(-1);
    expect(audit).toMatchObject({ action: "move", before: { position: c.position } });
    expect(audit?.after).toMatchObject({ position: b.position, direction: "up" });

    expect(names(await movePickGroup(db, admin, { id: a.id, direction: "up" }))).toEqual([
      "A",
      "C",
      "B",
    ]);
    expect(names(await movePickGroup(db, admin, { id: b.id, direction: "down" }))).toEqual([
      "A",
      "C",
      "B",
    ]);
    expect(await auditFor(a.id)).toHaveLength(1);
  });

  it("is forbidden to a picker, and an unknown id is not found", async () => {
    const a = await create(admin, "A");
    await create(admin, "B");
    await expect(movePickGroup(db, picker, { id: a.id, direction: "down" })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    await expect(movePickGroup(db, admin, { id: GONE, direction: "up" })).rejects.toMatchObject({
      messageKey: "errors.pickGroup.notFound",
    });
  });
});

describe("deletePickGroup", () => {
  it("deletes the row, audited with what it was", async () => {
    const group = await create(admin, "Samples");
    await expect(deletePickGroup(db, picker, { id: group.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    expect(await deletePickGroup(db, admin, { id: group.id })).toEqual({ id: group.id });
    expect((await listPickGroups(db, admin)).groups).toEqual([]);
    const audit = (await auditFor(group.id)).at(-1);
    expect(audit).toMatchObject({ action: "delete", after: null });
    expect(audit?.before).toEqual(group);
    await expect(deletePickGroup(db, admin, { id: group.id })).rejects.toMatchObject({
      messageKey: "errors.pickGroup.notFound",
    });
  });
});

describe("listPickGroups", () => {
  it("lists groups in order with the catch-all's settings, for anyone who can read orders", async () => {
    await create(admin, "Samples");
    await create(admin, "Pails");
    expect(await listPickGroups(db, picker)).toEqual({
      groups: [
        expect.objectContaining({ name: "Samples", filters: [nameContains("Samples")] }),
        expect.objectContaining({ name: "Pails" }),
      ],
      catchAllName: null,
      allowMultiple: false,
    });
  });
});

describe("pick group settings (criterion 27)", () => {
  it("default to off and null; only an admin changes them, audited", async () => {
    expect(await getSettings(db, admin)).toMatchObject({
      pickGroupsAllowMultiple: false,
      pickGroupCatchAllName: null,
    });
    await expect(
      updateSettings(db, picker, { pickGroupsAllowMultiple: true }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(
      updateSettings(db, picker, { pickGroupCatchAllName: "Other" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });

    const updated = await updateSettings(db, admin, {
      pickGroupsAllowMultiple: true,
      pickGroupCatchAllName: "x".repeat(60),
    });
    expect(updated).toMatchObject({
      pickGroupsAllowMultiple: true,
      pickGroupCatchAllName: "x".repeat(60),
    });
    const audit = await db.auditEvent.findFirstOrThrow({ where: { entityType: "Settings" } });
    expect(audit.before).toEqual({ pickGroupsAllowMultiple: false, pickGroupCatchAllName: null });
    expect(await listPickGroups(db, admin)).toMatchObject({
      allowMultiple: true,
      catchAllName: "x".repeat(60),
    });

    await updateSettings(db, admin, { pickGroupCatchAllName: null });
    expect((await getSettings(db, admin)).pickGroupCatchAllName).toBeNull();
  });

  it("refuses clearing the catch-all's name while a group has its default name", async () => {
    await updateSettings(db, admin, { pickGroupCatchAllName: "Leftovers" });
    await create(admin, "Todo lo demás");
    await expect(updateSettings(db, admin, { pickGroupCatchAllName: null })).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.pickGroup.nameTaken",
    });
    expect((await getSettings(db, admin)).pickGroupCatchAllName).toBe("Leftovers");
  });

  it("refuses a catch-all name a group has, and 0 or 61 characters in the database", async () => {
    await create(admin, "Samples");
    await expect(
      updateSettings(db, admin, { pickGroupCatchAllName: "SAMPLES" }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.pickGroup.nameTaken" });
    for (const name of ["", "x".repeat(61)]) {
      await expect(
        db.$executeRaw`UPDATE settings SET pick_group_catch_all_name = ${name}`,
      ).rejects.toThrow(/settings_pick_group_catch_all_name_length/);
    }
  });
});

describe("listPickGroupItemTypes", () => {
  function world(): FakeLumexiaClient {
    const fake = new FakeLumexiaClient();
    fake.addType("item", { id: OIL, name: "Fragrance Oil" });
    fake.addType("item", { id: SAMPLE_TYPE, name: "Sample" });
    return fake;
  }
  const connect = (client: FakeLumexiaClient | null) => async () => client;
  const typed = (id: string): PickGroupFilter => ({ type: "itemType", lumexiaItemTypeId: id });

  it("returns Lumexia's item types and marks a saved id it no longer returns", async () => {
    await create(admin, "Oils", [typed(OIL), typed(GONE), nameContains("Oil")]);
    await create(admin, "More oils", [typed(GONE)]);
    expect(await listPickGroupItemTypes(db, admin, connect(world()))).toEqual({
      readOnly: false,
      types: [
        { id: OIL, name: "Fragrance Oil", removed: false },
        { id: SAMPLE_TYPE, name: "Sample", removed: false },
        { id: GONE, name: null, removed: true },
      ],
    });
  });

  it("returns the saved ids without names, read-only, when Lumexia is down or not configured", async () => {
    await create(admin, "Oils", [typed(OIL)]);
    const fake = world();
    fake.setDown(true);
    const down = await listPickGroupItemTypes(db, admin, connect(fake));
    expect(down).toMatchObject({
      readOnly: true,
      types: [{ id: OIL, name: null, removed: false }],
    });
    expect(down.messageKey).toMatch(/^errors\.lumexia\./);
    expect(await listPickGroupItemTypes(db, admin, connect(null))).toEqual({
      readOnly: true,
      messageKey: "errors.lumexia.unconfigured",
      types: [{ id: OIL, name: null, removed: false }],
    });
  });

  it("is forbidden to a picker", async () => {
    await expect(listPickGroupItemTypes(db, picker, connect(world()))).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });
});
