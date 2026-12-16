import { z } from "zod";
import { base, Id, QueryBoolean } from "./base";
import { LotDto } from "./lumexia";
import { UserRef } from "./me";
import { orderActivityRoute } from "./order-activity";
import { PackApprovalInput } from "./pack-checks";
import { PackageMeasures } from "./package-measures";
import { PrintState } from "./shipping";
import { OrderZone } from "./zones";

// Order workflow (SPEC-workflow "API"). Status moves and claims are server-owned: every mutation
// carries the version the client saw, so a replay or a race fails with errors.workflow.stale.

export const WorkflowStatus = z.enum([
  "PENDING",
  "PICKING",
  "PACKING",
  "QA",
  "READY",
  "COMPLETED",
  "ON_HOLD",
  "CANCELLED",
]);
export type WorkflowStatus = z.infer<typeof WorkflowStatus>;

/** The holder of a live claim; an expired claim reads as null. */
export const OrderClaim = z.object({ userId: Id, userName: z.string(), at: z.date() });
export type OrderClaim = z.infer<typeof OrderClaim>;

/**
 * One order as the floor sees it. Mutations return it so the client can update without a refetch.
 * `OrderView` (the detail page) extends it with lines, addresses, packages and allowed actions.
 */
export const OrderDetail = z.object({
  id: Id,
  number: z.string(),
  customerName: z.string(),
  /** Customer details were anonymized: `customerName` is empty and the UI says so. */
  piiRedacted: z.boolean(),
  orderedAt: z.date(),
  shippingMethod: z.string().nullable(),
  status: WorkflowStatus,
  statusChangedAt: z.date(),
  priority: z.number().int(),
  holdReason: z.string().nullable(),
  heldFromStatus: WorkflowStatus.nullable(),
  claim: OrderClaim.nullable(),
  completedAt: z.date().nullable(),
  externalChange: z.boolean(),
  /** Has lines, and every one is voided down to nothing: the order can't leave Picking, Packing or QA. */
  allVoided: z.boolean(),
  version: z.number().int(),
});
export type OrderDetail = z.infer<typeof OrderDetail>;

export const ExpectedVersion = z.number().int().min(1);

/** A free-text reason kept in the order's history (hold, cancel, force). */
export const Reason = z.string().trim().min(1).max(500);

export const OrderVersionInput = z.object({ id: Id, expectedVersion: ExpectedVersion });
export type OrderVersionInput = z.infer<typeof OrderVersionInput>;

/** `confirmCost`: the user answered the cost guard's "Buy anyway?" (SPEC-qa "Cost guard"). */
export const CompleteQaOrderInput = OrderVersionInput.extend({
  confirmCost: z.boolean().optional(),
});
export type CompleteQaOrderInput = z.infer<typeof CompleteQaOrderInput>;

/** `approval`: a QA or Admin user's say-so for blocking packing checks (SPEC-packing A1). */
export const CompletePackingOrderInput = OrderVersionInput.extend({
  approval: PackApprovalInput.optional(),
});
export type CompletePackingOrderInput = z.infer<typeof CompletePackingOrderInput>;

export const OrderReasonInput = OrderVersionInput.extend({ reason: Reason });
export type OrderReasonInput = z.infer<typeof OrderReasonInput>;

export const DismissExternalChangeInput = OrderReasonInput;
export type DismissExternalChangeInput = z.infer<typeof DismissExternalChangeInput>;

export const ForceStatusInput = OrderReasonInput.extend({ to: WorkflowStatus });
export type ForceStatusInput = z.infer<typeof ForceStatusInput>;

/** A store line's kit, set by an Admin: `kitId` null is **Ship as sold** (SPEC-kits "Per-order correction"). */
export const SetLineKitInput = OrderReasonInput.extend({ lineId: Id, kitId: Id.nullable() });
export type SetLineKitInput = z.infer<typeof SetLineKitInput>;

/** Back to the kit rules: the line resolves as at import. */
export const ResetLineKitInput = OrderVersionInput.extend({ lineId: Id });
export type ResetLineKitInput = z.infer<typeof ResetLineKitInput>;

/** An inserted line an Admin removes, with a reason, before it's worked (SPEC-inserts). */
export const RemoveInsertInput = OrderReasonInput.extend({ lineId: Id });
export type RemoveInsertInput = z.infer<typeof RemoveInsertInput>;

