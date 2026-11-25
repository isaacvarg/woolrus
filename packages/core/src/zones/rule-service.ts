import {
  type CreateZoneRuleInput,
  type ReorderZoneRulesInput,
  type UpdateZoneRuleInput,
  ZoneRuleConditions,
  type ZoneRule as ZoneRuleDto,
  type ZoneRuleTestRow,
} from "@woolrus/contracts";
import type { Db, DbTx, ZoneRule } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { loadZoneRules, ruleLineSelect, toRuleLine } from "./assign";
import { placeOrder } from "./rules";
import { defaultZone } from "./service";

// Zone rule admin (SPEC-zones "Placing orders"): zone.manage, audited. Editing rules never moves an
// order: they place new orders at import only (assign.ts).

/** How many of the latest orders Test shows. */
const TEST_ORDERS = 20;

type RuleWithZone = ZoneRule & { zone: { name: string } };

export function toZoneRuleDto(rule: RuleWithZone): ZoneRuleDto {
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    position: rule.position,
    zoneId: rule.zoneId,
    zoneName: rule.zone.name,
    conditions: ZoneRuleConditions.parse(rule.conditions),
  };
}

const withZone = { zone: { select: { name: true } } } as const;

async function listRules(tx: DbTx): Promise<ZoneRuleDto[]> {
  const rules = await tx.zoneRule.findMany({
    include: withZone,
    orderBy: [{ position: "asc" }, { id: "asc" }],
  });
  return rules.map(toZoneRuleDto);
}

async function findRule(tx: DbTx, id: string): Promise<RuleWithZone> {
  const rule = await tx.zoneRule.findUnique({ where: { id }, include: withZone });
  if (!rule) throw notFound();
  return rule;
}

/**
 * A rule can't target an archived zone. `FOR SHARE` on the zone row orders this against
 * `archiveZone`, which locks it `FOR UPDATE` and refuses while rules target it.
 */
async function lockTargetZone(tx: DbTx, zoneId: string): Promise<void> {
  const [zone] = await tx.$queryRaw<{ archived_at: Date | null }[]>`
    SELECT archived_at FROM zones WHERE id = ${zoneId}::uuid FOR SHARE`;
  if (!zone) {
    throw new AppError("NOT_FOUND", "errors.notFound", { zoneId: "errors.notFound" });
  }
  if (zone.archived_at !== null) {
    throw new AppError("CONFLICT", "errors.zones.archived", { zoneId: "errors.zones.archived" });
  }
}

export async function listZoneRules(db: DbTx, actor: Actor): Promise<ZoneRuleDto[]> {
  assertCan(actor, "zone.manage");
  return listRules(db);
}

export async function createZoneRule(
  db: Db,
  actor: Actor,
  input: CreateZoneRuleInput,
): Promise<ZoneRuleDto> {
  assertCan(actor, "zone.manage");
  const { idempotencyKey, ...data } = input;
  return db.$transaction((tx) =>
    withIdempotency(tx, idempotencyKey, "zoneRules.create", actor, async () => {
      await lockTargetZone(tx, data.zoneId);
      const last = await tx.zoneRule.aggregate({ _max: { position: true } });
      const position = (last._max.position ?? -1) + 1;
      const rule = toZoneRuleDto(
        await tx.zoneRule.create({ data: { ...data, position }, include: withZone }),
      );
      await recordAudit(tx, actor, {
        entityType: "ZoneRule",
        entityId: rule.id,
        action: "create",
        after: rule,
      });
      return rule;
    }),
  );
}

export async function updateZoneRule(
  db: Db,
  actor: Actor,
  { id, ...changes }: UpdateZoneRuleInput,
): Promise<ZoneRuleDto> {
  assertCan(actor, "zone.manage");
  return db.$transaction(async (tx) => {
    const before = toZoneRuleDto(await findRule(tx, id));
    // Re-checked even when the zone stays: an archived target is refused on every save.
    await lockTargetZone(tx, changes.zoneId ?? before.zoneId);
    const rule = toZoneRuleDto(
      await tx.zoneRule.update({ where: { id }, data: changes, include: withZone }),
    );
    await recordAudit(tx, actor, {
      entityType: "ZoneRule",
      entityId: id,
      action: "update",
      before,
      after: rule,
    });
    return rule;
  });
}

/** Returns the remaining rules. Orders the rule placed keep their zone; their rule link clears. */
export async function deleteZoneRule(
  db: Db,
  actor: Actor,
  { id }: { id: string },
): Promise<ZoneRuleDto[]> {
  assertCan(actor, "zone.manage");
  return db.$transaction(async (tx) => {
    const before = toZoneRuleDto(await findRule(tx, id));
    await tx.zoneRule.delete({ where: { id } });
    await recordAudit(tx, actor, {
      entityType: "ZoneRule",
      entityId: id,
      action: "delete",
      before,
    });
    return listRules(tx);
  });
}

/** `ids` must be exactly the current rules; a list changed since it loaded is a conflict. */
export async function reorderZoneRules(
  db: Db,
  actor: Actor,
  { ids }: ReorderZoneRulesInput,
): Promise<ZoneRuleDto[]> {
  assertCan(actor, "zone.manage");
  return db.$transaction(async (tx) => {
    const current = await tx.zoneRule.findMany({ select: { id: true, position: true } });
    const known = new Set(current.map((rule) => rule.id));
    if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
      throw new AppError("CONFLICT", "errors.conflict");
    }
    const positionOf = new Map(current.map((rule) => [rule.id, rule.position]));
    for (const [position, id] of ids.entries()) {
      const before = positionOf.get(id);
      if (before === position) continue;
      await tx.zoneRule.update({ where: { id }, data: { position } });
      await recordAudit(tx, actor, {
        entityType: "ZoneRule",
        entityId: id,
        action: "reorder",
        before: { position: before ?? null },
        after: { position },
      });
    }
    return listRules(tx);
  });
}

/**
 * Where each of the 20 latest orders would land under today's enabled rules, from their lines as
 * they are now. Read-only: it never moves an order.
 */
export async function testZoneRules(db: DbTx, actor: Actor): Promise<ZoneRuleTestRow[]> {
  assertCan(actor, "zone.manage");
  const fallback = await defaultZone(db);
  const rules = await loadZoneRules(db);
  const ruleRows = await db.zoneRule.findMany({
    where: { id: { in: rules.map((r) => r.id) } },
    select: { id: true, name: true, zone: { select: { name: true } } },
  });
  const ruleById = new Map(ruleRows.map((rule) => [rule.id, rule]));
  const orders = await db.order.findMany({
    orderBy: [{ orderedAt: "desc" }, { id: "desc" }],
    take: TEST_ORDERS,
    select: {
      id: true,
      number: true,
      orderedAt: true,
      shippingMethod: true,
      zone: { select: { name: true } },
      items: { select: ruleLineSelect },
    },
  });
  return orders.map((order) => {
    const match = placeOrder(
      { shippingMethod: order.shippingMethod, lines: order.items.map(toRuleLine) },
      rules,
    );
    const rule = match && ruleById.get(match.ruleId);
    return {
      orderId: order.id,
      number: order.number,
      orderedAt: order.orderedAt,
      currentZoneName: order.zone.name,
      zoneId: match?.zoneId ?? fallback.id,
      zoneName: rule?.zone.name ?? fallback.name,
      ruleId: match?.ruleId ?? null,
      ruleName: rule?.name ?? null,
    };
  });
}
