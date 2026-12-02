-- SPEC-combined-orders "Model": a combined order remembers the orders that left it, so a dissolved
-- group's page lists them without searching the audit log.
ALTER TABLE "order_groups" ADD COLUMN "former_member_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];

-- Backfill from the split audit rows: the order split out ("order.split"), and the last order of a
-- dissolved group, which left without being split itself ("order.memberSplit" with no group after).
UPDATE "order_groups" g
SET "former_member_ids" = f."ids"
FROM (
  SELECT ("before" ->> 'groupId')::uuid AS "group_id",
    array_agg(DISTINCT "order_id" ORDER BY "order_id") AS "ids"
  FROM "audit_events"
  WHERE "order_id" IS NOT NULL
    AND jsonb_typeof("before" -> 'groupId') = 'string'
    AND ("action" = 'order.split'
      OR ("action" = 'order.memberSplit' AND jsonb_typeof("after" -> 'groupId') = 'null'))
  GROUP BY 1
) f
WHERE f."group_id" = g."id";