/**
 * An insert an Admin adds by hand to a Pending order (SPEC-inserts "Changing or removing an inserted
 * line"): a kit, or a product or one of its variations, the same shape as a rule's `what`. It
 * ignores the rules' caps and conditions.
 */
export const AddInsertInput = OrderReasonInput.extend({
  what: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("kit"), kitId: Id }),
    z.object({
      kind: z.literal("product"),
      productId: Id,
      /** A variation of `productId`; null means the product itself. */
      variationId: Id.nullable().default(null),
    }),
  ]),
  quantity: z.int().min(1).max(20).default(1),
  /** Declared on customs per unit (per component unit for a kit), $0–$100. */
  customsValueCents: z.int().min(0).max(10_000).default(100),
});
export type AddInsertInput = z.infer<typeof AddInsertInput>;

/** The zone to move the order to (SPEC-zones "Moving an order"). */
export const MoveZoneInput = OrderReasonInput.extend({ zoneId: Id });
export type MoveZoneInput = z.infer<typeof MoveZoneInput>;

/** `confirm` must be true: the UI asks first, naming the current holder. */
export const TakeOverInput = OrderVersionInput.extend({
  confirm: z.literal(true, "errors.workflow.takeOverConfirm"),
});
export type TakeOverInput = z.infer<typeof TakeOverInput>;

export const CLAIM_MANY_MAX = 50;

export const ClaimManyInput = z.object({
  orders: z
    .array(z.object({ id: Id, expectedVersion: ExpectedVersion }))
    .min(1)
    .max(CLAIM_MANY_MAX)
    .refine((orders) => new Set(orders.map((o) => o.id)).size === orders.length, {
      message: "errors.field.invalid",
    }),
});
export type ClaimManyInput = z.infer<typeof ClaimManyInput>;

/** The statuses that have a floor queue: the five stages, plus On Hold. */
export const QueueStage = WorkflowStatus.extract([
  "PENDING",
  "PICKING",
  "PACKING",
  "QA",
  "READY",
  "ON_HOLD",
]);
export type QueueStage = z.infer<typeof QueueStage>;

export const QUEUE_PAGE_MAX = 100;

export const QueueInput = z.object({
  stage: QueueStage,
  /** Queues are per zone (SPEC-zones "Queues and UI"); the caller must work in it. */
  zoneId: Id,
  /** Order number prefix ("#" optional) or part of the customer's name. */
  search: z.string().trim().max(100).optional(),
  /** Only the orders past their stage's SLA (the dashboard's SLA alert links here). */
  late: QueryBoolean.optional(),
  /** `nextCursor` of the previous page. Opaque. */
  cursor: z.string().max(500).optional(),
  // Coerced: over /api/v1 it arrives as a query string.
  limit: z.coerce.number().int().min(1).max(QUEUE_PAGE_MAX).default(50),
});
export type QueueInput = z.input<typeof QueueInput>;

/** A read over one zone's queues: the caller must work in it (SPEC-zones "Zone access"). */
export const ZoneScopedInput = z.object({ zoneId: Id });
export type ZoneScopedInput = z.infer<typeof ZoneScopedInput>;

export const QualityIssueSeverity = z.enum(["MINOR", "MAJOR", "CRITICAL"]);
export type QualityIssueSeverity = z.infer<typeof QualityIssueSeverity>;

/** One queue row. Sorted by priority, then oldest order first. */
/**
 * The combined order an order is in (SPEC-combined-orders), or null. `numbers` are every member's,
 * the lead's first, then by order date.
 */
export const OrderCombined = z
  .object({ groupId: Id, leadOrderId: Id, numbers: z.array(z.string()) })
  .nullable();
export type OrderCombined = z.infer<typeof OrderCombined>;

