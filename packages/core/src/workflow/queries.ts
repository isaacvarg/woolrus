import {
  LineAttribute,
  type OrderAddress,
  type OrderListPage,
  type OrderListSort,
  type OrderView,
  type PrintState,
  type QualityIssueSeverity,
  type QueueCounts,
  type QueuePage,
  QueueStage,
  SlaStage,
  StageSlaMinutes,
  type TimeOrder,
} from "@woolrus/contracts";
import { type DbTx, Prisma, type WorkflowStatus } from "@woolrus/db";
import { z } from "zod";
import { combinedRefs, unitOrderedAt, unitPriority } from "../combine/queries";
import { AppError, notFound } from "../errors";
import { issueInclude, toIssueView } from "../exceptions/issues";
import { toVoidView, voidInclude } from "../exceptions/voids";
import { insertLineFields, insertLineInclude } from "../inserts/lines";
import { removableInsertLineIds } from "../inserts/manual";
import { kitCorrectableLineIds } from "../kits/correct";
import { activeKitMatcher, kitLineFields, kitLineInclude } from "../kits/lines";
import { lotOrder, toLotDtos } from "../lumexia/lot-store";
import { lotRuleProductSelect, needsLot } from "../lumexia/needs-lot";
import { lineAndPackageNoteCounts, noteCounts } from "../notes/targets";
import { packageMeasuresSelect, toPackageMeasures } from "../packing/measures";
import { type Actor, assertCan, can } from "../permissions";
import { loadSettings } from "../settings/service";
import { labelsVoided } from "../shipping/labels-voided";
import { externalChangeOf } from "../sync/review";
import { assertZoneAccess } from "../zones/access";
import { allowedActions } from "./actions";
import { toOrderDetails } from "./detail";
import { floorLineSql, isFloorLine, isPhysicalLine, isSoldAsLine } from "./floor-lines";
import { lineWorkers } from "./line-workers";
import { displayName, refFields, userRef } from "./people";

// Read models for the floor (SPEC-workflow "Reads"). Queues are keyset-paged on the
// (status, priority desc, ordered_at) index, QA and Ready on (zone, status, status_changed_at), and
// searched in Postgres, so they stay fast with thousands of open orders.

export type ListQueueInput = {
  stage: QueueStage;
  /** Queues are per zone (SPEC-zones "Queues and UI"): the actor must work in it. */
  zoneId: string;
  search?: string;
  /** Only orders past the stage's SLA. */
  late?: boolean;
  cursor?: string;
  limit?: number;
};

export type QueryOptions = { now?: Date };

/**
 * How a queue is sorted. Most queues are most urgent first: priority desc, then the oldest order.
 * QA and Ready go by the time each order entered the stage instead, oldest or newest first per
 * settings, because their orders are lined up on the floor in that order (#277).
 */
type QueueSort = { kind: "urgency" } | { kind: "inStage"; newestFirst: boolean };

/** Where the previous page stopped, in the queue's sort order; ids break ties. */
type Cursor =
  | { kind: "urgency"; priority: number; orderedAt: Date; id: string }
  | { kind: "inStage"; enteredAt: Date; id: string };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(cursor: Cursor): string {
  const parts =
    cursor.kind === "urgency"
      ? [cursor.priority, cursor.orderedAt.toISOString(), cursor.id]
      : ["inStage", cursor.enteredAt.toISOString(), cursor.id];
  return Buffer.from(JSON.stringify(parts)).toString("base64url");
}

/** A cursor this queue's sort issued, or a 400: one from a queue sorted another way doesn't fit. */
function decodeCursor(cursor: string, sort: QueueSort): Cursor {
  try {
    const parts = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (Array.isArray(parts) && parts.length === 3) {
      const [first, time, id] = parts;
      const at = new Date(time);
      if (!Number.isNaN(at.getTime()) && typeof id === "string" && uuid.test(id)) {
        if (sort.kind === "inStage" && first === "inStage") {
          return { kind: "inStage", enteredAt: at, id };
        }
        // Priority is bound as a Postgres int: anything larger is an error there, not a value.
        const int32 = Number.isInteger(first) && Math.abs(first) <= 2_147_483_647;
        if (sort.kind === "urgency" && int32) {
          return { kind: "urgency", priority: first, orderedAt: at, id };
        }
      }
    }
  } catch {
    // Falls through to the refusal below.
  }
  throw new AppError("BAD_REQUEST", "errors.validation", { cursor: "errors.field.invalid" });
}

