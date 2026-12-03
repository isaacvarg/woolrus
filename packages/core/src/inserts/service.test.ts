import type { CreateInsertRuleInput } from "@woolrus/contracts";
import { type Db, Prisma } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { Actor } from "../permissions";
import {
  archiveInsertRule,
  createInsertRule,
  getInsertRule,
  listInsertRules,
  reorderInsertRules,
  restoreInsertRule,
  updateInsertRule,
} from "./service";

// SPEC-inserts "Model", "API", "Permissions", "Schema additions" (ticket #324).

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let wooId = 5000;
async function product(name: string, sku: string) {
  return db.product.create({
    data: {
      wooProductId: wooId++,
      type: "simple",
      name,
      sku,
      rawPayload: {},
      syncedAt: new Date(),
    },
  });
}

let key = 0;
const nextKey = () => `insert-key-${String(++key).padStart(8, "0")}`;

/** The Woolrus-only Autumn sample pack: five 4 oz samples (SPEC-inserts user story 1). */
async function autumnPack() {
  const samples = await Promise.all(
    ["Cinnamon", "Pumpkin", "Apple", "Maple", "Clove"].map((scent, i) =>
      product(`${scent} 4 oz sample`, `SAMPLE${i}`),
    ),
  );
  return db.kit.create({
    data: {
      name: "Autumn sample pack",
      components: {
        create: samples.map((s, position) => ({ productId: s.id, quantity: 1, position })),
      },
    },
  });
}

let admin: Actor;
let kitId: string;

function autumnRule(overrides: Partial<CreateInsertRuleInput> = {}): CreateInsertRuleInput {
  return {
    idempotencyKey: nextKey(),
    name: "Autumn samples",
    what: { kind: "kit", kitId },
    startsAt: new Date("2026-09-22T04:00:00Z"),
    endsAt: new Date("2026-12-01T04:59:59.999Z"),
    ...overrides,
  };
}

const fieldsOf = ({ idempotencyKey: _, ...fields }: CreateInsertRuleInput) => fields;

beforeEach(async () => {
  admin = await createActor(db, ["ADMIN"]);
  kitId = (await autumnPack()).id;
});