export const QueueRow = z.object({
  id: Id,
  number: z.string(),
  customerName: z.string(),
  /** Customer details were anonymized: `customerName` is empty and the UI says so. */
  piiRedacted: z.boolean(),
  /** Active units of physical lines (voids and non-physical lines like Rush Order excluded). */
  itemCount: z.number().int(),
  priority: z.number().int(),
  orderedAt: z.date(),
  stageEnteredAt: z.date(),
  /** Time in stage is past `Settings.stageSlaMinutes` for this stage. */
  slaBreached: z.boolean(),
  claim: OrderClaim.nullable(),
  externalChange: z.boolean(),
  holdReason: z.string().nullable(),
  heldFromStatus: WorkflowStatus.nullable(),
  version: z.number().int(),
  /** Notes on the order, any target (FR-NOTE-05). */
  noteCount: z.number().int(),
  /** Quality issues still open on the order, and the worst severity among them (null when none). */
  openIssueCount: z.number().int(),
  topOpenSeverity: QualityIssueSeverity.nullable(),
  /** Voids that are neither undone nor resolved yet. */
  unresolvedVoidCount: z.number().int(),
  /** Saved packing check trips on the order QA hasn't acknowledged yet (SPEC-packing A1). */
  packCheckTrips: z.number().int(),
  /** Label purchase state for QA's badge; `none` outside QA and when nothing went wrong. */
  labelState: z.enum(["none", "purchasing", "failed", "unknown"]),
  /** Ready queue only (zero/none elsewhere): packages, carrier and service, and printing. */
  packageCount: z.number().int(),
  shippingSummary: z.string().nullable(),
  printState: PrintState,
  /**
   * The row stands for a combined order (its lead's row): the counts, priority and dates are the
   * group's (SPEC-combined-orders "Queues and lists").
   */
  combined: OrderCombined,
});
export type QueueRow = z.infer<typeof QueueRow>;

export const QueuePage = z.object({ rows: z.array(QueueRow), nextCursor: z.string().nullable() });
export type QueuePage = z.infer<typeof QueuePage>;

/** The queues an SLA can apply to (`Settings.stageSlaMinutes`): every one but On Hold. */
export const SlaStage = QueueStage.exclude(["ON_HOLD"]);
export type SlaStage = z.infer<typeof SlaStage>;

const count = z.number().int();

/**
 * Orders in each queue, for the nav and the dashboard. `late` counts, per stage, the orders
 * `listQueue` flags `slaBreached`: zero for a stage without an SLA.
 */
export const QueueCounts = z.object({
  PENDING: count,
  PICKING: count,
  PACKING: count,
  QA: count,
  READY: count,
  ON_HOLD: count,
  late: z.record(SlaStage, count),
});
export type QueueCounts = z.infer<typeof QueueCounts>;

/** An IANA time zone (`America/Chicago`), checked against the runtime's zone database. */
export const TimeZone = z.string().refine(
  (zone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  },
  { message: "errors.field.invalid" },
);

/** The dashboard's chart: the last `days` calendar days in the viewer's time zone, today included. */
export const DailyActivityInput = z.object({
  days: z.coerce.number().int().min(7).max(90).default(14),
  timeZone: TimeZone.default("UTC"),
});
export type DailyActivityInput = z.input<typeof DailyActivityInput>;

export const DailyActivityDay = z.object({
  /** YYYY-MM-DD in the requested time zone. */
  day: z.iso.date(),
  /** Orders placed in WooCommerce that day. */
  received: z.number().int(),
  /** Orders completed (shipped) that day. */
  completed: z.number().int(),
});
export type DailyActivityDay = z.infer<typeof DailyActivityDay>;

/** Oldest day first, every day present (zeros included). */
export const DailyActivity = z.array(DailyActivityDay);
export type DailyActivity = z.infer<typeof DailyActivity>;

/** What the caller may do to an order right now; the UI shows only these buttons. */
export const OrderAction = z.enum([
  "beginPicking",
  "completePicking",
  "completePacking",
  "completeQa",
  "hold",
  "resume",
  "cancel",
  "forceStatus",
  /** Void a shipped order's labels and send it back to QA or Packing (SPEC-shipping A1). */
  "reopenShipped",
  /** Move the order to another fulfillment zone (SPEC-zones "Moving an order"). */
  "moveZone",
  "claim",
  "release",
  "takeOver",
  /** Apply or dismiss a change made in the store (SPEC-store-sync "Reviewing a flagged change"). */
  "resolveExternalChange",
  /**
   * Combine this order with others to the same address, or add orders to its combined order
   * (SPEC-combined-orders).
   */
  "combine",
  /** Split this order out of its combined order. */
  "split",
]);
export type OrderAction = z.infer<typeof OrderAction>;

/** A WooCommerce address as stored on the order. Every field may be missing. */
export const OrderAddress = z.object({
  name: z.string().optional(),
  company: z.string().optional(),
  address1: z.string().optional(),
  address2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().optional(),
});
export type OrderAddress = z.infer<typeof OrderAddress>;

