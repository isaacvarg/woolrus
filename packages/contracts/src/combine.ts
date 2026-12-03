import { z } from "zod";
import { base, Id } from "./base";
import { ActivityEntry, ActivityParts } from "./order-activity";
import {
  ExpectedVersion,
  InsertLineFields,
  KitLineFields,
  OrderAction,
  Reason,
  WooPushView,
  WorkflowStatus,
} from "./orders";
import { LabelState } from "./qa";

// Combined orders (SPEC-combined-orders "API"): orders to the same address picked, packed and
// shipped as one, each still its own order in WooCommerce.

/** The most orders one combined order holds (SPEC-combined-orders, assumption 5). */
export const COMBINE_MAX_ORDERS = 10;

export const CombineOrdersInput = z
  .object({
    orders: z
      .array(z.object({ id: Id, expectedVersion: ExpectedVersion }))
      .min(1)
      .max(COMBINE_MAX_ORDERS, "errors.combine.tooMany")
      .refine((orders) => new Set(orders.map((o) => o.id)).size === orders.length, {
        message: "errors.field.invalid",
      }),
    /** Add `orders` to this live combined order rather than forming a new one. */
    group: z.object({ id: Id, expectedVersion: ExpectedVersion }).optional(),
    reason: Reason,
  })
  // A new combined order needs two orders; one is enough to add to a group.
  .refine((input) => input.group !== undefined || input.orders.length >= 2, {
    path: ["orders"],
    message: "errors.field.invalid",
  });
export type CombineOrdersInput = z.infer<typeof CombineOrdersInput>;

/** Split one order out of a combined order; `expectedVersion` is the group's. */
export const SplitOrderInput = z.object({
  groupId: Id,
  orderId: Id,
  expectedVersion: ExpectedVersion,
  reason: Reason,
});
export type SplitOrderInput = z.infer<typeof SplitOrderInput>;

/** Split every order out: the combined order dissolves. */
export const SplitGroupInput = z.object({
  groupId: Id,
  expectedVersion: ExpectedVersion,
  reason: Reason,
});
export type SplitGroupInput = z.infer<typeof SplitGroupInput>;

/** A line of a member, as the combined order page lists it. */
export const CombinedOrderLine = z.object({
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
  ...KitLineFields,
  ...InsertLineFields,
});
export type CombinedOrderLine = z.infer<typeof CombinedOrderLine>;

export const CombinedOrderMember = z.object({
  id: Id,
  number: z.string(),
  customerName: z.string(),
  /** Customer details were anonymized: `customerName` is empty and the UI says so. */
  piiRedacted: z.boolean(),
  status: WorkflowStatus,
  orderedAt: z.date(),
  /** Active units of physical lines, as the queues count them. */
  itemCount: z.number().int(),
  version: z.number().int(),
  lines: z.array(CombinedOrderLine),
  /** Its open quality issues, and whether one is Critical (that blocks the whole group). */
  issues: z.object({ open: z.number().int(), critical: z.boolean() }),
  /** Each member is pushed to WooCommerce on its own (SPEC-combined-orders "Shipping and Woo push"). */
  wooPush: WooPushView,
});
export type CombinedOrderMember = z.infer<typeof CombinedOrderMember>;

/**
 * A package the lead owns and every member's units share, with its live label (or its latest one),
 * read-only on the combined order page and a member's Shipping tab.
 */
export const CombinedPackage = z.object({
  id: Id,
  number: z.number().int(),
  boxName: z.string().nullable(),
  /** Each line's units in the package, with the number of the order the line is on. */
  items: z.array(
    z.object({
      orderItemId: Id,
      name: z.string(),
      quantity: z.number().int(),
      orderNumber: z.string(),
    }),
  ),
  label: z
    .object({
      id: Id,
      status: LabelState,
      carrierCode: z.string(),
      trackingNumber: z.string().nullable(),
    })
    .nullable(),
});
export type CombinedPackage = z.infer<typeof CombinedPackage>;

/** A history entry of one member, tagged with that member's order. */
export const CombinedActivityEntry = ActivityEntry.extend({
  order: z.object({ id: Id, number: z.string() }),
});
export type CombinedActivityEntry = z.infer<typeof CombinedActivityEntry>;

/**
 * Every member's history merged, newest first (SPEC-combined-orders "UI"). Only the timeline parts
 * of the activity view: stage time and people stay on each order's own History tab.
 */
export const CombinedHistory = z.object({
  /** The parts this viewer may see, as on an order's History tab. */
  visible: ActivityParts,
  /** Absent when the viewer may not see the timeline. */
  entries: z.array(CombinedActivityEntry).optional(),
  /** A member's history stopped at its row cap; older activity is left out. */
  truncated: z.boolean(),
});
export type CombinedHistory = z.infer<typeof CombinedHistory>;