/** The QA and Ready queues sort by time in stage, in the direction settings give (#277). */
function queueSortFor(
  stage: QueueStage,
  settings: { qaQueueOrder: TimeOrder; readyQueueOrder: TimeOrder },
): QueueSort {
  const order = { QA: settings.qaQueueOrder, READY: settings.readyQueueOrder }[stage as string];
  return order ? { kind: "inStage", newestFirst: order === "NEWEST_FIRST" } : { kind: "urgency" };
}

/**
 * Queue order: highest priority first, then oldest, then id. `listQueue` writes the same
 * order in SQL for every queue but QA and Ready; keep the two in step.
 */
export const queueOrderBy = [
  { priority: "desc" },
  { orderedAt: "asc" },
  { id: "asc" },
] as const satisfies Prisma.OrderOrderByWithRelationInput[];

/** Each stage's SLA in minutes. Stored JSON that no longer fits reads as "no SLA", as in the settings service. */
function stageSlas(settings: { stageSlaMinutes: unknown }): StageSlaMinutes {
  const slas = StageSlaMinutes.safeParse(settings.stageSlaMinutes);
  return slas.success ? slas.data : {};
}

/**
 * The SLA rule: an order is late once its time in stage is over the stage's SLA, i.e. it
 * entered the stage before this cutoff. Null when the stage has no SLA. `listQueue`'s
 * `slaBreached` and `queueCounts`' `late` both use it, so the two can't disagree.
 */
function slaCutoff(slaMinutes: number | undefined, now: Date): Date | null {
  return typeof slaMinutes === "number" ? new Date(now.getTime() - slaMinutes * 60_000) : null;
}

/** Only the late orders, by the same cutoff: none at all in a stage with no SLA. */
function lateFilter(lateBefore: Date | null): Prisma.Sql {
  return lateBefore ? Prisma.sql`AND o.status_changed_at < ${lateBefore}` : Prisma.sql`AND false`;
}

/** LIKE treats `%`, `_` and `\` as syntax; search text is literal. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

function searchFilter(
  search: string | undefined,
  { members = false }: { members?: boolean } = {},
): Prisma.Sql {
  const text = search?.trim().replace(/^#/, "").trim();
  if (!text) return Prisma.empty;
  const literal = escapeLike(text);
  const number = `${literal}%`;
  const name = `%${literal}%`;
  // A queue row stands for its whole combined order: any member's number or name finds it.
  const member = members
    ? Prisma.sql`OR (o.group_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM orders sm WHERE sm.group_id = o.group_id
          AND (sm.number ILIKE ${number} OR sm.customer_name ILIKE ${name})))`
    : Prisma.empty;
  return Prisma.sql`AND (o.number ILIKE ${number} OR o.customer_name ILIKE ${name} ${member})`;
}

/** Past the cursor in queue order, by the unit's sort keys (`unitPriority`, `unitOrderedAt`). */
function afterCursor(cursor: Cursor | null, sort: QueueSort): Prisma.Sql {
  if (!cursor) return Prisma.empty;
  if (cursor.kind === "inStage") {
    const { enteredAt, id } = cursor;
    return sort.kind === "inStage" && sort.newestFirst
      ? Prisma.sql`AND (o.status_changed_at, o.id) < (${enteredAt}, ${id}::uuid)`
      : Prisma.sql`AND (o.status_changed_at, o.id) > (${enteredAt}, ${id}::uuid)`;
  }
  const { priority, orderedAt, id } = cursor;
  return Prisma.sql`AND (${unitPriority} < ${priority}
    OR (${unitPriority} = ${priority} AND (${unitOrderedAt} > ${orderedAt}
      OR (${unitOrderedAt} = ${orderedAt} AND o.id > ${id}::uuid))))`;
}

/** The ORDER BY matching `afterCursor`. */
function queueOrderSql(sort: QueueSort): Prisma.Sql {
  if (sort.kind === "inStage") {
    return sort.newestFirst
      ? Prisma.sql`o.status_changed_at DESC, o.id DESC`
      : Prisma.sql`o.status_changed_at ASC, o.id ASC`;
  }
  return Prisma.sql`${unitPriority} DESC, ${unitOrderedAt} ASC, o.id ASC`;
}

