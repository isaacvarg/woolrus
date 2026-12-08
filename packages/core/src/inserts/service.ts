import {
  CreateInsertRuleInput,
  InsertRuleConditions,
  type InsertRule as InsertRuleDto,
  type InsertWhat,
  ListInsertRulesInput,
  ReorderInsertRulesInput,
  type SavedInsertRule,
  UpdateInsertRuleInput,
} from "@woolrus/contracts";
import { type Db, type DbTx, Prisma } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { evaluateSavedRule, noEvaluation, reachesNewOrders } from "./impact";

// Insert rules (SPEC-inserts "Model", "API"): an Admin says what to add to which orders, and how
// many at most. Rules are kept in evaluation order (`position`), archived and restored, never
// deleted. Creating, restoring, enabling or widening a rule queues `inserts.evaluate` in the same
// transaction (`inserts/jobs.ts`); renaming or reordering one doesn't.

const ruleInclude = {
  kit: { select: { id: true, name: true, archivedAt: true } },
  product: { select: { id: true, name: true, sku: true } },
  variation: { select: { id: true, productId: true, name: true, sku: true } },
} satisfies Prisma.InsertRuleInclude;

type RuleRow = Prisma.InsertRuleGetPayload<{ include: typeof ruleInclude }>;
type Counts = { added7d: number; addedTotal: number };

const DAY_MS = 24 * 60 * 60 * 1000;

function whatOf(rule: RuleRow): InsertWhat {
  if (rule.kit) {
    return {
      kind: "kit",
      kitId: rule.kit.id,
      name: rule.kit.name,
      archived: rule.kit.archivedAt !== null,
    };
  }
  // The CHECK guarantees a product when there's no kit.
  const product = rule.product as NonNullable<RuleRow["product"]>;
  const variation = rule.variation;
  return {
    kind: "product",
    productId: product.id,
    variationId: variation?.id ?? null,
    name: variation?.name ?? product.name,
    sku: variation?.sku ?? product.sku,
  };
}

export function toInsertRuleDto(rule: RuleRow, counts: Counts): InsertRuleDto {
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    archived: rule.archivedAt !== null,
    revision: rule.revision,
    position: rule.position,
    what: whatOf(rule),
    quantity: rule.quantity,
    startsAt: rule.startsAt,
    endsAt: rule.endsAt,
    conditions: InsertRuleConditions.parse(rule.conditions),
    chancePercent: rule.chancePercent,
    firstOrderOnly: rule.firstOrderOnly,
    maxPer24h: rule.maxPer24h,
    maxPer7d: rule.maxPer7d,
    maxTotal: rule.maxTotal,
    onlyInStock: rule.onlyInStock,
    exclusive: rule.exclusive,
    customsValueCents: rule.customsValueCents,
    ...counts,
  };
}

/** Orders each rule added its insert to, in the last 7 days and in all. */
async function addedCounts(tx: DbTx, ruleIds: string[]): Promise<Map<string, Counts>> {
  if (ruleIds.length === 0) return new Map();
  const since = new Date(Date.now() - 7 * DAY_MS);
  const rows = await tx.$queryRaw<{ id: string; recent: number; total: number }[]>`
    SELECT rule_id AS id,
           count(*) FILTER (WHERE decided_at >= ${since})::int AS recent,
           count(*)::int AS total
    FROM insert_decisions
    WHERE rule_id = ANY(${ruleIds}::uuid[]) AND outcome = 'ADDED'
    GROUP BY rule_id`;
  return new Map(rows.map((row) => [row.id, { added7d: row.recent, addedTotal: row.total }]));
}

async function withCounts(tx: DbTx, rules: RuleRow[]): Promise<InsertRuleDto[]> {
  const counts = await addedCounts(
    tx,
    rules.map((r) => r.id),
  );
  return rules.map((rule) =>
    toInsertRuleDto(rule, counts.get(rule.id) ?? { added7d: 0, addedTotal: 0 }),
  );
}

