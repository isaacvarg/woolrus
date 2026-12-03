import { createHash } from "node:crypto";
import { type InsertRuleCondition, InsertRuleConditions } from "@woolrus/contracts";
import type { DbTx, InsertOutcome, Prisma } from "@woolrus/db";
import { recordAudit } from "../audit";
import { buildComponents, componentsFor, kitSelect } from "../kits/resolve";
import { systemActor } from "../permissions";
import { type GroupOrder, pickGroupsOf } from "../picking/group-assign";
import { readPickGroups } from "../picking/groups";
import { loadSettings } from "../settings/service";
import { countryOf } from "../shipping/customs";
import {
  type ConditionZone,
  matchesOrderTotal,
  matchesPickGroup,
  matchesShipToCountry,
  matchesZone,
} from "../workflow/conditions";
import { isFloorLine } from "../workflow/floor-lines";
import { ruleLineSelect, toRuleLine } from "../zones/assign";
import { matchesZoneRule, type RuleOrder } from "../zones/rules";
import { notInsertedWhere } from "./lines";

// Insert evaluation (SPEC-inserts "Evaluation"): the only writer of rule-added inserted lines. Each
// enabled, active rule in its window is decided once per order and the decision recorded; decided
// rules are skipped, so a re-run writes nothing.

/** What the rules read of the order, loaded once before any insert is added. */
export type InsertOrderFacts = RuleOrder & {
  totalCents: number;
  /** The ship-to country, else the store's shipping address's; null when neither has one. */
  country: string | null;
  zone: ConditionZone;
  /** `pickGroupsOf` for the order: loaded only when a rule has a pick group condition. */
  pickGroupIds: readonly string[];
};

/** Every condition holds (none means every order). Pure. */
export function matchesInsertConditions(
  conditions: readonly InsertRuleCondition[],
  facts: InsertOrderFacts,
): boolean {
  return conditions.every((condition) => {
    switch (condition.type) {
      case "orderTotal":
        return matchesOrderTotal(condition, facts.totalCents);
      case "shipToCountry":
        return matchesShipToCountry(condition, facts.country);
      case "zone":
        return matchesZone(condition, facts.zone);
      case "pickGroup":
        return matchesPickGroup(condition, facts.pickGroupIds);
      default:
        // Line item, shipping method, item quantity and order weight read as zone rules read them.
        return matchesZoneRule([condition], facts);
    }
  });
}

const ruleSelect = {
  id: true,
  name: true,
  position: true,
  kitId: true,
  productId: true,
  variationId: true,
  quantity: true,
  conditions: true,
  chancePercent: true,
  firstOrderOnly: true,
  exclusive: true,
  onlyInStock: true,
  maxPer24h: true,
  maxPer7d: true,
  maxTotal: true,
} satisfies Prisma.InsertRuleSelect;

type RuleRow = Prisma.InsertRuleGetPayload<{ select: typeof ruleSelect }>;
type EvaluatedRule = RuleRow & { parsed: InsertRuleCondition[] };

/** Which cap a `CAP` decision reached (`InsertDecision.cap`). */
export type InsertCap = "per24h" | "per7d" | "total";

/** One rule's decision for an order; `cap` only on `CAP`. */
type RuleDecision = { outcome: InsertOutcome; cap?: InsertCap };

/** One rule's decision for the order, as `evaluateInserts` recorded it. */
export type InsertDecided = {
  ruleId: string;
  outcome: InsertOutcome;
  cap: InsertCap | null;
  /** The inserted line, on `ADDED`. */
  orderItemId: string | null;
};

/**
 * Decides every enabled, active rule in its window (or only `ruleIds`) that the order has no
 * decision for, in `position` order, and adds the inserts that pass. Runs in the caller's
 * transaction; the caller holds the order (at import, it's the transaction that creates it).
 * Returns the decisions it wrote.
 */