/**
 * This queue's orders, each with the unit it is worked in: its combined order's lead, or itself.
 * The per-order counts below add up per unit, so a combined order's row counts every member.
 */
const stageUnits = (stage: QueueStage, zoneId: string) => Prisma.sql`(
  SELECT so.id, COALESCE(sg.lead_order_id, so.id) AS unit_id
  FROM orders so LEFT JOIN order_groups sg ON sg.id = so.group_id
  WHERE so.status = ${stage}::workflow_status AND so.zone_id = ${zoneId}::uuid)`;

type QueueSqlRow = {
  id: string;
  number: string;
  customerName: string;
  piiRedacted: boolean;
  itemCount: number;
  priority: number;
  orderedAt: Date;
  stageEnteredAt: Date;
  claimedById: string | null;
  claimedAt: Date | null;
  claimerName: string | null;
  claimerEmail: string | null;
  externalChange: boolean;
  holdReason: string | null;
  heldFromStatus: WorkflowStatus | null;
  version: number;
  openIssueCount: number;
  topOpenSeverity: QualityIssueSeverity | null;
  unresolvedVoidCount: number;
  packCheckTrips: number;
  labelState: "none" | "purchasing" | "failed" | "unknown";
  packageCount: number;
  shippingSummary: string | null;
  activeLabels: number;
  printedLabels: number;
  minPrintCount: number;
};

/** "Printed 2×" is the times every label has been printed; some printed and some not is partial. */
function printStateOf(r: QueueSqlRow): PrintState {
  if (r.activeLabels === 0 || r.printedLabels === 0) return { kind: "none" };
  if (r.printedLabels < r.activeLabels) return { kind: "partial" };
  return { kind: "printed", times: r.minPrintCount };
}

/**
 * One queue, most urgent first: priority desc, then the oldest order. QA and Ready go by time in
 * stage instead (`queueSortFor`). `nextCursor` is null on the last page. Claims show only while live; the item count is active units of floor lines.
 */