async function loadRule(tx: DbTx, id: string): Promise<InsertRuleDto> {
  const rule = await tx.insertRule.findUnique({ where: { id }, include: ruleInclude });
  if (!rule) throw notFound();
  const [dto] = await withCounts(tx, [rule]);
  return dto as InsertRuleDto;
}

/** Locks the rule's row, so two saves of one rule run one after the other. */
async function lockRule(tx: DbTx, id: string) {
  const [row] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM insert_rules WHERE id = ${id}::uuid FOR UPDATE`;
  if (!row) throw notFound();
  return tx.insertRule.findUniqueOrThrow({ where: { id } });
}

/**
 * Serializes the changes that move positions (create, reorder, restore), so two of them can't hand
 * out the same place. Held to the end of the transaction.
 */
async function lockOrder(tx: DbTx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('insert_rules.position'))`;
}

const refused = (kind: "BAD_REQUEST" | "CONFLICT", key: ErrorCode, field: string) =>
  new AppError(kind, key, { [field]: key });

const nameTaken = () => refused("CONFLICT", "errors.inserts.nameTaken", "name");

type Fields = Omit<ReturnType<typeof CreateInsertRuleInput.parse>, "idempotencyKey">;

/**
 * The rule checks the contract can't make on its own: the kit exists and is active (an edit may
 * keep the archived kit it already has), the product exists and the variation is one of its own,
 * the zones and pick group a condition names exist, and the name is free among active rules.
 */
async function checkRule(
  tx: DbTx,
  fields: Fields,
  existing?: { id: string; kitId: string | null },
) {
  const { what } = fields;
  if (what.kind === "kit") {
    const kit = await tx.kit.findUnique({
      where: { id: what.kitId },
      select: { archivedAt: true },
    });
    if (!kit) throw refused("BAD_REQUEST", "errors.inserts.itemNotFound", "what");
    if (kit.archivedAt && existing?.kitId !== what.kitId) {
      throw refused("BAD_REQUEST", "errors.inserts.kitArchived", "what");
    }
  } else {
    const ok = what.variationId
      ? (
          await tx.productVariation.findUnique({
            where: { id: what.variationId },
            select: { productId: true },
          })
        )?.productId === what.productId
      : (await tx.product.count({ where: { id: what.productId } })) > 0;
    if (!ok) throw refused("BAD_REQUEST", "errors.inserts.itemNotFound", "what");
  }
  for (const [i, condition] of fields.conditions.entries()) {
    const found =
      condition.type === "zone" && condition.zoneIds
        ? (await tx.zone.count({ where: { id: { in: condition.zoneIds } } })) ===
          new Set(condition.zoneIds).size
        : condition.type === "pickGroup"
          ? (await tx.pickGroup.count({ where: { id: condition.pickGroupId } })) > 0
          : true;
    if (!found) {
      throw refused("BAD_REQUEST", "errors.inserts.conditionNotFound", `conditions.${i}`);
    }
  }
  await checkNameFree(tx, fields.name, existing?.id);
}

/** Active rules own their name, ignoring case; the partial unique index agrees. */
async function checkNameFree(tx: DbTx, name: string, ruleId?: string) {
  const same = await tx.insertRule.findFirst({
    where: {
      archivedAt: null,
      name: { equals: name, mode: "insensitive" },
      ...(ruleId ? { id: { not: ruleId } } : {}),
    },
    select: { id: true },
  });
  if (same) throw nameTaken();
}

function columns(fields: Fields) {
  const { what } = fields;
  return {
    name: fields.name,
    enabled: fields.enabled,
    kitId: what.kind === "kit" ? what.kitId : null,
    productId: what.kind === "product" ? what.productId : null,
    variationId: what.kind === "product" ? what.variationId : null,
    quantity: fields.quantity,
    startsAt: fields.startsAt,
    endsAt: fields.endsAt,
    conditions: fields.conditions as Prisma.InputJsonValue,
    chancePercent: fields.chancePercent,
    firstOrderOnly: fields.firstOrderOnly,
    maxPer24h: fields.maxPer24h,
    maxPer7d: fields.maxPer7d,
    maxTotal: fields.maxTotal,
    onlyInStock: fields.onlyInStock,
    exclusive: fields.exclusive,
    customsValueCents: fields.customsValueCents,
  };
}