describe("inserts.create", () => {
  it("creates the Autumn samples rule for a Woolrus-only kit, audited", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    expect(rule).toMatchObject({
      name: "Autumn samples",
      enabled: true,
      archived: false,
      revision: 1,
      position: 0,
      what: { kind: "kit", kitId, name: "Autumn sample pack", archived: false },
      quantity: 1,
      conditions: [],
      chancePercent: 100,
      customsValueCents: 100,
      added7d: 0,
      addedTotal: 0,
    });
    expect(rule.startsAt).toEqual(new Date("2026-09-22T04:00:00Z"));
    const audit = await db.auditEvent.findMany({ where: { entityId: rule.id } });
    expect(audit).toMatchObject([{ entityType: "InsertRule", action: "create" }]);
    const { impact, ...saved } = rule;
    expect(impact).toEqual({ willEvaluate: 0 });
    expect(await getInsertRule(db, admin, { id: rule.id })).toEqual(saved);
  });

  it("creates a product rule with conditions, chance, caps and stock", async () => {
    const shea = await product("Shea Butter Base sample", "BASE1700S");
    const rule = await createInsertRule(db, admin, {
      idempotencyKey: nextKey(),
      name: "New Shea Butter Base sample",
      what: { kind: "product", productId: shea.id },
      conditions: [{ type: "orderTotal", minCents: 7500 }],
      chancePercent: 10,
      maxPer7d: 20,
      onlyInStock: true,
    });
    expect(rule).toMatchObject({
      what: { kind: "product", productId: shea.id, variationId: null, sku: "BASE1700S" },
      conditions: [{ type: "orderTotal", minCents: 7500 }],
      chancePercent: 10,
      maxPer7d: 20,
      maxPer24h: null,
      onlyInStock: true,
    });
  });

  it("puts each new rule at the end of the evaluation order", async () => {
    const a = await createInsertRule(db, admin, autumnRule({ name: "A" }));
    const b = await createInsertRule(db, admin, autumnRule({ name: "B" }));
    expect([a.position, b.position]).toEqual([0, 1]);
  });

  it("returns the first result when a create is replayed", async () => {
    const input = autumnRule();
    const first = await createInsertRule(db, admin, input);
    expect(await createInsertRule(db, admin, input)).toEqual(first);
    expect(await db.insertRule.count()).toBe(1);
  });

  it("keeps active names unique ignoring case, and frees an archived rule's", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    await expect(
      createInsertRule(db, admin, autumnRule({ name: "AUTUMN SAMPLES" })),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.nameTaken" });
    await archiveInsertRule(db, admin, { id: rule.id });
    await createInsertRule(db, admin, autumnRule({ name: "autumn samples" }));
    await expect(restoreInsertRule(db, admin, { id: rule.id })).rejects.toMatchObject({
      messageKey: "errors.inserts.nameTaken",
    });
  });

  it("refuses an archived kit, a missing product and a variation of another product", async () => {
    const archivedKit = await db.kit.create({ data: { name: "Old", archivedAt: new Date() } });
    await expect(
      createInsertRule(db, admin, autumnRule({ what: { kind: "kit", kitId: archivedKit.id } })),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.kitArchived" });
    const missing = "0190a000-0000-7000-8000-0000000000ff";
    await expect(
      createInsertRule(db, admin, autumnRule({ what: { kind: "product", productId: missing } })),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.itemNotFound" });
    const a = await product("A", "A1");
    const b = await product("B", "B1");
    const variation = await db.productVariation.create({
      data: {
        productId: b.id,
        wooVariationId: wooId++,
        name: "B small",
        attributes: [],
        rawPayload: {},
        syncedAt: new Date(),
      },
    });
    await expect(
      createInsertRule(
        db,
        admin,
        autumnRule({ what: { kind: "product", productId: a.id, variationId: variation.id } }),
      ),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.itemNotFound" });
  });

  it("refuses a condition naming a pick group or zone that doesn't exist", async () => {
    const missing = "0190a000-0000-7000-8000-0000000000fe";
    await expect(
      createInsertRule(
        db,
        admin,
        autumnRule({ conditions: [{ type: "pickGroup", pickGroupId: missing }] }),
      ),
    ).rejects.toMatchObject({
      messageKey: "errors.inserts.conditionNotFound",
      fields: { "conditions.0": "errors.inserts.conditionNotFound" },
    });
    await expect(
      createInsertRule(
        db,
        admin,
        autumnRule({ conditions: [{ type: "zone", zoneIds: [missing] }] }),
      ),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.conditionNotFound" });
  });

  it("refuses a window that ends before it starts", async () => {
    await expect(
      createInsertRule(
        db,
        admin,
        autumnRule({ startsAt: new Date("2026-12-01"), endsAt: new Date("2026-11-01") }),
      ),
    ).rejects.toThrow();
  });
});

describe("inserts.update", () => {
  it("saves every field, bumps the revision and audits before and after", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    const saved = await updateInsertRule(db, admin, {
      ...fieldsOf(autumnRule()),
      id: rule.id,
      expectedRevision: 1,
      name: "Autumn samples 2026",
      quantity: 2,
      exclusive: true,
      firstOrderOnly: true,
      conditions: [{ type: "zone", freightMode: false }],
      customsValueCents: 0,
    });
    expect(saved).toMatchObject({
      name: "Autumn samples 2026",
      revision: 2,
      quantity: 2,
      exclusive: true,
      firstOrderOnly: true,
      conditions: [{ type: "zone", freightMode: false, not: false }],
      customsValueCents: 0,
    });
    const audit = await db.auditEvent.findFirstOrThrow({
      where: { entityId: rule.id, action: "update" },
    });
    expect(audit.before).toMatchObject({ name: "Autumn samples", revision: 1 });
    expect(audit.after).toMatchObject({ name: "Autumn samples 2026", revision: 2 });
  });

  it("refuses a save from an editor loaded before another save", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    const update = { ...fieldsOf(autumnRule()), id: rule.id, expectedRevision: 1 };
    await updateInsertRule(db, admin, { ...update, enabled: false });
    await expect(updateInsertRule(db, admin, update)).rejects.toMatchObject({
      messageKey: "errors.inserts.stale",
    });
  });

  it("refuses an archived rule", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    await archiveInsertRule(db, admin, { id: rule.id });
    await expect(
      updateInsertRule(db, admin, { ...fieldsOf(autumnRule()), id: rule.id, expectedRevision: 2 }),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.archived" });
  });

  it("keeps a kit archived since, but won't switch to another archived kit", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    await db.kit.update({ where: { id: kitId }, data: { archivedAt: new Date() } });
    const update = { ...fieldsOf(autumnRule()), id: rule.id, expectedRevision: 1 };
    const saved = await updateInsertRule(db, admin, { ...update, enabled: false });
    expect(saved.what).toMatchObject({ kind: "kit", archived: true });
    const other = await db.kit.create({ data: { name: "Other", archivedAt: new Date() } });
    await expect(
      updateInsertRule(db, admin, {
        ...update,
        expectedRevision: 2,
        what: { kind: "kit", kitId: other.id },
      }),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.kitArchived" });
  });

  it("refuses another active rule's name", async () => {
    await createInsertRule(db, admin, autumnRule({ name: "Welcome flyer" }));
    const rule = await createInsertRule(db, admin, autumnRule());
    await expect(
      updateInsertRule(db, admin, {
        ...fieldsOf(autumnRule()),
        id: rule.id,
        expectedRevision: 1,
        name: "welcome FLYER",
      }),
    ).rejects.toMatchObject({ messageKey: "errors.inserts.nameTaken" });
  });
});

describe("inserts.list, reorder, archive and restore", () => {
  it("lists active rules in evaluation order, archived ones only when asked, after them", async () => {
    const a = await createInsertRule(db, admin, autumnRule({ name: "A" }));
    const b = await createInsertRule(db, admin, autumnRule({ name: "B" }));
    const c = await createInsertRule(db, admin, autumnRule({ name: "C" }));
    await archiveInsertRule(db, admin, { id: a.id });
    const active = await listInsertRules(db, admin, {});
    expect(active.map((r) => r.id)).toEqual([b.id, c.id]);
    const all = await listInsertRules(db, admin, { includeArchived: true });
    expect(all.map((r) => [r.id, r.archived])).toEqual([
      [b.id, false],
      [c.id, false],
      [a.id, true],
    ]);
  });

  it("reorders the active rules, auditing each move, and leaves revisions alone", async () => {
    const a = await createInsertRule(db, admin, autumnRule({ name: "A" }));
    const b = await createInsertRule(db, admin, autumnRule({ name: "B" }));
    const c = await createInsertRule(db, admin, autumnRule({ name: "C" }));
    const listed = await reorderInsertRules(db, admin, { ids: [c.id, a.id, b.id] });
    expect(listed.map((r) => r.name)).toEqual(["C", "A", "B"]);
    expect(listed.every((r) => r.revision === 1)).toBe(true);
    const moves = await db.auditEvent.count({
      where: { entityType: "InsertRule", action: "reorder" },
    });
    expect(moves).toBe(3);
  });

  it("refuses a reorder that doesn't list exactly the active rules", async () => {
    const a = await createInsertRule(db, admin, autumnRule({ name: "A" }));
    const b = await createInsertRule(db, admin, autumnRule({ name: "B" }));
    await expect(reorderInsertRules(db, admin, { ids: [a.id] })).rejects.toMatchObject({
      messageKey: "errors.conflict",
    });
    await archiveInsertRule(db, admin, { id: b.id });
    await expect(reorderInsertRules(db, admin, { ids: [b.id, a.id] })).rejects.toMatchObject({
      messageKey: "errors.conflict",
    });
  });

  it("archives and restores (to the end), each once, audited and bumping the revision", async () => {
    const a = await createInsertRule(db, admin, autumnRule({ name: "A" }));
    await createInsertRule(db, admin, autumnRule({ name: "B" }));
    const archived = await archiveInsertRule(db, admin, { id: a.id });
    expect(archived).toMatchObject({ archived: true, revision: 2 });
    expect(await archiveInsertRule(db, admin, { id: a.id })).toMatchObject({ revision: 2 });
    const restored = await restoreInsertRule(db, admin, { id: a.id });
    expect(restored).toMatchObject({ archived: false, revision: 3, position: 2 });
    expect((await listInsertRules(db, admin, {})).map((r) => r.name)).toEqual(["B", "A"]);
    const actions = await db.auditEvent.findMany({
      where: { entityId: a.id },
      orderBy: [{ at: "asc" }, { id: "asc" }],
      select: { action: true },
    });
    expect(actions.map((x) => x.action)).toEqual(["create", "archive", "restore"]);
  });

  it("counts the orders a rule added its insert to, in the last 7 days and in all", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    const [o1, o2, o3] = await Promise.all([createOrder(db), createOrder(db), createOrder(db)]);
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await db.insertDecision.createMany({
      data: [
        { orderId: o1.order.id, ruleId: rule.id, outcome: "ADDED" },
        { orderId: o2.order.id, ruleId: rule.id, outcome: "ADDED", decidedAt: old },
        { orderId: o3.order.id, ruleId: rule.id, outcome: "CHANCE" },
      ],
    });
    expect(await getInsertRule(db, admin, { id: rule.id })).toMatchObject({
      added7d: 1,
      addedTotal: 2,
    });
  });
});