export async function listQueue(
  db: DbTx,
  actor: Actor,
  { stage, zoneId, search, late, cursor, limit = 50 }: ListQueueInput,
  { now = new Date() }: QueryOptions = {},
): Promise<QueuePage> {
  assertCan(actor, "order.read");
  await assertZoneAccess(db, actor, zoneId);
  const pageSize = Math.min(Math.max(Math.trunc(limit), 1), 100);

  const settings = await loadSettings(db);
  const sort = queueSortFor(stage, settings);
  const after = cursor ? decodeCursor(cursor, sort) : null;
  const claimCutoff = new Date(now.getTime() - settings.claimExpiryMinutes * 60_000);
  const lateBefore = stage === "ON_HOLD" ? null : slaCutoff(stageSlas(settings)[stage], now);

  const rows = await db.$queryRaw<QueueSqlRow[]>`
    SELECT o.id, o.number, o.customer_name AS "customerName", o.pii_redacted_at IS NOT NULL AS "piiRedacted",
      ${unitPriority}::int AS priority, ${unitOrderedAt} AS "orderedAt", o.status_changed_at AS "stageEnteredAt",
      o.claimed_by_id AS "claimedById", o.claimed_at AS "claimedAt", u.name AS "claimerName", u.email AS "claimerEmail",
      o.external_change_detected_at IS NOT NULL AS "externalChange",
      o.hold_reason AS "holdReason", o.held_from_status::text AS "heldFromStatus", o.version,
      COALESCE((
        SELECT SUM(GREATEST(i.quantity - COALESCE((
          SELECT SUM(v.quantity) FROM item_voids v
          WHERE v.order_item_id = i.id AND v.undone_at IS NULL
        ), 0), 0))
        FROM order_items i LEFT JOIN products p ON p.id = i.product_id
        WHERE ${floorLineSql} AND (i.order_id = o.id
          OR (o.group_id IS NOT NULL AND i.order_id IN (SELECT m.id FROM orders m WHERE m.group_id = o.group_id)))
      ), 0)::int AS "itemCount",
      COALESCE(qi.open_count, 0)::int AS "openIssueCount",
      qi.top_severity AS "topOpenSeverity",
      COALESCE(uv.unresolved_count, 0)::int AS "unresolvedVoidCount",
      COALESCE(pt.open_trips, 0)::int AS "packCheckTrips",
      CASE WHEN lb.has_unknown THEN 'unknown' WHEN lb.has_purchasing THEN 'purchasing'
        WHEN lb.has_failed THEN 'failed' ELSE 'none' END AS "labelState",
      COALESCE(pk.package_count, 0)::int AS "packageCount",
      pl.summary AS "shippingSummary",
      COALESCE(pl.active_labels, 0)::int AS "activeLabels",
      COALESCE(pl.printed_labels, 0)::int AS "printedLabels",
      COALESCE(pl.min_print_count, 0)::int AS "minPrintCount"
    FROM orders o
    LEFT JOIN users u ON u.id = o.claimed_by_id AND o.claimed_at > ${claimCutoff}
    -- One grouped subquery each, over this stage's orders only.
    LEFT JOIN order_groups g ON g.id = o.group_id
    LEFT JOIN (
      SELECT su.unit_id, COUNT(*) AS open_count,
        (ARRAY['CRITICAL', 'MAJOR', 'MINOR'])[MIN(CASE q.severity::text
          WHEN 'CRITICAL' THEN 1 WHEN 'MAJOR' THEN 2 ELSE 3 END)] AS top_severity
      FROM quality_issues q JOIN ${stageUnits(stage, zoneId)} su ON su.id = q.order_id
      WHERE q.status = 'OPEN'
      GROUP BY su.unit_id
    ) qi ON qi.unit_id = o.id
    LEFT JOIN (
      SELECT su.unit_id, COUNT(*) AS unresolved_count
      FROM item_voids v JOIN ${stageUnits(stage, zoneId)} su ON su.id = v.order_id
      WHERE v.undone_at IS NULL AND v.resolved_at IS NULL
      GROUP BY su.unit_id
    ) uv ON uv.unit_id = o.id
    -- Unacknowledged packing check trips: the QA queue's badge only (SPEC-packing A1).
    LEFT JOIN (
      SELECT p.order_id, COUNT(*) AS open_trips
      FROM package_check_trips t JOIN packages p ON p.id = t.package_id
      WHERE t.acknowledged_at IS NULL AND p.discarded_at IS NULL AND ${stage}::text = 'QA'
        AND p.order_id IN (SELECT id FROM orders WHERE status = ${stage}::workflow_status AND zone_id = ${zoneId}::uuid)
      GROUP BY p.order_id
    ) pt ON pt.order_id = o.id
    LEFT JOIN (
      SELECT l.order_id,
        BOOL_OR(l.status::text = 'PURCHASING' AND l.error = 'errors.qa.purchaseUnknown') AS has_unknown,
        BOOL_OR(l.status::text = 'PURCHASING'
          AND l.error IS DISTINCT FROM 'errors.qa.purchaseUnknown') AS has_purchasing,
        -- Failed only while one of its packages has no later live label (SPEC-shipment-plans).
        BOOL_OR(l.status::text = 'PURCHASE_FAILED' AND EXISTS (
          SELECT 1 FROM shipping_label_packages f WHERE f.label_id = l.id AND NOT EXISTS (
            SELECT 1 FROM shipping_label_packages lv WHERE lv.package_id = f.package_id AND lv.live)
        )) AS has_failed
      FROM shipping_labels l
      WHERE l.order_id IN (SELECT id FROM orders WHERE status = ${stage}::workflow_status AND zone_id = ${zoneId}::uuid)
      GROUP BY l.order_id
    ) lb ON lb.order_id = o.id
    -- Packages, services and print counts matter to the Ready queue only.
    LEFT JOIN (
      SELECT p.order_id, COUNT(*) AS package_count
      FROM packages p
      WHERE p.discarded_at IS NULL AND ${stage}::text = 'READY'
        AND p.order_id IN (SELECT id FROM orders WHERE status = ${stage}::workflow_status AND zone_id = ${zoneId}::uuid)
      GROUP BY p.order_id
    ) pk ON pk.order_id = o.id
    -- Per label, whatever number of boxes it covers; a label counts while any of its boxes is kept.
    LEFT JOIN (
      SELECT l.order_id, COUNT(*) AS active_labels,
        COUNT(*) FILTER (WHERE l.print_count > 0) AS printed_labels,
        MIN(l.print_count) AS min_print_count,
        STRING_AGG(DISTINCT COALESCE(cs.label, cs.name, l.service_code), ', ') AS summary
      FROM shipping_labels l
      LEFT JOIN carrier_services cs ON cs.id = l.service_id
      WHERE l.status::text = 'ACTIVE' AND ${stage}::text = 'READY'
        AND EXISTS (
          SELECT 1 FROM shipping_label_packages lp JOIN packages p ON p.id = lp.package_id
          WHERE lp.label_id = l.id AND p.discarded_at IS NULL)
        AND l.order_id IN (SELECT id FROM orders WHERE status = ${stage}::workflow_status AND zone_id = ${zoneId}::uuid)
      GROUP BY l.order_id
    ) pl ON pl.order_id = o.id
    WHERE o.status = ${stage}::workflow_status AND o.zone_id = ${zoneId}::uuid
      -- One row per combined order: its lead's (SPEC-combined-orders "Queues and lists").
      AND (g.id IS NULL OR g.lead_order_id = o.id)
      ${searchFilter(search, { members: true })}
      ${late ? lateFilter(lateBefore) : Prisma.empty}
      ${afterCursor(after, sort)}
    ORDER BY ${queueOrderSql(sort)}
    LIMIT ${pageSize + 1}`;

  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  const ids = page.map((r) => r.id);
  const [notes, groups] = await Promise.all([noteCounts(db, ids), combinedRefs(db, ids)]);
  return {
    rows: page.map((r) => ({
      id: r.id,
      number: r.number,
      customerName: r.customerName,
      piiRedacted: r.piiRedacted,
      itemCount: r.itemCount,
      priority: r.priority,
      orderedAt: r.orderedAt,
      stageEnteredAt: r.stageEnteredAt,
      slaBreached: lateBefore !== null && r.stageEnteredAt < lateBefore,
      claim:
        r.claimerName !== null && r.claimerEmail !== null && r.claimedById && r.claimedAt
          ? {
              userId: r.claimedById,
              userName: displayName({ name: r.claimerName, email: r.claimerEmail }),
              at: r.claimedAt,
            }
          : null,
      externalChange: r.externalChange,
      holdReason: r.holdReason,
      heldFromStatus: r.heldFromStatus,
      version: r.version,
      noteCount: notes.get(r.id) ?? 0,
      openIssueCount: r.openIssueCount,
      topOpenSeverity: r.topOpenSeverity,
      unresolvedVoidCount: r.unresolvedVoidCount,
      packCheckTrips: r.packCheckTrips,
      labelState: r.labelState,
      packageCount: r.packageCount,
      shippingSummary: r.shippingSummary,
      printState: printStateOf(r),
      combined: groups.get(r.id) ?? null,
    })),
    nextCursor:
      rows.length > pageSize && last
        ? encodeCursor(
            sort.kind === "inStage"
              ? { kind: "inStage", enteredAt: last.stageEnteredAt, id: last.id }
              : {
                  kind: "urgency",
                  priority: last.priority,
                  orderedAt: last.orderedAt,
                  id: last.id,
                },
          )
        : null,
  };
}