/** The combined order page: its members, the lead first, then by order date. */
export const CombinedOrderView = z.object({
  id: Id,
  leadOrderId: Id,
  createdAt: z.date(),
  createdBy: z.object({ name: z.string() }).nullable(),
  /** Set once fewer than two members were left; its page is then read-only. */
  dissolvedAt: z.date().nullable(),
  version: z.number().int(),
  members: z.array(CombinedOrderMember),
  /** The lead's packages, shared by every member (SPEC-combined-orders, decision 1). */
  packages: z.array(CombinedPackage),
  /** The group's status: the lead's, which every member shares while the group is live. */
  status: WorkflowStatus,
  heldFromStatus: WorkflowStatus.nullable(),
  holdReason: z.string().nullable(),
  /**
   * What the caller may do to the whole group, through the lead (hold, resume), as an order's
   * `allowedActions` lists it. Empty once dissolved.
   */
  allowedActions: z.array(OrderAction),
  /** Present on `combine.get`; the combine and split results leave it out. */
  history: CombinedHistory.optional(),
});
export type CombinedOrderView = z.infer<typeof CombinedOrderView>;

/**
 * Why an Admin should look twice before combining (SPEC-combined-orders "Address key and
 * suggestions"): the orders chose different shipping methods, came from different customer emails, or
 * one is past Pending (combining sends it back).
 */
export const CombineWarning = z.enum(["shippingMethod", "customerEmail", "pastPending"]);
export type CombineWarning = z.infer<typeof CombineWarning>;

export const CombineSuggestionOrder = z.object({
  id: Id,
  number: z.string(),
  customerName: z.string(),
  piiRedacted: z.boolean(),
  status: WorkflowStatus,
  orderedAt: z.date(),
  /** Active units of physical lines, as the queues count them. */
  itemCount: z.number().int(),
  shippingMethod: z.string().nullable(),
  version: z.number().int(),
  /** Already in the suggestion's combined order. */
  inGroup: z.boolean(),
});
export type CombineSuggestionOrder = z.infer<typeof CombineSuggestionOrder>;

/**
 * Orders that could ship together: the same address key, in one non-freight zone. With `group` it is
 * "Add to #lead" (the Pending orders join that combined order); without, "Combine" (a new one).
 */
export const CombineSuggestion = z.object({
  group: z.object({ id: Id, version: z.number().int(), leadNumber: z.string() }).nullable(),
  /** The group's members first (lead first), then the others by order date. */
  orders: z.array(CombineSuggestionOrder).min(2),
  warnings: z.array(CombineWarning),
});
export type CombineSuggestion = z.infer<typeof CombineSuggestion>;

export const CombineDismissInput = z.object({
  orderIds: z
    .array(Id)
    .min(2)
    .max(COMBINE_MAX_ORDERS * 2)
    .refine((ids) => new Set(ids).size === ids.length, { message: "errors.field.invalid" }),
});
export type CombineDismissInput = z.infer<typeof CombineDismissInput>;

const tags = ["Combined orders"];

export const combine = {
  combine: base
    .route({
      method: "POST",
      path: "/orders/combine",
      tags,
      summary:
        "Combine 2–10 orders to the same address into one combined order, or add orders to one, before a label is bought (admin)",
    })
    .input(CombineOrdersInput)
    .output(CombinedOrderView),
  split: base
    .route({
      method: "POST",
      path: "/orders/combined/{groupId}/split",
      tags,
      summary: "Split one order out of a combined order, before a label is bought (admin)",
    })
    .input(SplitOrderInput)
    .output(CombinedOrderView),
  splitAll: base
    .route({
      method: "POST",
      path: "/orders/combined/{groupId}/split-all",
      tags,
      summary: "Split every order out of a combined order, dissolving it (admin)",
    })
    .input(SplitGroupInput)
    .output(CombinedOrderView),
  suggestions: base
    .route({
      method: "GET",
      path: "/orders/combine/suggestions",
      tags,
      summary: "Open orders that could be combined: same address, same zone (admin)",
    })
    .output(z.array(CombineSuggestion)),
  dismiss: base
    .route({
      method: "POST",
      path: "/orders/combine/dismiss",
      tags,
      summary: "Hide a combine suggestion until another matching order joins it (admin)",
    })
    .input(CombineDismissInput)
    .output(z.object({ ok: z.literal(true) })),
  get: base
    .route({
      method: "GET",
      path: "/orders/combined/{groupId}",
      tags,
      summary:
        "One combined order: its members with their items, issues and Woo push, and their merged history",
    })
    .input(z.object({ groupId: Id }))
    .output(CombinedOrderView),
};
