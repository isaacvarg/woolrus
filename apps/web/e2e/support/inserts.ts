import type { Locator, Page } from "@playwright/test";
import { createDb } from "@woolrus/db";

// Helpers for the inserts specs, which share the dev database with every other spec running at the
// same time. A rule decides every order imported while it's enabled, so each spec scopes its rules
// to its own orders and takes them away afterwards, decisions and inserted lines first.

const db = createDb();

/** A tag for one test's products, kits and rules, and the SKU its own orders carry. */
export function insertsTag() {
  const tag = `E2E${crypto.randomUUID().slice(0, 8)}`;
  return { tag, sku: `${tag}-ITEM` };
}

/** Conditions matching only orders with a `sku` line: never leave a bare every-order rule. */
export const onlyWithSku = (sku: string) => [
  { type: "lineItem" as const, match: "sku" as const, value: sku },
];

/**
 * Removes the rules named with any of `tags` (or with these ids): their queued evaluations, their
 * decisions and inserted lines on any order (both restrict the rule), then the rules. A rule that
 * an import decided again in the meantime is archived and disabled instead, so it can't add more.
 */
export async function deleteInsertRules({
  tags = [],
  ids = [],
}: {
  tags?: readonly string[];
  ids?: readonly string[];
}) {
  const where = {
    OR: [{ id: { in: [...ids] } }, ...tags.map((tag) => ({ name: { contains: tag } }))],
  };
  const ruleIds = (await db.insertRule.findMany({ where, select: { id: true } })).map((r) => r.id);
  if (ruleIds.length === 0) return;
  // Saving a rule queues its evaluation; a dev worker may run it on other open orders.
  await db.$executeRaw`DELETE FROM pgboss.job WHERE name = 'inserts.evaluate' AND data->>'ruleId' = ANY(${ruleIds})`;
  await db.insertDecision.deleteMany({ where: { ruleId: { in: ruleIds } } });
  // A kit's samples go with their sold-as line.
  await db.orderItem.deleteMany({ where: { insertRuleId: { in: ruleIds } } });
  try {
    await db.insertRule.deleteMany({ where: { id: { in: ruleIds } } });
  } catch {
    await db.insertRule.updateMany({
      where: { id: { in: ruleIds } },
      data: { enabled: false, archivedAt: new Date() },
    });
  }
}

/**
 * In the rule editor: adds condition `n`, "Has a line with SKU `sku`", the UI way to scope a rule
 * to a test's own orders.
 */
export async function addSkuCondition(page: Page, editor: Locator, n: number, sku: string) {
  await editor.getByRole("button", { name: "Add condition" }).click();
  const condition = editor.getByRole("group", { name: `Condition ${n}` });
  await condition.getByRole("button", { name: /Matches on/ }).click();
  await page.getByRole("option", { name: "Line item" }).click();
  await condition.getByRole("textbox", { name: "SKU" }).fill(sku);
}