export async function evaluateInserts(
  tx: DbTx,
  orderId: string,
  { ruleIds, now }: { ruleIds?: readonly string[]; now: Date },
): Promise<InsertDecided[]> {
  const rules = await rulesToDecide(tx, orderId, ruleIds, now);
  if (rules.length === 0) return [];

  const facts = await loadFacts(tx, orderId, {
    pickGroups: rules.some((r) => r.parsed.some((c) => c.type === "pickGroup")),
  });
  const context = await decisionContext(tx, orderId);
  const decided: InsertDecided[] = [];
  for (const rule of rules) {
    const { outcome, cap = null } = await decide(tx, rule, facts, context, now);
    const orderItemId = outcome === "ADDED" ? await addInsert(tx, orderId, rule, now) : null;
    await tx.insertDecision.create({
      data: { orderId, ruleId: rule.id, outcome, cap, decidedAt: now, orderItemId },
    });
    if (outcome === "ADDED") {
      context.added = true;
      context.exclusiveAdded ||= rule.exclusive;
    } else {
      await recordAudit(tx, systemActor, {
        entityType: "Order",
        entityId: orderId,
        orderId,
        action: "order.insertDecision",
        after: { ruleId: rule.id, ruleName: rule.name, outcome, ...(cap ? { cap } : {}) },
        at: now,
      });
    }
    decided.push({ ruleId: rule.id, outcome, cap, orderItemId });
  }
  return decided;
}

async function rulesToDecide(
  tx: DbTx,
  orderId: string,
  ruleIds: readonly string[] | undefined,
  now: Date,
): Promise<EvaluatedRule[]> {
  const rules = await tx.insertRule.findMany({
    where: {
      ...(ruleIds ? { id: { in: [...ruleIds] } } : {}),
      enabled: true,
      archivedAt: null,
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
      ],
      decisions: { none: { orderId } },
    },
    orderBy: [{ position: "asc" }, { id: "asc" }],
    select: ruleSelect,
  });
  return rules.map((rule) => ({ ...rule, parsed: InsertRuleConditions.parse(rule.conditions) }));
}

/** What the steps after matching read of the order, beyond its conditions' facts. */
type DecisionContext = {
  orderId: string;
  /** Some rule's insert is on the order (this run's, or an earlier run's still `ADDED`). */
  added: boolean;
  /** An exclusive rule's insert is on the order. */
  exclusiveAdded: boolean;
  /** First order only: memoized, and loaded only when a rule asks. */
  firstOrder: () => Promise<boolean>;
};

async function decisionContext(tx: DbTx, orderId: string): Promise<DecisionContext> {
  const earlier = await tx.insertDecision.findMany({
    where: { orderId, outcome: "ADDED" },
    select: { rule: { select: { exclusive: true } } },
  });
  let firstOrder: Promise<boolean> | undefined;
  return {
    orderId,
    added: earlier.length > 0,
    exclusiveAdded: earlier.some((d) => d.rule.exclusive),
    firstOrder: () => {
      firstOrder ??= isFirstOrder(tx, orderId);
      return firstOrder;
    },
  };
}

/**
 * The order's decision for `rule`, in the spec's step order; the first step that fails decides.
 * Caps come last, so the rule's lock is only taken for an order that would otherwise get the insert.
 */
async function decide(
  tx: DbTx,
  rule: EvaluatedRule,
  facts: InsertOrderFacts,
  context: DecisionContext,
  now: Date,
): Promise<RuleDecision> {
  // 1. Match: conditions, then first order only.
  if (!matchesInsertConditions(rule.parsed, facts)) return { outcome: "NOT_MATCHED" };
  if (rule.firstOrderOnly && !(await context.firstOrder())) return { outcome: "NOT_MATCHED" };
  // 2. Exclusive: an exclusive insert stands alone, whichever came first (by position).
  if (context.exclusiveAdded || (rule.exclusive && context.added)) return { outcome: "EXCLUSIVE" };
  // 3. Chance.
  if (!drawsChance(context.orderId, rule.id, rule.chancePercent)) return { outcome: "CHANCE" };
  // 4. Stock.
  if (rule.onlyInStock && !(await inStock(tx, rule))) return { outcome: "OUT_OF_STOCK" };
  // 5. Caps.
  const cap = await capReached(tx, rule, now);
  if (cap) return { outcome: "CAP", cap };
  // 6. Add.
  return { outcome: "ADDED" };
}

/**
 * The rule's draw for the order, in [0, 100): a hash of the two ids, so a retry or a re-run (or
 * another worker) draws the same number. Pure.
 */
export function chanceDraw(orderId: string, ruleId: string): number {
  const digest = createHash("sha256").update(`${orderId}:${ruleId}`).digest();
  return (digest.readUInt32BE(0) / 2 ** 32) * 100;
}