describe("insert.manage", () => {
  it("allows an Admin every procedure", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    await expect(listInsertRules(db, admin, {})).resolves.toHaveLength(1);
    await expect(getInsertRule(db, admin, { id: rule.id })).resolves.toMatchObject({});
    await expect(reorderInsertRules(db, admin, { ids: [rule.id] })).resolves.toHaveLength(1);
    await expect(
      updateInsertRule(db, admin, { ...fieldsOf(autumnRule()), id: rule.id, expectedRevision: 1 }),
    ).resolves.toMatchObject({ revision: 2 });
    await expect(archiveInsertRule(db, admin, { id: rule.id })).resolves.toMatchObject({});
    await expect(restoreInsertRule(db, admin, { id: rule.id })).resolves.toMatchObject({});
  });

  it("refuses every inserts procedure to non-Admins", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    for (const roles of [
      ["PICKER"],
      ["PACKER"],
      ["QA"],
      ["SHIPPER"],
      ["REPORTS"],
      ["SCHEDULER"],
    ] as const) {
      const actor = await createActor(db, [...roles]);
      const calls = [
        () => listInsertRules(db, actor, {}),
        () => getInsertRule(db, actor, { id: rule.id }),
        () => createInsertRule(db, actor, autumnRule({ name: "Other" })),
        () =>
          updateInsertRule(db, actor, {
            ...fieldsOf(autumnRule()),
            id: rule.id,
            expectedRevision: 1,
          }),
        () => reorderInsertRules(db, actor, { ids: [rule.id] }),
        () => archiveInsertRule(db, actor, { id: rule.id }),
        () => restoreInsertRule(db, actor, { id: rule.id }),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toMatchObject({ messageKey: "errors.forbidden" });
      }
    }
  });
});