/**
 * How many orders wait in each queue, for the nav, and how many of them are past their stage's
 * SLA, for the dashboard's alert (SPEC-reporting "Home dashboard").
 */
export async function queueCounts(
  db: DbTx,
  actor: Actor,
  { zoneId }: { zoneId: string },
  { now = new Date() }: QueryOptions = {},
): Promise<QueueCounts> {
  assertCan(actor, "order.read");
  await assertZoneAccess(db, actor, zoneId);
  const slas = stageSlas(await loadSettings(db));
  const cutoffs = SlaStage.options.flatMap((stage) => {
    const cutoff = slaCutoff(slas[stage], now);
    return cutoff ? [Prisma.sql`WHEN ${stage} THEN ${cutoff}::timestamptz`] : [];
  });
  const late = cutoffs.length
    ? Prisma.sql`o.status_changed_at < CASE o.status::text ${Prisma.join(cutoffs, " ")} END`
    : Prisma.sql`FALSE`;

  const groups = await db.$queryRaw<{ status: QueueStage; total: number; late: number }[]>`
    SELECT o.status::text AS status, COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE ${late})::int AS late
    FROM orders o
    LEFT JOIN order_groups g ON g.id = o.group_id
    WHERE o.status = ANY(${QueueStage.options}::workflow_status[]) AND o.zone_id = ${zoneId}::uuid
      -- A combined order counts once, as its lead, as listQueue shows it.
      AND (g.id IS NULL OR g.lead_order_id = o.id)
    GROUP BY o.status`;

  const zeros = <S extends string>(stages: readonly S[]) =>
    Object.fromEntries(stages.map((s) => [s, 0])) as Record<S, number>;
  const counts: QueueCounts = { ...zeros(QueueStage.options), late: zeros(SlaStage.options) };
  for (const g of groups) {
    counts[g.status] = g.total;
    if (g.status !== "ON_HOLD") counts.late[g.status] = g.late;
  }
  return counts;
}

