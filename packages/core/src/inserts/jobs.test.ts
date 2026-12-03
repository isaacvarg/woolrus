import type { CreateInsertRuleInput, InsertRule } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { queues } from "../jobs";
import type { Actor } from "../permissions";
import { runEvaluateJob } from "./jobs";
import {
  archiveInsertRule,
  createInsertRule,
  restoreInsertRule,
  updateInsertRule,
} from "./service";

// SPEC-inserts "Evaluation" (the `inserts.evaluate` job) and "UI" (save impact), ticket #327.

const db: Db = testDb();
afterAll(() => db.$disconnect());

let admin: Actor;
let picker: Actor;
let flyerId: string;
beforeEach(async () => {
  await resetDb(db);
  await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.insertsEvaluate}`;
  admin = await createActor(db, ["ADMIN"]);
  picker = await createActor(db, ["PICKER"]);
  flyerId = (
    await db.product.create({
      data: {
        wooProductId: 880_001,
        type: "simple",
        name: "Welcome flyer",
        sku: "FLYER",
        rawPayload: {},
        syncedAt: new Date(),
      },
    })
  ).id;
});

let n = 0;
const nextKey = () => `evaluate-key-${String(++n).padStart(8, "0")}`;

const flyerRule = (overrides: Partial<CreateInsertRuleInput> = {}) =>
  createInsertRule(db, admin, {
    idempotencyKey: nextKey(),
    name: "Welcome flyer",
    what: { kind: "product", productId: flyerId, variationId: null },
    ...overrides,
  });

const edit = (rule: InsertRule, changes: Partial<CreateInsertRuleInput>) => {
  const { id, revision, name, enabled, what, quantity, startsAt, endsAt, conditions } = rule;
  return updateInsertRule(db, admin, {
    id,
    expectedRevision: revision,
    name,
    enabled,
    what:
      what.kind === "kit"
        ? { kind: "kit", kitId: what.kitId }
        : { kind: "product", productId: what.productId, variationId: what.variationId },
    quantity,
    startsAt,
    endsAt,
    conditions,
    chancePercent: rule.chancePercent,
    firstOrderOnly: rule.firstOrderOnly,
    maxPer24h: rule.maxPer24h,
    maxPer7d: rule.maxPer7d,
    maxTotal: rule.maxTotal,
    onlyInStock: rule.onlyInStock,
    exclusive: rule.exclusive,
    customsValueCents: rule.customsValueCents,
    ...changes,
  });
};

const jobs = () =>
  db.$queryRaw<{ ruleId: string }[]>`
    SELECT data->>'ruleId' AS "ruleId" FROM pgboss.job WHERE name = ${queues.insertsEvaluate}`;

const flyersOn = (orderId: string) =>
  db.orderItem.findMany({ where: { orderId, insertRuleId: { not: null } } });

/** Two untouched orders, one with a picked line, one claimed just now, and one already packing. */
async function openOrders() {
  const untouched = (await createOrder(db)).order;
  const alsoUntouched = (await createOrder(db)).order;
  const picked = await createOrder(db);
  await db.orderItem.update({
    where: { id: picked.items[0]?.id },
    data: { pickStatus: "PICKED", pickedQuantity: 1, pickedAt: new Date() },
  });
  const claimed = (await createOrder(db)).order;
  await db.order.update({
    where: { id: claimed.id },
    data: { claimedById: picker.userId, claimedAt: new Date() },
  });
  const packing = (await createOrder(db, { status: "PACKING" })).order;
  return { untouched, alsoUntouched, picked: picked.order, claimed, packing };
}

describe("inserts.evaluate after creating a rule", () => {
  it("adds it to the untouched open orders, skips worked ones, and counts them on save", async () => {
    const orders = await openOrders();

    const rule = await flyerRule();
    expect(rule.impact).toEqual({ willEvaluate: 2 });
    expect(await jobs()).toEqual([{ ruleId: rule.id }]);

    expect(await runEvaluateJob(db, { ruleId: rule.id })).toEqual({
      orders: 2,
      added: 2,
      failed: 0,
    });
    for (const order of [orders.untouched, orders.alsoUntouched]) {
      expect(await flyersOn(order.id)).toMatchObject([
        { name: "Welcome flyer", unitPriceCents: 0, insertRuleId: rule.id },
      ]);
      const after = await db.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(after.version).toBe(order.version + 1);
      expect(
        await db.insertDecision.findMany({
          where: { orderId: order.id },
          select: { outcome: true },
        }),
      ).toEqual([{ outcome: "ADDED" }]);
    }
    for (const order of [orders.picked, orders.claimed, orders.packing]) {
      expect(await flyersOn(order.id)).toEqual([]);
      expect(await db.insertDecision.count({ where: { orderId: order.id } })).toBe(0);
    }
  });

  it("leaves an order already decided for the rule with its outcome", async () => {
    const decided = (await createOrder(db)).order;
    const rule = await flyerRule({ enabled: false });
    await db.insertDecision.create({
      data: { orderId: decided.id, ruleId: rule.id, outcome: "CHANCE", decidedAt: new Date() },
    });
    const fresh = (await createOrder(db)).order;

    const enabled = await edit(rule, { enabled: true });
    expect(enabled.impact).toEqual({ willEvaluate: 1 });
    await runEvaluateJob(db, { ruleId: rule.id });

    expect(await flyersOn(decided.id)).toEqual([]);
    expect(await db.insertDecision.findMany({ where: { orderId: decided.id } })).toMatchObject([
      { outcome: "CHANCE" },
    ]);
    expect(await flyersOn(fresh.id)).toHaveLength(1);
  });

  it("records a rule that doesn't match as NOT_MATCHED, without touching the order", async () => {
    const order = (await createOrder(db)).order;
    const rule = await flyerRule({
      conditions: [{ type: "orderTotal", minCents: 7500 }],
    });
    expect(await runEvaluateJob(db, { ruleId: rule.id })).toMatchObject({ orders: 1, added: 0 });
    expect(await db.insertDecision.findMany({ where: { orderId: order.id } })).toMatchObject([
      { outcome: "NOT_MATCHED" },
    ]);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).version).toBe(
      order.version,
    );
  });

  it("writes nothing the second time", async () => {
    const order = (await createOrder(db)).order;
    const rule = await flyerRule();
    await runEvaluateJob(db, { ruleId: rule.id });
    const lines = await db.orderItem.count({ where: { orderId: order.id } });
    const version = (await db.order.findUniqueOrThrow({ where: { id: order.id } })).version;
    const audits = await db.auditEvent.count({ where: { orderId: order.id } });

    expect(await runEvaluateJob(db, { ruleId: rule.id })).toEqual({
      orders: 0,
      added: 0,
      failed: 0,
    });
    expect(await db.orderItem.count({ where: { orderId: order.id } })).toBe(lines);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).version).toBe(version);
    expect(await db.auditEvent.count({ where: { orderId: order.id } })).toBe(audits);
    expect(await db.insertDecision.count({ where: { orderId: order.id } })).toBe(1);
  });

  it("walks more than one page", async () => {
    for (let i = 0; i < 101; i++) await createOrder(db);
    const rule = await flyerRule();
    expect(rule.impact).toEqual({ willEvaluate: 101 });
    expect(await runEvaluateJob(db, { ruleId: rule.id })).toEqual({
      orders: 101,
      added: 101,
      failed: 0,
    });
  });
});

describe("what a save queues", () => {
  it("renaming a rule queues nothing", async () => {
    await createOrder(db);
    const rule = await flyerRule();
    await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.insertsEvaluate}`;

    const renamed = await edit(rule, { name: "Welcome card" });
    expect(renamed.impact).toEqual({ willEvaluate: 0 });
    expect(await jobs()).toEqual([]);
  });

  it("changing the chance, window or caps queues the job", async () => {
    await createOrder(db);
    let rule = await flyerRule();
    for (const changes of [
      { chancePercent: 50 },
      { startsAt: new Date(Date.now() - 60_000) },
      { maxPer7d: 20 },
      { firstOrderOnly: true },
      { conditions: [{ type: "orderTotal" as const, minCents: 100 }] },
    ]) {
      await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.insertsEvaluate}`;
      rule = await edit(rule, changes);
      expect(rule.impact).toEqual({ willEvaluate: 1 });
      expect(await jobs()).toEqual([{ ruleId: rule.id }]);
    }
  });

  it("a disabled rule, or one whose window hasn't started, queues nothing", async () => {
    await createOrder(db);
    const disabled = await flyerRule({ enabled: false });
    expect(disabled.impact).toEqual({ willEvaluate: 0 });
    const later = await flyerRule({
      name: "Later",
      startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    expect(later.impact).toEqual({ willEvaluate: 0 });
    expect(await jobs()).toEqual([]);
  });

  it("disabling or archiving adds nothing more and leaves inserted lines alone", async () => {
    const first = (await createOrder(db)).order;
    const rule = await flyerRule();
    await runEvaluateJob(db, { ruleId: rule.id });
    const second = (await createOrder(db)).order;

    const disabled = await edit(rule, { enabled: false });
    expect(disabled.impact).toEqual({ willEvaluate: 0 });
    expect(await runEvaluateJob(db, { ruleId: rule.id })).toMatchObject({ orders: 0 });
    await archiveInsertRule(db, admin, { id: rule.id });
    expect(await runEvaluateJob(db, { ruleId: rule.id })).toMatchObject({ orders: 0 });

    expect(await flyersOn(first.id)).toHaveLength(1);
    expect(await flyersOn(second.id)).toEqual([]);
  });

  it("restoring a rule queues it again", async () => {
    await createOrder(db);
    const rule = await flyerRule();
    await archiveInsertRule(db, admin, { id: rule.id });
    await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.insertsEvaluate}`;

    const restored = await restoreInsertRule(db, admin, { id: rule.id });
    expect(restored.impact).toEqual({ willEvaluate: 1 });
    expect(await jobs()).toEqual([{ ruleId: rule.id }]);
  });
});