/** A line of the printed invoice: the line total (subtotal before coupons), as the Woo invoice shows it. */
export const InvoiceLine = z.object({
  name: z.string(),
  sku: z.string().nullable(),
  /** One unit's weight from the catalog; null when the product has none or is gone. */
  weightOz: z.number().nullable(),
  quantity: z.number().int(),
  totalCents: z.number().int(),
});
export type InvoiceLine = z.infer<typeof InvoiceLine>;

/** A totals row between shipping and tax: a fee (negative for a manual discount) or the coupons. */
export const InvoiceAdjustment = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fee"), name: z.string(), amountCents: z.number().int() }),
  z.object({
    kind: z.literal("discount"),
    codes: z.array(z.string()),
    /** Negative: the amount taken off. */
    amountCents: z.number().int(),
  }),
]);
export type InvoiceAdjustment = z.infer<typeof InvoiceAdjustment>;

/**
 * The customer invoice for one order (SPEC-freight "Pallet paperwork"), read from the stored Woo
 * payload. `redacted`: the customer's details were removed, so both addresses are null.
 */
export const Invoice = z.object({
  storeName: z.string().nullable(),
  number: z.string(),
  orderedAt: z.date(),
  currency: z.string(),
  paymentMethod: z.string().nullable(),
  redacted: z.boolean(),
  billTo: OrderAddress.nullable(),
  shipTo: OrderAddress.nullable(),
  lines: z.array(InvoiceLine),
  subtotalCents: z.number().int(),
  shipping: z.object({ totalCents: z.number().int(), method: z.string().nullable() }).nullable(),
  adjustments: z.array(InvoiceAdjustment),
  /** null when it isn't known (a redacted order keeps only its total). */
  taxCents: z.number().int().nullable(),
  totalCents: z.number().int(),
});
export type Invoice = z.infer<typeof Invoice>;

export const PickStatus = z.enum(["PENDING", "PICKED", "OUT_OF_STOCK", "SUBSTITUTED"]);
export type PickStatus = z.infer<typeof PickStatus>;

/** A variation attribute ("Size: 8oz") or a customer's product option ("Specific Delivery Window?: No"). */
export const LineAttribute = z.object({ name: z.string(), option: z.string() });
export type LineAttribute = z.infer<typeof LineAttribute>;

/** One person's work on a line at one stage: how many units, and when they last did it (#316). */
export const LineWorker = z.object({
  user: UserRef,
  at: z.date(),
  quantity: z.number().int(),
});
export type LineWorker = z.infer<typeof LineWorker>;

/** How a line matched a kit: by its source (`AUTO`) or by an Admin's correction (`MANUAL`). */
export const KitResolution = z.enum(["AUTO", "MANUAL"]);
export type KitResolution = z.infer<typeof KitResolution>;

/**
 * Why a store line no longer matches what kits say now (SPEC-kits "Which lines can change"): its
 * kit has a new version (`newVersion`) or was archived (`archived`), another kit now matches its
 * source (`newKit`, plain lines too), or no kit matches it any more (`noKit`). Resolvable lines are
 * brought up to date by the re-resolution job; the rest stay as they were.
 */
export const KitOutOfDate = z.enum(["newVersion", "archived", "newKit", "noKit"]);
export type KitOutOfDate = z.infer<typeof KitOutOfDate>;

/**
 * The kit a sold-as line was resolved with (SPEC-kits "API"). `outOfDate`: the line's
 * `kitOutOfDate` is set.
 */
export const OrderLineKit = z.object({
  id: Id,
  name: z.string(),
  version: z.number().int(),
  outOfDate: z.boolean(),
});
export type OrderLineKit = z.infer<typeof OrderLineKit>;

/** Where a line sits in a kit (SPEC-kits "Model"): every order line DTO carries these. */
export const KitLineFields = {
  /** On a component line: its sold-as line. */
  soldAsId: Id.nullable(),
  /** On a sold-as line ("bought as a pack"): the kit that built its components. */
  kit: OrderLineKit.nullable(),
  resolution: KitResolution.nullable(),
  /** On a store line whose kit changed since it was resolved; null when it is up to date. */
  kitOutOfDate: KitOutOfDate.nullable(),
};

