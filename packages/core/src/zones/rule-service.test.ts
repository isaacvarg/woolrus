import type { CreateZoneRuleInput } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { UserActor } from "../permissions";
import {
  createZoneRule,
  deleteZoneRule,
  listZoneRules,
  reorderZoneRules,
  testZoneRules,
  updateZoneRule,
} from "./rule-service";
import { archiveZone, createZone, defaultZone } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let keys = 0;
const key = () => {
  keys += 1;
  return `zone-rule-key-${String(keys).padStart(4, "0")}`;
};

const auditActions = async (entityId: string) =>
  (await db.auditEvent.findMany({ where: { entityId }, orderBy: { at: "asc" } })).map(
    (e) => e.action,
  );

let admin: UserActor;
let freightId: string;
beforeEach(async () => {
  admin = await createActor(db, ["ADMIN"]);
  const freight = await createZone(db, admin, {
    idempotencyKey: key(),
    name: "Freight",
    stageOrder: "PICK_QA_PACK",
    shippingMode: "FREIGHT",
  });
  freightId = freight.id;
});

const rule = (overrides: Partial<CreateZoneRuleInput> = {}): CreateZoneRuleInput => ({
  idempotencyKey: key(),
  name: "Freight method",
  zoneId: freightId,
  conditions: [{ type: "shippingMethod", contains: "Freight" }],
  enabled: true,
  ...overrides,
});

describe("zone rules admin", () => {
  it("creates rules at the end of the list, with their zone, and audits them", async () => {
    const first = await createZoneRule(db, admin, rule());
    const second = await createZoneRule(db, admin, rule({ name: "Heavy" }));

    expect(first).toMatchObject({ position: 0, zoneId: freightId, zoneName: "Freight" });
    expect(second.position).toBe(1);
    expect((await listZoneRules(db, admin)).map((r) => r.name)).toEqual([
      "Freight method",
      "Heavy",
    ]);
    expect(await auditActions(first.id)).toEqual(["create"]);
  });

  it("edits, enables and disables a rule, auditing before and after", async () => {
    const created = await createZoneRule(db, admin, rule());
    const updated = await updateZoneRule(db, admin, {
      id: created.id,
      enabled: false,
      conditions: [
        { type: "shippingMethod", contains: "LTL" },
        { type: "orderWeight", minLb: 150 },
      ],
    });

    expect(updated).toMatchObject({
      enabled: false,
      conditions: [{ contains: "LTL" }, { minLb: 150 }],
    });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: created.id, action: "update" },
    });
    expect(audit.before).toMatchObject({ enabled: true });
    expect(audit.after).toMatchObject({ enabled: false });
  });

  it("refuses a rule targeting an archived zone, and archiving a zone rules target", async () => {
    const other = await createZone(db, admin, {
      idempotencyKey: key(),
      name: "Old",
      stageOrder: "PICK_PACK_QA",
      shippingMode: "FREIGHT",
    });
    const target = await createZoneRule(db, admin, rule());
    await expect(archiveZone(db, admin, { id: freightId })).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.zones.hasRules",
    });

    await archiveZone(db, admin, { id: other.id });
    const archived = { kind: "CONFLICT", messageKey: "errors.zones.archived" };
    await expect(createZoneRule(db, admin, rule({ zoneId: other.id }))).rejects.toMatchObject(
      archived,
    );
    await expect(
      updateZoneRule(db, admin, { id: target.id, zoneId: other.id }),
    ).rejects.toMatchObject(archived);
    expect((await listZoneRules(db, admin)).map((r) => r.zoneId)).toEqual([freightId]);
  });

  it("deletes a rule and returns the rest; orders it placed keep their zone", async () => {
    const gone = await createZoneRule(db, admin, rule());
    const kept = await createZoneRule(db, admin, rule({ name: "Kept" }));
    const { order } = await createOrder(db, { zoneId: freightId });
    await db.order.update({
      where: { id: order.id },
      data: { zoneSource: "RULE", zoneRuleId: gone.id },
    });

    expect((await deleteZoneRule(db, admin, { id: gone.id })).map((r) => r.id)).toEqual([kept.id]);
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      zoneId: freightId,
      zoneSource: "RULE",
      zoneRuleId: null,
    });
    expect(await auditActions(gone.id)).toEqual(["create", "delete"]);
  });

  it("reorders the rules, auditing each move, and refuses a stale list", async () => {
    const a = await createZoneRule(db, admin, rule({ name: "A" }));
    const b = await createZoneRule(db, admin, rule({ name: "B" }));

    const reordered = await reorderZoneRules(db, admin, { ids: [b.id, a.id] });

    expect(reordered.map((r) => [r.name, r.position])).toEqual([
      ["B", 0],
      ["A", 1],
    ]);
    expect(await auditActions(a.id)).toEqual(["create", "reorder"]);
    await expect(reorderZoneRules(db, admin, { ids: [a.id] })).rejects.toMatchObject({
      kind: "CONFLICT",
    });
  });

  it("never moves an existing order when rules change", async () => {
    const { order } = await createOrder(db, { shippingMethod: "LTL Freight" });
    const created = await createZoneRule(db, admin, rule());
    await updateZoneRule(db, admin, { id: created.id, name: "Renamed" });
    await deleteZoneRule(db, admin, { id: created.id });

    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
      zoneId: order.zoneId,
      zoneSource: "DEFAULT",
    });
  });
});