/** Whether the rule's chance picks the order: always at 100 %. Pure. */
export function drawsChance(orderId: string, ruleId: string, chancePercent: number): boolean {
  return chancePercent >= 100 || chanceDraw(orderId, ruleId) < chancePercent;
}

/**
 * No other order with the same email (any case) was created before this one; ties on `createdAt`
 * go by id (uuid v7, so creation order). An order with no email is never a first order.
 */
async function isFirstOrder(tx: DbTx, orderId: string): Promise<boolean> {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { customerEmail: true, createdAt: true },
  });
  const email = order.customerEmail?.trim();
  if (!email) return false;
  const earlier = await tx.order.findFirst({
    where: {
      id: { not: orderId },
      customerEmail: { equals: email, mode: "insensitive" },
      OR: [
        { createdAt: { lt: order.createdAt } },
        { createdAt: order.createdAt, id: { lt: orderId } },
      ],
    },
    select: { id: true },
  });
  return earlier === null;
}

/** Every product the insert would add has synced stock above 0; unknown stock counts as in stock. */
async function inStock(tx: DbTx, rule: RuleRow): Promise<boolean> {
  const stock = { select: { stockQuantity: true } } as const;
  const items = rule.kitId
    ? await tx.kitComponent.findMany({
        where: { kitId: rule.kitId },
        select: { product: stock, variation: stock },
      })
    : [
        {
          product: await tx.product.findUniqueOrThrow({
            where: { id: rule.productId ?? "" },
            ...stock,
          }),
          variation: rule.variationId
            ? await tx.productVariation.findUniqueOrThrow({
                where: { id: rule.variationId },
                ...stock,
              })
            : null,
        },
      ];
  return items.every((item) => {
    const quantity = (item.variation ?? item.product).stockQuantity;
    return quantity === null || quantity > 0;
  });
}

/** First argument of the two-key advisory lock taken per insert rule (see sync/lock.ts). */
const INSERT_CAP_LOCK_NAMESPACE = 4_201_005;

/**
 * The first cap the rule has reached, counting its `ADDED` decisions in the 24 hours and 7 days
 * before `now` and in total. Takes the rule's advisory lock for the rest of the transaction first,
 * so two imports can't both count the last slot as free.
 */