const addressFields = [
  "name",
  "company",
  "address1",
  "address2",
  "city",
  "state",
  "postalCode",
  "country",
  "phone",
  "email",
] as const;

/** The stored address JSON comes from WooCommerce: keep the string fields we know, drop the rest. */
function toAddress(json: Prisma.JsonValue): OrderAddress {
  if (!json || typeof json !== "object" || Array.isArray(json)) return {};
  const address: OrderAddress = {};
  for (const field of addressFields) {
    const value = json[field];
    if (typeof value === "string") address[field] = value;
  }
  return address;
}

const StoredAttributes = z.array(LineAttribute);

/** Stored JSON that isn't a list of attributes (older shape, hand edits) reads as none. */
export function toAttributes(stored: Prisma.JsonValue): LineAttribute[] {
  const parsed = StoredAttributes.safeParse(stored);
  return parsed.success ? parsed.data : [];
}

/** A live label's price: its selected rate's quote, else what the provider billed. */
function labelCost(
  label:
    | { quotedAmountCents: number | null; costCents: number | null; currency: string }
    | undefined,
): { amountCents: number; currency: string } | null {
  const amountCents = label?.quotedAmountCents ?? label?.costCents ?? null;
  return label && amountCents !== null ? { amountCents, currency: label.currency } : null;
}