describe("testZoneRules", () => {
  it("shows where each of the 20 latest orders would land, without moving any", async () => {
    const standard = await defaultZone(db);
    const freightRule = await createZoneRule(db, admin, rule());
    await createZoneRule(db, admin, rule({ name: "Off", enabled: false, zoneId: standard.id }));
    const day = (n: number) => new Date(Date.UTC(2026, 10, n));
    for (let n = 1; n <= 21; n++) {
      await createOrder(db, { number: `#${n}`, orderedAt: day(n), shippingMethod: "UPS Ground" });
    }
    const freightOrder = await createOrder(db, {
      number: "#F",
      orderedAt: day(25),
      shippingMethod: "LTL Freight",
    });

    const rows = await testZoneRules(db, admin);

    expect(rows).toHaveLength(20);
    expect(rows[0]).toEqual({
      orderId: freightOrder.order.id,
      number: "#F",
      orderedAt: day(25),
      currentZoneName: "Standard",
      zoneId: freightId,
      zoneName: "Freight",
      ruleId: freightRule.id,
      ruleName: "Freight method",
    });
    expect(rows[1]).toMatchObject({
      number: "#21",
      zoneId: standard.id,
      zoneName: "Standard",
      ruleId: null,
      ruleName: null,
    });
    expect(rows.map((r) => r.number)).not.toContain("#2");
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: freightOrder.order.id } })).zoneId,
    ).toBe(standard.id);
  });
});

describe("zone rule permissions", () => {
  it("lets only zone.manage list, create, update, delete, reorder and test rules", async () => {
    const existing = await createZoneRule(db, admin, rule());
    for (const roles of [["PICKER"], ["PACKER"], ["QA"], ["SHIPPER"], ["REPORTS"]] as const) {
      const actor = await createActor(db, roles);
      const forbidden = { kind: "FORBIDDEN", messageKey: "errors.forbidden" };
      await expect(listZoneRules(db, actor)).rejects.toMatchObject(forbidden);
      await expect(createZoneRule(db, actor, rule())).rejects.toMatchObject(forbidden);
      await expect(
        updateZoneRule(db, actor, { id: existing.id, enabled: false }),
      ).rejects.toMatchObject(forbidden);
      await expect(deleteZoneRule(db, actor, { id: existing.id })).rejects.toMatchObject(forbidden);
      await expect(reorderZoneRules(db, actor, { ids: [existing.id] })).rejects.toMatchObject(
        forbidden,
      );
      await expect(testZoneRules(db, actor)).rejects.toMatchObject(forbidden);
    }
    expect(await db.zoneRule.count()).toBe(1);
  });
});
