import { z } from "zod";
import { base, Id } from "./base";
import { ExpectedVersion, Reason, WorkflowStatus } from "./orders";

// Combined orders (SPEC-combined-orders "API"): orders to the same address picked, packed and
// shipped as one, each still its own order in WooCommerce.

/** The most orders one combined order holds (SPEC-combined-orders, assumption 5). */
export const COMBINE_MAX_ORDERS = 10;

export const CombineOrdersInput = z.object({
  orders: z
    .array(z.object({ id: Id, expectedVersion: ExpectedVersion }))
    .min(2)
    .max(COMBINE_MAX_ORDERS, "errors.combine.tooMany")
    .refine((orders) => new Set(orders.map((o) => o.id)).size === orders.length, {
      message: "errors.field.invalid",
    }),
  reason: Reason,
});
export type CombineOrdersInput = z.infer<typeof CombineOrdersInput>;

/** A line of a member, as the combined order page lists it. */
export const CombinedOrderLine = z.object({
  id: Id,
  name: z.string(),
  sku: z.string().nullable(),
  imageUrl: z.string().nullable(),
  quantity: z.number().int(),
  /** Quantity minus voids that aren't undone. */
  activeQuantity: z.number().int(),
  /** False for lines nobody handles on the floor (Rush Order). */
  physical: z.boolean(),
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
});
export type CombinedOrderMember = z.infer<typeof CombinedOrderMember>;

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
});
export type CombinedOrderView = z.infer<typeof CombinedOrderView>;

const tags = ["Combined orders"];

export const combine = {
  combine: base
    .route({
      method: "POST",
      path: "/orders/combine",
      tags,
      summary: "Combine 2–10 Pending orders to the same address into one combined order (admin)",
    })
    .input(CombineOrdersInput)
    .output(CombinedOrderView),
  get: base
    .route({
      method: "GET",
      path: "/orders/combined/{groupId}",
      tags,
      summary: "One combined order: its members and their items",
    })
    .input(z.object({ groupId: Id }))
    .output(CombinedOrderView),
};
