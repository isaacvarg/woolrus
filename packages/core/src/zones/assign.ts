import { ZoneRuleConditions } from "@woolrus/contracts";
import type { DbTx, Prisma, ZoneSource } from "@woolrus/db";
import { isFloorLine } from "../workflow/floor-lines";
import { placeOrder, type RuleLine, type RuleOrder, type ZoneRuleInput } from "./rules";
import { defaultZone } from "./service";

// Placing a new order at import (SPEC-zones "Placing orders"). Runs once, in the transaction that
// creates the order: re-syncs, external changes and rule edits never call it.

/** What rules read of an order's lines. */
export const ruleLineSelect = {
  sku: true,
  name: true,
  quantity: true,
  kitId: true,
  voids: { where: { undoneAt: null }, select: { quantity: true } },
  product: { select: { physical: true, weightOz: true } },
  variation: { select: { weightOz: true } },
} satisfies Prisma.OrderItemSelect;

type RuleLineRow = Prisma.OrderItemGetPayload<{ select: typeof ruleLineSelect }>;

export function toRuleLine(row: RuleLineRow): RuleLine {
  const voided = row.voids.reduce((sum, v) => sum + v.quantity, 0);
  return {
    sku: row.sku,
    name: row.name,
    activeQuantity: Math.max(row.quantity - voided, 0),
    physical: isFloorLine(row),
    unitWeightOz: row.variation?.weightOz?.toNumber() ?? row.product?.weightOz?.toNumber() ?? null,
  };
}

/** Rules whose zone is archived are skipped; archiving a zone that rules target is refused anyway. */
export async function loadZoneRules(tx: DbTx): Promise<ZoneRuleInput[]> {
  const rules = await tx.zoneRule.findMany({
    where: { enabled: true, zone: { archivedAt: null } },
    orderBy: [{ position: "asc" }, { id: "asc" }],
  });
  return rules.map((rule) => ({
    id: rule.id,
    zoneId: rule.zoneId,
    enabled: rule.enabled,
    position: rule.position,
    conditions: ZoneRuleConditions.parse(rule.conditions),
  }));
}

export type Placement = { zoneId: string; zoneSource: ZoneSource; zoneRuleId: string | null };

/**
 * Where a new order goes: the first matching rule's zone, else the default. Takes `FOR SHARE` on
 * a rule's zone before using it, since zone update and archive lock it `FOR UPDATE` around their
 * open-order check; a zone archived meanwhile is passed over.
 */
export async function placeNewOrder(tx: DbTx, order: RuleOrder): Promise<Placement> {
  let rules = await loadZoneRules(tx);
  for (;;) {
    const match = placeOrder(order, rules);
    if (!match) break;
    const [zone] = await tx.$queryRaw<{ archived_at: Date | null }[]>`
      SELECT archived_at FROM zones WHERE id = ${match.zoneId}::uuid FOR SHARE`;
    if (zone && zone.archived_at === null) {
      return { zoneId: match.zoneId, zoneSource: "RULE", zoneRuleId: match.ruleId };
    }
    rules = rules.filter((rule) => rule.zoneId !== match.zoneId);
  }
  return { zoneId: (await defaultZone(tx)).id, zoneSource: "DEFAULT", zoneRuleId: null };
}