/**
 * Who added an inserted line (SPEC-inserts "Model"): the rule, by id and name, or the person who
 * added it by hand, with their reason.
 */
export const OrderLineInsert = z.object({
  ruleId: Id.nullable(),
  ruleName: z.string().nullable(),
  /** Null on a rule's insert (and once the person's account is gone). */
  insertedBy: z.object({ id: Id, name: z.string() }).nullable(),
  /** Why it was added by hand; null on a rule's insert. */
  reason: z.string().nullable(),
});
export type OrderLineInsert = z.infer<typeof OrderLineInsert>;

/** Every order line DTO carries this: null on a line the customer bought. */
export const InsertLineFields = {
  /** On an inserted line (never on its kit components, which nest under it). */
  insert: OrderLineInsert.nullable(),
};

export const OrderLine = z.object({
  id: Id,
  name: z.string(),
  sku: z.string().nullable(),
  imageUrl: z.string().nullable(),
  quantity: z.number().int(),
  /** Quantity minus voids that aren't undone. */
  activeQuantity: z.number().int(),
  /** The line's product is physical (a missing product counts as physical). */
  physical: z.boolean(),
  /** Worked on the floor (picked, packed, QA-verified); false for lines like Rush Order. */
  floor: z.boolean(),
  pickStatus: PickStatus,
  pickedQuantity: z.number().int(),
  substitutionNote: z.string().nullable(),
  /** Who picked the line and when (FR-WF-04); null until it's picked. */
  pickedBy: UserRef.nullable(),
  pickedAt: z.date().nullable(),
  /**
   * Who packed the line, one entry per person, from the live packages holding it (a split line can
   * have several), oldest first (#316).
   */
  packedBy: z.array(LineWorker),
  /** Who QA verified the line, one entry per person, before or after packing, oldest first (#316). */
  qaBy: z.array(LineWorker),
  /** What the floor needs to pick the right thing: size, pack, and options chosen at checkout. */
  attributes: z.array(LineAttribute),
  /** Notes on this line. */
  noteCount: z.number().int(),
  ...KitLineFields,
  ...InsertLineFields,
});
export type OrderLine = z.infer<typeof OrderLine>;

/** Where in the process something happened; stored on voids and quality issues, never typed by the actor. */
export const FulfillmentStage = z.enum([
  "INTAKE",
  "PICKING",
  "PACKING",
  "QA",
  "SHIPPING",
  "CUSTOMER",
]);
export type FulfillmentStage = z.infer<typeof FulfillmentStage>;

export const VoidResolution = z.enum(["HANDLED_MANUALLY", "REFUNDED", "LINE_EDITED"]);
export type VoidResolution = z.infer<typeof VoidResolution>;