// The hand-written CHECKs (SPEC-inserts "Schema additions").
describe("schema", () => {
  const violates = (name: string) => ({
    message: expect.stringContaining(name),
  });
  const base = () => ({ name: `Rule ${key++}`, position: 0, kitId });

  it("holds a rule to one of kit or product and its bounds", async () => {
    const shea = await product("Shea", "S1");
    const bad: [Prisma.InsertRuleUncheckedCreateInput, string][] = [
      [{ ...base(), productId: shea.id }, "insert_rules_kit_or_product"],
      [{ ...base(), kitId: null }, "insert_rules_kit_or_product"],
      [{ ...base(), quantity: 21 }, "insert_rules_quantity_range"],
      [{ ...base(), chancePercent: 0 }, "insert_rules_chance_range"],
      [{ ...base(), maxTotal: 0 }, "insert_rules_caps_positive"],
      [{ ...base(), customsValueCents: 10_001 }, "insert_rules_customs_value_range"],
      [
        { ...base(), startsAt: new Date("2026-12-02"), endsAt: new Date("2026-12-01") },
        "insert_rules_window_order",
      ],
    ];
    for (const [data, constraint] of bad) {
      await expect(db.insertRule.create({ data })).rejects.toMatchObject(violates(constraint));
    }
    await db.insertRule.create({ data: { ...base(), name: "Same" } });
    await expect(
      db.insertRule.create({ data: { ...base(), name: "SAME" } }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  });

  it("lets an inserted line skip the store, and keeps it off the store", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    const { order, items } = await createOrder(db);
    const line = { orderId: order.id, name: "Autumn sample pack", quantity: 1, unitPriceCents: 0 };
    // Neither a store line, a component nor an inserted line: still refused (the kits CHECK).
    await expect(db.orderItem.create({ data: line })).rejects.toMatchObject(
      violates("order_items_store_line_or_component"),
    );
    const inserted = await db.orderItem.create({
      data: { ...line, insertRuleId: rule.id, kitId, kitVersion: 1 },
    });
    // A kit insert's components point at it, as for a store pack.
    await db.orderItem.create({
      data: { ...line, name: "Cinnamon 4 oz sample", soldAsId: inserted.id },
    });
    const manual = await db.orderItem.create({ data: { ...line, insertedById: admin.userId } });
    expect(manual.insertedById).toBe(admin.userId);
    await expect(
      db.orderItem.create({ data: { ...line, insertRuleId: rule.id, wooLineItemId: 987_654 } }),
    ).rejects.toMatchObject(violates("order_items_inserted_off_store"));
    await expect(
      db.orderItem.create({
        data: { ...line, insertRuleId: rule.id, soldAsId: items[0]?.id as string },
      }),
    ).rejects.toMatchObject(violates("order_items_inserted_off_store"));
    // The other kits CHECKs survive.
    await expect(
      db.orderItem.create({ data: { ...line, insertRuleId: rule.id, kitId } }),
    ).rejects.toMatchObject(violates("order_items_kit_version"));
  });

  it("holds decisions to one per order and rule, with their cap, line and reason", async () => {
    const rule = await createInsertRule(db, admin, autumnRule());
    const { order, items } = await createOrder(db);
    const decision = { orderId: order.id, ruleId: rule.id };
    await expect(
      db.insertDecision.create({ data: { ...decision, outcome: "CAP" } }),
    ).rejects.toMatchObject(violates("insert_decisions_cap"));
    await expect(
      db.insertDecision.create({ data: { ...decision, outcome: "CAP", cap: "week" } }),
    ).rejects.toMatchObject(violates("insert_decisions_cap"));
    await expect(
      db.insertDecision.create({
        data: { ...decision, outcome: "CHANCE", orderItemId: items[0]?.id },
      }),
    ).rejects.toMatchObject(violates("insert_decisions_line_when_added"));
    await expect(
      db.insertDecision.create({ data: { ...decision, outcome: "REMOVED" } }),
    ).rejects.toMatchObject(violates("insert_decisions_removed_reason"));
    await db.insertDecision.create({ data: { ...decision, outcome: "CAP", cap: "per7d" } });
    await expect(
      db.insertDecision.create({ data: { ...decision, outcome: "NOT_MATCHED" } }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  });
});