/** A race the name check lost lands on the partial unique index. */
function uniqueTaken(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002" &&
    JSON.stringify(error.meta ?? {}).includes("insert_rules_active_name")
  ) {
    throw nameTaken();
  }
  throw error;
}

/** The next free place, after every rule (archived ones keep theirs). */
async function nextPosition(tx: DbTx) {
  const last = await tx.insertRule.aggregate({ _max: { position: true } });
  return (last._max.position ?? -1) + 1;
}

async function listRules(tx: DbTx, includeArchived: boolean) {
  const rules = await tx.insertRule.findMany({
    where: includeArchived ? {} : { archivedAt: null },
    include: ruleInclude,
    // Active rules first, in evaluation order; archived ones after them.
    orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { position: "asc" }, { id: "asc" }],
  });
  return withCounts(tx, rules);
}

export async function listInsertRules(
  db: Db,
  actor: Actor,
  input: ListInsertRulesInput,
): Promise<InsertRuleDto[]> {
  assertCan(actor, "insert.manage");
  return listRules(db, ListInsertRulesInput.parse(input).includeArchived);
}

export async function getInsertRule(
  db: Db,
  actor: Actor,
  { id }: { id: string },
): Promise<InsertRuleDto> {
  assertCan(actor, "insert.manage");
  return loadRule(db, id);
}

/** A new rule goes to the end of the evaluation order. */
export async function createInsertRule(
  db: Db,
  actor: Actor,
  input: CreateInsertRuleInput,
): Promise<SavedInsertRule> {
  assertCan(actor, "insert.manage");
  const { idempotencyKey, ...fields } = CreateInsertRuleInput.parse(input);
  try {
    const rule = await db.$transaction((tx) =>
      withIdempotency(tx, idempotencyKey, "inserts.create", actor, async () => {
        await checkRule(tx, fields);
        await lockOrder(tx);
        const row = await tx.insertRule.create({
          data: { ...columns(fields), position: await nextPosition(tx) },
        });
        const created = await loadRule(tx, row.id);
        await recordAudit(tx, actor, {
          entityType: "InsertRule",
          entityId: created.id,
          action: "create",
          after: auditView(created),
        });
        return { ...created, impact: await evaluateSavedRule(tx, created.id, new Date()) };
      }),
    );
    return revived(rule);
  } catch (error) {
    const winner = await raceWinner<SavedInsertRule>(db, idempotencyKey, "inserts.create", actor);
    if (winner) return revived(winner);
    uniqueTaken(error);
  }
}

/** A replayed result comes back from JSON: its window's dates are strings again. */
function revived(rule: SavedInsertRule): SavedInsertRule {
  const date = (value: Date | string | null) => (value === null ? null : new Date(value));
  return { ...rule, startsAt: date(rule.startsAt), endsAt: date(rule.endsAt) };
}

/** The audit row's copy: the rule without its live counts, which aren't part of the change. */
function auditView({ added7d: _recent, addedTotal: _total, ...rule }: InsertRuleDto) {
  return JSON.parse(JSON.stringify(rule)) as Prisma.InputJsonValue;
}

/**
 * Saves every field of an active rule last loaded at `expectedRevision`. Every save bumps the
 * revision, so a stale editor can't undo another Admin's change.
 */