/** One order for its detail page, with the buttons the caller may use. */
export async function getOrder(
  db: DbTx,
  actor: Actor,
  { id }: { id: string },
  { now = new Date() }: QueryOptions = {},
): Promise<OrderView> {
  assertCan(actor, "order.read");
  const order = await db.order.findUnique({
    where: { id },
    include: {
      zone: { select: { id: true, name: true, stageOrder: true, shippingMode: true } },
      items: {
        orderBy: { createdAt: "asc" },
        include: {
          product: { select: lotRuleProductSelect },
          voids: { where: { undoneAt: null }, select: { quantity: true } },
          pickedBy: { select: refFields },
          qaVerifiedBy: { select: refFields },
          ...kitLineInclude,
          ...insertLineInclude,
        },
      },
      packages: {
        orderBy: { number: "asc" },
        include: {
          box: packageMeasuresSelect.box,
          items: {
            select: {
              orderItemId: true,
              quantity: true,
              lots: { orderBy: lotOrder },
              packedAt: true,
              packedBy: { select: refFields },
              qaVerifiedAt: true,
              qaVerifiedQuantity: true,
              qaVerifiedBy: { select: refFields },
            },
            orderBy: [{ packedAt: "asc" }, { id: "asc" }],
          },
          labelLinks: {
            where: { live: true },
            select: {
              position: true,
              trackingNumber: true,
              label: {
                select: {
                  quotedAmountCents: true,
                  costCents: true,
                  currency: true,
                  packages: { select: { package: { select: { number: true } } } },
                },
              },
            },
            orderBy: { label: { createdAt: "desc" } },
          },
        },
      },
    },
  });
  if (!order) throw notFound();

  const [detail] = await toOrderDetails(db, [order], {
    now,
    lines: order.items.map((i) => ({
      quantity: i.quantity,
      voidedQuantity: i.voids.reduce((sum, v) => sum + v.quantity, 0),
    })),
  });
  const notes = await lineAndPackageNoteCounts(db, id);
  const voids = await db.itemVoid.findMany({
    where: { orderId: id },
    include: voidInclude,
    orderBy: [{ voidedAt: "desc" }, { id: "desc" }],
  });
  const issues = await db.qualityIssue.findMany({
    where: { orderId: id },
    include: issueInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  if (!detail) throw notFound();
  const combined = (await combinedRefs(db, [id])).get(id) ?? null;
  const externalChange = externalChangeOf(order);
  const lineById = new Map(order.items.map((i) => [i.id, i]));
  const settings = await loadSettings(db);
  const kitNow = await activeKitMatcher(db, order.items);
  // Who packed and QA'd each line comes from its live boxes (#316); a discarded box's work is undone.
  const boxLines = order.packages.flatMap((p) => (p.discardedAt === null ? p.items : []));
  const lotLines = new Set(
    order.items.flatMap((i) =>
      i.product && !isSoldAsLine(i) && needsLot(i.product, settings) ? [i.id] : [],
    ),
  );
  return {
    ...detail,
    externalChange,
    customerEmail: order.customerEmail,
    customerNote: order.customerNote,
    shippingAddress: toAddress(order.shippingAddress),
    billingAddress: toAddress(order.billingAddress),
    lines: order.items.map((i) => ({
      id: i.id,
      name: i.name,
      sku: i.sku,
      imageUrl: i.imageUrl,
      quantity: i.quantity,
      activeQuantity: Math.max(i.quantity - i.voids.reduce((sum, v) => sum + v.quantity, 0), 0),
      physical: isPhysicalLine(i),
      floor: isFloorLine(i),
      pickStatus: i.pickStatus,
      pickedQuantity: i.pickedQuantity,
      substitutionNote: i.substitutionNote,
      pickedBy: i.pickedBy ? userRef(i.pickedBy) : null,
      pickedAt: i.pickedAt,
      packedBy: lineWorkers(
        boxLines
          .filter((b) => b.orderItemId === i.id)
          .map((b) => ({ user: b.packedBy, at: b.packedAt, quantity: b.quantity })),
      ),
      // QA verifies the line itself before packing, or its box lines after (SPEC-zones).
      qaBy: lineWorkers([
        { user: i.qaVerifiedBy, at: i.qaVerifiedAt, quantity: i.qaVerifiedQuantity },
        ...boxLines
          .filter((b) => b.orderItemId === i.id)
          .map((b) => ({
            user: b.qaVerifiedBy,
            at: b.qaVerifiedAt,
            quantity: b.qaVerifiedQuantity,
          })),
      ]),
      attributes: toAttributes(i.attributes),
      noteCount: notes.items.get(i.id) ?? 0,
      ...kitLineFields(i, kitNow),
      ...insertLineFields(i),
    })),
    packages: order.packages.map((p) => ({
      id: p.id,
      number: p.number,
      ...toPackageMeasures(p),
      units: p.items.reduce((sum, it) => sum + it.quantity, 0),
      items: p.items.map((it) => ({
        orderItemId: it.orderItemId,
        name: lineById.get(it.orderItemId)?.name ?? "",
        imageUrl: lineById.get(it.orderItemId)?.imageUrl ?? null,
        quantity: it.quantity,
        needsLot: lotLines.has(it.orderItemId),
        lots: toLotDtos(it.lots),
      })),
      liveLabel: p.labelLinks.length > 0,
      // A label covering several boxes is priced once, on its first box.
      labelCost: p.labelLinks[0]?.position === 1 ? labelCost(p.labelLinks[0].label) : null,
      labelBoxes: (p.labelLinks[0]?.label.packages ?? [])
        .map((link) => link.package.number)
        .sort((a, b) => a - b),
      trackingNumber: p.labelLinks[0]?.trackingNumber ?? null,
      discarded: p.discardedAt !== null,
      noteCount: notes.packages.get(p.id) ?? 0,
    })),
    voids: voids.map(toVoidView),
    // Open issues first, then the closed ones, each newest first.
    issues: issues
      .map(toIssueView)
      .sort((a, b) => Number(b.status === "OPEN") - Number(a.status === "OPEN")),
    wooPush: {
      status: order.wooPushStatus,
      attempts: order.wooPushAttempts,
      error: order.wooPushError,
      pushedAt: order.wooPushedAt,
    },
    labelsVoided: (await labelsVoided(db, [id])).has(id),
    zone: { id: order.zone.id, name: order.zone.name, source: order.zoneSource },
    combined,
    allowedActions: allowedActions(actor, {
      status: order.status,
      heldFromStatus: order.heldFromStatus,
      liveClaimHolderId: detail.claim?.userId ?? null,
      externalChange: externalChange !== null,
      flow: order.zone,
      combined: combined !== null,
    }),
    kitCorrectableLineIds: await kitCorrectableLineIds(db, actor, id, now),
    removableInsertLineIds: await removableInsertLineIds(db, actor, id, now),
    canAddInsert: can(actor, "insert.manage") && order.status === "PENDING",
  };
}

export type ListOrdersInput = {
  search?: string;
  statuses?: WorkflowStatus[];
  /** Only orders in a live combined order, or only those in none (SPEC-combined-orders). */
  combined?: boolean;
  sort?: OrderListSort;
  dir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
};

/** All Orders' ORDER BY for a sort (the CSV export uses it too, so the file matches the screen). */
export function orderListOrderBy(sort: OrderListSort, dir: "asc" | "desc"): Prisma.Sql {
  const d = Prisma.raw(dir === "asc" ? "ASC" : "DESC");
  switch (sort) {
    // Woo order numbers are digits: shorter is smaller, so "999" sorts before "1000".
    case "number":
      return Prisma.sql`length(o.number) ${d}, o.number ${d}`;
    case "customer":
      return Prisma.sql`lower(o.customer_name) ${d}, o.ordered_at DESC`;
    // The enum's declared order is the workflow's.
    case "status":
      return Prisma.sql`o.status ${d}, o.ordered_at DESC`;
    case "priority":
      return Prisma.sql`o.priority ${d}, o.ordered_at ASC`;
    case "orderedAt":
      return Prisma.sql`o.ordered_at ${d}`;
  }
}

/** All Orders' WHERE for its filters, over `orders o`. */
export const orderListWhere = ({
  search,
  statuses,
  combined,
}: Pick<ListOrdersInput, "search" | "statuses" | "combined">) =>
  Prisma.sql`WHERE TRUE
    ${statuses?.length ? Prisma.sql`AND o.status = ANY(${statuses}::workflow_status[])` : Prisma.empty}
    ${combined === undefined ? Prisma.empty : combined ? Prisma.sql`AND o.group_id IS NOT NULL` : Prisma.sql`AND o.group_id IS NULL`}
    ${searchFilter(search)}`;

type OrderListSqlRow = {
  id: string;
  number: string;
  customerName: string;
  piiRedacted: boolean;
  status: WorkflowStatus;
  priority: number;
  orderedAt: Date;
  statusChangedAt: Date;
  externalChange: boolean;
  zoneId: string;
  zoneName: string;
  version: number;
};

/** All Orders: every status, filtered, sorted and offset-paged with a total. */
export async function listOrders(
  db: DbTx,
  actor: Actor,
  {
    search,
    statuses,
    combined,
    sort = "orderedAt",
    dir = "desc",
    page = 1,
    pageSize = 50,
  }: ListOrdersInput,
): Promise<OrderListPage> {
  assertCan(actor, "order.read");
  const size = Math.min(Math.max(Math.trunc(pageSize), 1), 100);
  const pageNumber = Math.max(Math.trunc(page), 1);

  const where = orderListWhere({ search, statuses, combined });

  const [rows, [count]] = await Promise.all([
    db.$queryRaw<OrderListSqlRow[]>`
      SELECT o.id, o.number, o.customer_name AS "customerName", o.pii_redacted_at IS NOT NULL AS "piiRedacted", o.status::text AS status,
        o.priority, o.ordered_at AS "orderedAt", o.status_changed_at AS "statusChangedAt",
        o.external_change_detected_at IS NOT NULL AS "externalChange",
        z.id AS "zoneId", z.name AS "zoneName", o.version
      FROM orders o
      JOIN zones z ON z.id = o.zone_id
      ${where}
      ORDER BY ${orderListOrderBy(sort, dir)}, o.id ASC
      LIMIT ${size} OFFSET ${(pageNumber - 1) * size}`,
    db.$queryRaw<{ total: number }[]>`SELECT COUNT(*)::int AS total FROM orders o ${where}`,
  ]);

  const ids = rows.map((r) => r.id);
  const notes = await noteCounts(db, ids);
  const groups = await combinedRefs(db, ids);
  const voided = await labelsVoided(db, ids);
  return {
    rows: rows.map(({ zoneId, zoneName, ...r }) => ({
      ...r,
      noteCount: notes.get(r.id) ?? 0,
      zone: { id: zoneId, name: zoneName },
      labelsVoided: voided.has(r.id),
      combined: groups.get(r.id) ?? null,
    })),
    total: count?.total ?? 0,
    page: pageNumber,
    pageSize: size,
  };
}
