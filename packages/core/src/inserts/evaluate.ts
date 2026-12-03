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
} satisfies Prisma.InsertRuleSelect;

type RuleRow = Prisma.InsertRuleGetPayload<{ select: typeof ruleSelect }>;
type EvaluatedRule = RuleRow & { parsed: InsertRuleCondition[] };

/** One rule's decision for the order, as `evaluateInserts` recorded it. */
export type InsertDecided = {
  ruleId: string;
  outcome: InsertOutcome;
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
  const decided: InsertDecided[] = [];
  for (const rule of rules) {
    const outcome = decide(rule, facts);
    const orderItemId = outcome === "ADDED" ? await addInsert(tx, orderId, rule, now) : null;
    await tx.insertDecision.create({
      data: { orderId, ruleId: rule.id, outcome, decidedAt: now, orderItemId },
    });
    if (outcome !== "ADDED") {
      await recordAudit(tx, systemActor, {
        entityType: "Order",
        entityId: orderId,
        orderId,
        action: "order.insertDecision",
        after: { ruleId: rule.id, ruleName: rule.name, outcome },
        at: now,
      });
    }
    decided.push({ ruleId: rule.id, outcome, orderItemId });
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

/**
 * The order's decision for `rule`, in the spec's step order. Steps 2–5 (exclusive, chance, stock,
 * caps) and first order only (step 1) slot in here, each returning its outcome on a miss.
 */
function decide(rule: EvaluatedRule, facts: InsertOrderFacts): InsertOutcome {
  // 1. Match.
  if (!matchesInsertConditions(rule.parsed, facts)) return "NOT_MATCHED";
  // 6. Add.
  return "ADDED";
}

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