export async function updateInsertRule(
  db: Db,
  actor: Actor,
  input: UpdateInsertRuleInput,
): Promise<SavedInsertRule> {
  assertCan(actor, "insert.manage");
  const { id, expectedRevision, ...fields } = UpdateInsertRuleInput.parse(input);
  try {
    return await db.$transaction(async (tx) => {
      const existing = await lockRule(tx, id);
      if (existing.archivedAt) throw new AppError("CONFLICT", "errors.inserts.archived");
      if (existing.revision !== expectedRevision) {
        throw new AppError("CONFLICT", "errors.inserts.stale");
      }
      await checkRule(tx, fields, existing);
      const before = await loadRule(tx, id);
      await tx.insertRule.update({
        where: { id },
        data: { ...columns(fields), revision: { increment: 1 } },
      });
      const after = await loadRule(tx, id);
      await recordAudit(tx, actor, {
        entityType: "InsertRule",
        entityId: id,
        action: "update",
        before: auditView(before),
        after: auditView(after),
      });
      const impact = reachesNewOrders(before, after)
        ? await evaluateSavedRule(tx, id, new Date())
        : noEvaluation;
      return { ...after, impact };
    });
  } catch (error) {
    uniqueTaken(error);
  }
}

/**
 * Sets the evaluation order of the active rules. `ids` must be exactly the active rules, else
 * another Admin changed the list since it loaded (a conflict; the refetch shows theirs). Positions
 * aren't an editor field, so the rules' revisions stay.
 */
export async function reorderInsertRules(
  db: Db,
  actor: Actor,
  input: ReorderInsertRulesInput,
): Promise<InsertRuleDto[]> {
  assertCan(actor, "insert.manage");
  const { ids } = ReorderInsertRulesInput.parse(input);
  return db.$transaction(async (tx) => {
    await lockOrder(tx);
    const active = await tx.insertRule.findMany({
      where: { archivedAt: null },
      select: { id: true, position: true },
      orderBy: { position: "asc" },
    });
    const known = new Set(active.map((rule) => rule.id));
    if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
      throw new AppError("CONFLICT", "errors.conflict");
    }
    // The active rules keep the places they held, handed out in the new order, so archived rules
    // (which keep theirs for a restore) are never collided with.
    const places = active.map((rule) => rule.position);
    const positionOf = new Map(active.map((rule) => [rule.id, rule.position]));
    for (const [i, id] of ids.entries()) {
      const before = positionOf.get(id);
      const position = places[i] as number;
      if (before === position) continue;
      await tx.insertRule.update({ where: { id }, data: { position } });
      await recordAudit(tx, actor, {
        entityType: "InsertRule",
        entityId: id,
        action: "reorder",
        before: { position: before ?? null },
        after: { position },
      });
    }
    return listRules(tx, false);
  });
}

/** Never deleted: an archived rule stops adding inserts and frees its name. */
export async function archiveInsertRule(
  db: Db,
  actor: Actor,
  { id }: { id: string },
): Promise<InsertRuleDto> {
  assertCan(actor, "insert.manage");
  return db.$transaction(async (tx) => {
    const existing = await lockRule(tx, id);
    if (existing.archivedAt) return loadRule(tx, id);
    await tx.insertRule.update({
      where: { id },
      data: { archivedAt: new Date(), revision: { increment: 1 } },
    });
    await recordAudit(tx, actor, { entityType: "InsertRule", entityId: id, action: "archive" });
    return loadRule(tx, id);
  });
}

/**
 * Comes back at the end of the evaluation order. Refused while another active rule has taken the
 * name.
 */
export async function restoreInsertRule(
  db: Db,
  actor: Actor,
  { id }: { id: string },
): Promise<SavedInsertRule> {
  assertCan(actor, "insert.manage");
  try {
    return await db.$transaction(async (tx) => {
      const existing = await lockRule(tx, id);
      if (!existing.archivedAt) return { ...(await loadRule(tx, id)), impact: noEvaluation };
      await checkNameFree(tx, existing.name, id);
      await lockOrder(tx);
      await tx.insertRule.update({
        where: { id },
        data: { archivedAt: null, position: await nextPosition(tx), revision: { increment: 1 } },
      });
      await recordAudit(tx, actor, { entityType: "InsertRule", entityId: id, action: "restore" });
      return { ...(await loadRule(tx, id)), impact: await evaluateSavedRule(tx, id, new Date()) };
    });
  } catch (error) {
    uniqueTaken(error);
  }
}