async function capReached(tx: DbTx, rule: RuleRow, now: Date): Promise<InsertCap | null> {
  const caps: [InsertCap, number | null, Date | null][] = [
    ["per24h", rule.maxPer24h, new Date(now.getTime() - DAY_MS)],
    ["per7d", rule.maxPer7d, new Date(now.getTime() - 7 * DAY_MS)],
    ["total", rule.maxTotal, null],
  ];
  if (caps.every(([, max]) => max === null)) return null;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INSERT_CAP_LOCK_NAMESPACE}::int, hashtext(${rule.id}))`;
  for (const [cap, max, since] of caps) {
    if (max === null) continue;
    const added = await tx.insertDecision.count({
      where: { ruleId: rule.id, outcome: "ADDED", ...(since ? { decidedAt: { gt: since } } : {}) },
    });
    if (added >= max) return cap;
  }
  return null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function loadFacts(
  tx: DbTx,
  orderId: string,
  load: { pickGroups: boolean },
): Promise<InsertOrderFacts> {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      id: true,
      number: true,
      version: true,
      orderedAt: true,
      shippingMethod: true,
      totalCents: true,
      shipTo: true,
      shippingAddress: true,
      zone: { select: { id: true, shippingMode: true } },
    },
  });
  const rows = await tx.orderItem.findMany({
    where: { orderId, ...notInsertedWhere },
    orderBy: { id: "asc" },
    select: {
      ...ruleLineSelect,
      id: true,
      product: { select: { physical: true, weightOz: true, sku: true, lumexiaItemTypeId: true } },
      variation: { select: { weightOz: true, sku: true } },
    },
  });
  const lines = rows.map(toRuleLine);
  return {
    shippingMethod: order.shippingMethod,
    lines,
    totalCents: order.totalCents,
    country: countryOf(order.shipTo) ?? countryOf(order.shippingAddress),
    zone: order.zone,
    pickGroupIds: load.pickGroups ? await pickGroupIdsOf(tx, order, rows) : [],
  };
}

/** The order as the Pending queue's pick groups read it: its floor lines with units left. */
async function pickGroupIdsOf(
  tx: DbTx,
  order: Pick<GroupOrder, "id" | "number" | "version" | "orderedAt">,
  rows: (Parameters<typeof toRuleLine>[0] & {
    id: string;
    product: { sku: string | null; lumexiaItemTypeId: string | null } | null;
    variation: { sku: string | null } | null;
  })[],
): Promise<string[]> {
  const lines = rows.flatMap((row) => {
    const line = toRuleLine(row);
    if (!isFloorLine(row) || line.activeQuantity === 0) return [];
    return {
      key: row.id,
      name: row.name,
      quantity: line.activeQuantity,
      variationWeightOz: row.variation?.weightOz?.toNumber() ?? null,
      productWeightOz: row.product?.weightOz?.toNumber() ?? null,
      sku: row.variation?.sku || row.product?.sku || row.sku || null,
      lumexiaItemTypeId: row.product?.lumexiaItemTypeId ?? null,
    };
  });
  const [groups, settings] = await Promise.all([readPickGroups(tx), loadSettings(tx)]);
  return pickGroupsOf({ ...order, lines }, groups, settings.pickGroupsAllowMultiple);
}

/** Creates the rule's inserted line (`createInsertedLine`), records history and returns its id. */
async function addInsert(tx: DbTx, orderId: string, rule: RuleRow, now: Date): Promise<string> {
  const line = await createInsertedLine(tx, orderId, rule, {
    insertRuleId: rule.id,
    quantity: rule.quantity,
  });
  await audit(tx, orderId, line.id, rule, line.name, line.components, now);
  return line.id;
}

/** What an inserted line adds: a kit, or a product (optionally one of its variations). */
export type InsertedItem = {
  kitId: string | null;
  productId: string | null;
  variationId: string | null;
};

/**
 * Creates an inserted line at $0: a kit's sold-as line with its components (through the kits
 * component builder), or one product line. `fields` says who added it: a rule (`insertRuleId`) or
 * a person (`insertedById`, with the line's customs value and reason). Returns the line, with a
 * kit's components for history.
 */
export async function createInsertedLine(
  tx: DbTx,
  orderId: string,
  item: InsertedItem,
  fields: { quantity: number } & Pick<
    Prisma.OrderItemUncheckedCreateInput,
    "insertRuleId" | "insertedById" | "insertCustomsValueCents" | "insertReason"
  >,
): Promise<{ id: string; name: string; components: { quantity: number; name?: string }[] }> {
  const inserted = { orderId, ...fields, unitPriceCents: 0 };
  if (item.kitId) {
    const kit = await tx.kit.findUniqueOrThrow({ where: { id: item.kitId }, select: kitSelect });
    const line = await tx.orderItem.create({
      select: { id: true, quantity: true, unitPriceCents: true },
      data: { ...inserted, name: kit.name, kitId: kit.id, kitVersion: kit.version },
    });
    await buildComponents(tx, orderId, line, kit);
    return { id: line.id, name: kit.name, components: componentsFor(line, kit) };
  }

  const product = await tx.product.findUniqueOrThrow({
    where: { id: item.productId ?? "" },
    select: { name: true, sku: true, imageUrl: true },
  });
  const variation = item.variationId
    ? await tx.productVariation.findUniqueOrThrow({
        where: { id: item.variationId },
        select: { name: true, sku: true, imageUrl: true, attributes: true },
      })
    : null;
  const name = variation?.name ?? product.name;
  const line = await tx.orderItem.create({
    select: { id: true },
    data: {
      ...inserted,
      productId: item.productId,
      variationId: item.variationId,
      name,
      sku: variation?.sku ?? product.sku,
      imageUrl: variation?.imageUrl ?? product.imageUrl,
      attributes: (variation?.attributes ?? []) as Prisma.InputJsonValue,
    },
  });
  return { id: line.id, name, components: [] };
}

async function audit(
  tx: DbTx,
  orderId: string,
  lineId: string,
  rule: RuleRow,
  name: string,
  components: { quantity: number; name?: string }[],
  at: Date,
): Promise<void> {
  await recordAudit(tx, systemActor, {
    entityType: "OrderItem",
    entityId: lineId,
    orderId,
    action: "orderItem.insertAdd",
    after: {
      ruleId: rule.id,
      ruleName: rule.name,
      name,
      quantity: rule.quantity,
      components: components.map((c) => ({ quantity: c.quantity, name: c.name ?? null })),
    },
    at,
  });
}