/** A void as the order detail and the voids page show it, with its undone and resolved state. */
export const ItemVoidView = z.object({
  id: Id,
  orderId: Id,
  orderItemId: Id,
  lineName: z.string(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
  reason: z.string(),
  stage: FulfillmentStage,
  voidedBy: z.object({ name: z.string() }).nullable(),
  voidedAt: z.date(),
  undoneAt: z.date().nullable(),
  undoneBy: z.object({ name: z.string() }).nullable(),
  resolvedAt: z.date().nullable(),
  resolution: VoidResolution.nullable(),
  resolutionNotes: z.string().nullable(),
  resolvedBy: z.object({ name: z.string() }).nullable(),
});
export type ItemVoidView = z.infer<typeof ItemVoidView>;

export const QualityIssueType = z.enum([
  "WRONG_ITEM",
  "DAMAGED_ITEM",
  "MISSING_ITEM",
  "WRONG_QUANTITY",
  "PACKAGING_DAMAGE",
  "LABELING_ERROR",
  "WRONG_BOX_SIZE",
  "OTHER",
]);
export type QualityIssueType = z.infer<typeof QualityIssueType>;

export const QualityIssueStatus = z.enum(["OPEN", "RESOLVED", "DISMISSED"]);
export type QualityIssueStatus = z.infer<typeof QualityIssueStatus>;

/** A quality issue as the order detail's Exceptions panel shows it. */
export const QualityIssueView = z.object({
  id: Id,
  orderId: Id,
  orderItemId: Id.nullable(),
  /** Name of the line the issue is on, if any. */
  lineName: z.string().nullable(),
  packageId: Id.nullable(),
  packageNumber: z.number().int().nullable(),
  type: QualityIssueType,
  severity: QualityIssueSeverity,
  status: QualityIssueStatus,
  description: z.string(),
  discoveredStage: FulfillmentStage,
  originStage: FulfillmentStage.nullable(),
  customerReported: z.boolean(),
  reporterId: Id.nullable(),
  reporter: z.object({ name: z.string() }).nullable(),
  /** Inferred from the origin stage, or chosen by a person (`responsibleManual`). */
  responsible: z.object({ id: Id, name: z.string() }).nullable(),
  responsibleManual: z.boolean(),
  resolutionNotes: z.string().nullable(),
  resolvedAt: z.date().nullable(),
  createdAt: z.date(),
  /** Notes (photos, voice memos) on the issue. */
  noteCount: z.number().int(),
});
export type QualityIssueView = z.infer<typeof QualityIssueView>;

export const OrderPackageSummary = z.object({
  id: Id,
  number: z.number().int(),
  ...PackageMeasures.shape,
  units: z.number().int(),
  /** What is in it, per order line: a line split across boxes appears in each. */
  items: z.array(
    z.object({
      orderItemId: Id,
      name: z.string(),
      /** The line's product image, as on the pack screen. */
      imageUrl: z.string().nullable(),
      quantity: z.number().int(),
      /** The line's product needs a Lumexia lot (read live from the lot rules). */
      needsLot: z.boolean(),
      /** Its lots, the default first (SPEC-lumexia "Reads and UI"). */
      lots: z.array(LotDto),
    }),
  ),
  /** A label exists or may exist at the carrier. */
  liveLabel: z.boolean(),
  /**
   * The live label's price: the selected rate's quote, or the billed cost for a label bought before
   * quotes were kept. Null without a live label or when neither is known.
   */
  labelCost: z.object({ amountCents: z.number().int(), currency: z.string() }).nullable(),
  /** The live label's service; on every box it covers. Null without a live label. */
  labelService: z.string().nullable(),
  /** The package numbers the live label covers ("Boxes 1+2"); empty without a live label. */
  labelBoxes: z.array(z.number().int()),
  /** This box's tracking number on its live label; null without one. */
  trackingNumber: z.string().nullable(),
  /** Removed after a repack; kept for the label history. */
  discarded: z.boolean(),
  /** Notes on this package. */
  noteCount: z.number().int(),
});
export type OrderPackageSummary = z.infer<typeof OrderPackageSummary>;

const change = <T extends z.ZodType>(value: T) => z.object({ from: value, to: value });

const ChangedLine = z.object({
  wooLineItemId: z.number().int(),
  name: z.string(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
});

/**
 * What the store changed since Woolrus last took its version (old → new per field). `refunds` is
 * the refunded total in cents. `status` is never applied by Apply.
 */
export const ExternalChangeDiff = z.object({
  status: change(z.string()).optional(),
  shippingAddress: change(OrderAddress).optional(),
  billingAddress: change(OrderAddress).optional(),
  customerNote: change(z.string().nullable()).optional(),
  shippingMethod: change(z.string().nullable()).optional(),
  customer: change(z.object({ name: z.string(), email: z.string().nullable() })).optional(),
  refunds: change(z.number().int()).optional(),
  lines: z.object({
    added: z.array(ChangedLine),
    removed: z.array(ChangedLine),
    quantity: z.array(
      z.object({
        wooLineItemId: z.number().int(),
        name: z.string(),
        from: z.number().int(),
        to: z.number().int(),
      }),
    ),
  }),
});
export type ExternalChangeDiff = z.infer<typeof ExternalChangeDiff>;

/** A flagged store change. The store's raw data stays on the server. */
export const ExternalChange = z.object({ detectedAt: z.date(), diff: ExternalChangeDiff });
export type ExternalChange = z.infer<typeof ExternalChange>;

/** The push of Completed and notes back to WooCommerce (SPEC-shipping "WooCommerce push"). */
export const WooPushView = z.object({
  status: z.enum(["NOT_NEEDED", "PENDING", "SUCCEEDED", "FAILED"]),
  attempts: z.number().int(),
  /** A message key (errors.*). */
  error: z.string().nullable(),
  pushedAt: z.date().nullable(),
});
export type WooPushView = z.infer<typeof WooPushView>;

/** The order detail page: the order plus what's in it and what the caller may do. */
export const OrderView = OrderDetail.extend({
  externalChange: ExternalChange.nullable(),
  customerEmail: z.string().nullable(),
  customerNote: z.string().nullable(),
  shippingAddress: OrderAddress,
  billingAddress: OrderAddress,
  lines: z.array(OrderLine),
  packages: z.array(OrderPackageSummary),
  /** Every void on the order, newest first, including undone and resolved ones. */
  voids: z.array(ItemVoidView),
  /** Every quality issue on the order, open first, then newest. */
  issues: z.array(QualityIssueView),
  allowedActions: z.array(OrderAction),
  /** Store lines the caller may change the kit of (SPEC-kits "Per-order correction"); [] without kit.manage. */
  kitCorrectableLineIds: z.array(Id),
  /** Inserted lines the caller may remove, untouched (SPEC-inserts); [] without insert.manage. */
  removableInsertLineIds: z.array(Id),
  /** The caller may add an insert by hand: insert.manage, and the order is Pending (SPEC-inserts). */
  canAddInsert: z.boolean(),
  wooPush: WooPushView,
  /** Completed with no live label left: every label was voided or written off (SPEC-shipping A1). */
  labelsVoided: z.boolean(),
  zone: OrderZone,
  combined: OrderCombined,
});
export type OrderView = z.infer<typeof OrderView>;

export const ORDER_LIST_PAGE_MAX = 100;

export const OrderListSort = z.enum(["number", "orderedAt", "customer", "status", "priority"]);
export type OrderListSort = z.infer<typeof OrderListSort>;

export const OrderListInput = z.object({
  /** Order number prefix ("#" optional) or part of the customer's name. */
  search: z.string().trim().max(100).optional(),
  // A single status arrives over /api/v1 as a plain string.
  statuses: z
    .preprocess((v) => (typeof v === "string" ? [v] : v), z.array(WorkflowStatus).max(8))
    .optional(),
  /** Only orders in a live combined order (true), or only those that aren't (false). */
  combined: QueryBoolean.optional(),
  sort: OrderListSort.default("orderedAt"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(ORDER_LIST_PAGE_MAX).default(50),
});
export type OrderListInput = z.input<typeof OrderListInput>;

export const OrderListRow = z.object({
  id: Id,
  number: z.string(),
  customerName: z.string(),
  /** Customer details were anonymized: `customerName` is empty and the UI says so. */
  piiRedacted: z.boolean(),
  status: WorkflowStatus,
  priority: z.number().int(),
  orderedAt: z.date(),
  statusChangedAt: z.date(),
  externalChange: z.boolean(),
  /** Notes on the order, any target (FR-NOTE-05). */
  noteCount: z.number().int(),
  zone: z.object({ id: Id, name: z.string() }),
  /** Completed with no live label left: every label was voided or written off (SPEC-shipping A1). */
  labelsVoided: z.boolean(),
  combined: OrderCombined,
  /** For actions started from the list, e.g. picking orders to combine. */
  version: z.number().int(),
});
export type OrderListRow = z.infer<typeof OrderListRow>;

export const OrderListPage = z.object({
  rows: z.array(OrderListRow),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});
export type OrderListPage = z.infer<typeof OrderListPage>;

const tags = ["Orders"];

const move = (path: string, summary: string) =>
  base
    .route({ method: "POST", path: `/orders/{id}/${path}`, tags, summary })
    .input(OrderVersionInput)
    .output(OrderDetail);

const moveWithReason = (path: string, summary: string) =>
  base
    .route({ method: "POST", path: `/orders/{id}/${path}`, tags, summary })
    .input(OrderReasonInput)
    .output(OrderDetail);

export const orders = {
  queue: base
    .route({
      method: "GET",
      path: "/orders/queue/{stage}",
      tags,
      summary: "One stage's queue, most urgent first, keyset-paged",
    })
    .input(QueueInput)
    .output(QueuePage),
  counts: base
    .route({
      method: "GET",
      path: "/orders/counts",
      tags,
      summary: "Orders in each of a zone's queues, and those past their stage SLA",
    })
    .input(ZoneScopedInput)
    .output(QueueCounts),
  dailyActivity: base
    .route({
      method: "GET",
      path: "/orders/daily-activity",
      tags,
      summary: "Orders received and completed per day, for the dashboard",
    })
    .input(DailyActivityInput)
    .output(DailyActivity),
  list: base
    .route({
      method: "GET",
      path: "/orders",
      tags,
      summary: "All orders: search, status filter, sort, offset paging",
    })
    .input(OrderListInput)
    .output(OrderListPage),
  get: base
    .route({
      method: "GET",
      path: "/orders/{id}",
      tags,
      summary: "One order, with allowed actions",
    })
    .input(z.object({ id: Id }))
    .output(OrderView),
  activity: orderActivityRoute,
  invoice: base
    .route({
      method: "GET",
      path: "/orders/{id}/invoice",
      tags,
      summary: "The customer invoice for any order, from the stored store payload (invoice.print)",
    })
    .input(z.object({ id: Id }))
    .output(Invoice),

  beginPicking: move("begin-picking", "Begin picking a Pending order and claim it"),
  completePicking: move("complete-picking", "Finish picking; refused while lines are unpicked"),
  completePacking: base
    .route({
      method: "POST",
      path: "/orders/{id}/complete-packing",
      tags,
      summary:
        "Finish packing; refused until every unit is packed, and blocking checks need an approval",
    })
    .input(CompletePackingOrderInput)
    .output(OrderDetail),
  completeQa: base
    .route({
      method: "POST",
      path: "/orders/{id}/complete-qa",
      tags,
      summary: "Finish QA; refused until every package is verified and labeled",
    })
    .input(CompleteQaOrderInput)
    .output(OrderDetail),
  hold: moveWithReason("hold", "Put an order on hold"),
  resume: move("resume", "Resume a held order at the stage it was held from"),
  cancel: moveWithReason("cancel", "Cancel an order"),
  forceStatus: base
    .route({
      method: "POST",
      path: "/orders/{id}/force-status",
      tags,
      summary: "Move an order to any status, skipping gates (admin)",
    })
    .input(ForceStatusInput)
    .output(OrderDetail),
  moveZone: base
    .route({
      method: "POST",
      path: "/orders/{id}/move-zone",
      tags,
      summary: "Move an order to another zone, keeping its finished work (admin)",
    })
    .input(MoveZoneInput)
    .output(OrderDetail),

  externalChange: {
    apply: move(
      "external-change/apply",
      "Apply a change made in the store; refused if it would undo floor work (admin)",
    ),
    dismiss: base
      .route({
        method: "POST",
        path: "/orders/{id}/external-change/dismiss",
        tags,
        summary: "Dismiss a change made in the store, with a reason (admin)",
      })
      .input(DismissExternalChangeInput)
      .output(OrderDetail),
  },

  setLineKit: base
    .route({
      method: "POST",
      path: "/orders/{id}/lines/{lineId}/kit",
      tags,
      summary:
        "Change a store line's kit, or ship it as sold, with a reason; before it's worked (admin)",
    })
    .input(SetLineKitInput)
    .output(OrderDetail),
  resetLineKit: base
    .route({
      method: "POST",
      path: "/orders/{id}/lines/{lineId}/kit/reset",
      tags,
      summary: "Return a corrected store line to the kit rules; before it's worked (admin)",
    })
    .input(ResetLineKitInput)
    .output(OrderDetail),

  addInsert: base
    .route({
      method: "POST",
      path: "/orders/{id}/inserts",
      tags,
      summary:
        "Add a kit or product the customer didn't buy, at $0, with a reason; Pending only (admin)",
    })
    .input(AddInsertInput)
    .output(OrderDetail),
  removeInsert: base
    .route({
      method: "POST",
      path: "/orders/{id}/inserts/{lineId}/remove",
      tags,
      summary: "Remove an inserted line, with a reason; before it's worked (admin)",
    })
    .input(RemoveInsertInput)
    .output(OrderDetail),

  claim: move("claim", "Claim an order"),
  release: base
    .route({ method: "POST", path: "/orders/{id}/release", tags, summary: "Release a claim" })
    .input(z.object({ id: Id }))
    .output(OrderDetail),
  takeOver: base
    .route({
      method: "POST",
      path: "/orders/{id}/take-over",
      tags,
      summary: "Take over an order someone else has claimed",
    })
    .input(TakeOverInput)
    .output(OrderDetail),
  claimMany: base
    .route({
      method: "POST",
      path: "/orders/claim",
      tags,
      summary: "Claim several orders, all or nothing",
    })
    .input(ClaimManyInput)
    .output(z.array(OrderDetail)),
};
