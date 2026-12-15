import { z } from "zod";
import { base, Id, IdempotencyKey } from "./base";
import { RateError, ShippingProviderId } from "./carriers";
import { NoteContent } from "./notes";
import { LabelState } from "./qa";

// Returns (SPEC-returns): one RMA on one Completed order, from the admin agreeing to it until the
// money is back with the customer.

const tags = ["Returns"];

export const RETURN_REASON_MAX = 500;
export const PREPAID_REASON_MAX = 200;
/** More lines than any order has; core checks each against the order. */
export const RETURN_LINES_MAX = 200;

export const ReturnStatus = z.enum([
  "UNANNOUNCED",
  "APPROVED",
  "LABEL_SENT",
  "RECEIVED",
  "INSPECTED",
  "CLOSED",
  "REJECTED",
]);
export type ReturnStatus = z.infer<typeof ReturnStatus>;

export const ReturnItemCondition = z.enum(["UNOPENED", "OPENED", "DAMAGED", "NOT_RECEIVED"]);
export type ReturnItemCondition = z.infer<typeof ReturnItemCondition>;

/**
 * Quality issue types that are our mistake (SPEC-returns decision 1): a return started from one
 * pre-ticks **We pay return shipping**.
 */
export const OUR_FAULT_ISSUE_TYPES: ReadonlySet<string> = new Set([
  "WRONG_ITEM",
  "MISSING_ITEM",
  "DAMAGED_ITEM",
  "WRONG_QUANTITY",
]);

/** One order line and how many of its units come back. */
export const ReturnLineInput = z.object({
  orderItemId: Id,
  /** 1 to the line's returnable quantity; core checks the upper bound under the order lock. */
  quantity: z.number().int().min(1).max(10_000),
});
export type ReturnLineInput = z.infer<typeof ReturnLineInput>;

const returnFields = {
  lines: z.array(ReturnLineInput).min(1).max(RETURN_LINES_MAX),
  reason: z.string().trim().min(1).max(RETURN_REASON_MAX),
  /** We pay return shipping, so a prepaid return label may be bought (SPEC-returns decision 1). */
  prepaidLabel: z.boolean().default(false),
  /** Required when `prepaidLabel` is true; core checks it. */
  prepaidReason: z.string().trim().max(PREPAID_REASON_MAX).optional(),
};

export const StartReturnInput = z.object({
  orderId: Id,
  /** A customer-reported quality issue of this order the return starts from; it is linked. */
  issueId: Id.optional(),
  ...returnFields,
  idempotencyKey: IdempotencyKey,
});
export type StartReturnInput = z.input<typeof StartReturnInput>;

/** Replaces the lines, reason and prepaid choice of an `APPROVED` or `LABEL_SENT` return. */
export const UpdateReturnInput = z.object({ returnId: Id, ...returnFields });
export type UpdateReturnInput = z.input<typeof UpdateReturnInput>;

export const GetReturnInput = z.object({ returnId: Id });
export type GetReturnInput = z.infer<typeof GetReturnInput>;

export const OrderReturnsInput = z.object({ orderId: Id });
export type OrderReturnsInput = z.infer<typeof OrderReturnsInput>;

const Person = z.object({ name: z.string() }).nullable();

export const ReturnLineView = z.object({
  id: Id,
  orderItemId: Id,
  name: z.string(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
  condition: ReturnItemCondition.nullable(),
  restock: z.boolean(),
  lotCode: z.string().nullable(),
  /** The product needs a lot (SPEC-lumexia), so the receive screen asks for one. */
  lotTracked: z.boolean(),
  /** The lot the order's packages hold for this line, when they hold exactly one: the prefill. */
  packedLotCode: z.string().nullable(),
});
export type ReturnLineView = z.infer<typeof ReturnLineView>;

/** Prisma enum LabelStatus, as a return label's row shows it. */
export const ReturnLabelStatus = z.enum([
  "PURCHASING",
  "ACTIVE",
  "PURCHASE_FAILED",
  "VOID_REQUESTED",
  "VOIDED",
  "VOID_REJECTED",
  "WRITTEN_OFF",
]);
export type ReturnLabelStatus = z.infer<typeof ReturnLabelStatus>;

/** A prepaid return label bought (or being bought) for the return. */
export const ReturnLabelView = z.object({
  id: Id,
  status: ReturnLabelStatus,
  provider: ShippingProviderId,
  carrierCode: z.string(),
  serviceCode: z.string(),
  trackingNumber: z.string().nullable(),
  costCents: z.number().int().nullable(),
  currency: z.string(),
  purchasedAt: z.date().nullable(),
  /** Its PDF is stored: `GET /api/return-labels/{id}` serves it to `return.manage`. */
  downloadable: z.boolean(),
  /** A message key (`errors.*`) when the purchase failed or its outcome is unknown. */
  error: z.string().nullable(),
});
export type ReturnLabelView = z.infer<typeof ReturnLabelView>;

/** The parcel a return label starts from: the order's first package's box and weight. */
export const ReturnParcelDefault = z.object({
  boxId: Id.nullable(),
  weightOz: z.number().nullable(),
});
export type ReturnParcelDefault = z.infer<typeof ReturnParcelDefault>;

/** Prisma enum ReturnRefundStatus. */
export const ReturnRefundStatus = z.enum(["PENDING", "SUCCEEDED", "FAILED"]);
export type ReturnRefundStatus = z.infer<typeof ReturnRefundStatus>;

/** One WooCommerce refund call for the return (at most two per refund: with and without restock). */
export const ReturnRefundView = z.object({
  id: Id,
  seq: z.number().int(),
  restockItems: z.boolean(),
  /** Everything this call refunds, shipping and tax included. */
  amountCents: z.number().int(),
  shippingCents: z.number().int(),
  status: ReturnRefundStatus,
  wooRefundId: z.number().int().nullable(),
  /** The message key of a failed call. */
  error: z.string().nullable(),
  createdAt: z.date(),
});
export type ReturnRefundView = z.infer<typeof ReturnRefundView>;

export const ReturnView = z.object({
  id: Id,
  orderId: Id,
  orderNumber: z.string(),
  customerName: z.string(),
  rmaNumber: z.string(),
  status: ReturnStatus,
  reason: z.string(),
  prepaidLabel: z.boolean(),
  prepaidReason: z.string().nullable(),
  /** The customer-reported quality issue the return was started from, if any. */
  qualityIssueId: Id.nullable(),
  createdBy: Person,
  createdAt: z.date(),
  receivedAt: z.date().nullable(),
  receivedBy: Person,
  closedAt: z.date().nullable(),
  /** Why it was cancelled, rejected or closed without refund. */
  closedReason: z.string().nullable(),
  /** One row per order line, or several when its units came back in different conditions. */
  lines: z.array(ReturnLineView),
  /** Oldest first. */
  labels: z.array(ReturnLabelView),
  /** Null when the order has no package. */
  parcelDefault: ReturnParcelDefault.nullable(),
  /** The WooCommerce refund calls, in order (`seq`). */
  refunds: z.array(ReturnRefundView),
});
export type ReturnView = z.infer<typeof ReturnView>;

/** A return as the order's Returns panel lists it. */
export const ReturnSummary = z.object({
  id: Id,
  rmaNumber: z.string(),
  status: ReturnStatus,
  prepaidLabel: z.boolean(),
  /** Units on the return, all lines together. */
  units: z.number().int(),
  createdAt: z.date(),
});
export type ReturnSummary = z.infer<typeof ReturnSummary>;

/** A store line of the order and how much of it is or can be returned. */
export const ReturnableLine = z.object({
  orderItemId: Id,
  name: z.string(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
  /** Units on this order's returns that weren't cancelled. */
  returnedQuantity: z.number().int(),
  /** Quantity minus voided units and units on returns that weren't cancelled; 0 or more. */
  returnableQuantity: z.number().int(),
  /** The product needs a lot (SPEC-lumexia), so receiving it unannounced asks for one. */
  lotTracked: z.boolean(),
  /** The lot the order's packages hold for this line, when they hold exactly one: the prefill. */
  packedLotCode: z.string().nullable(),
});
export type ReturnableLine = z.infer<typeof ReturnableLine>;

export const OrderReturns = z.object({
  orderNumber: z.string(),
  customerName: z.string(),
  /** Newest first. */
  returns: z.array(ReturnSummary),
  /** Store lines only: kit components and inserted lines can't be returned on their own. */
  lines: z.array(ReturnableLine),
  /** Only a Completed order takes a new return. */
  canStart: z.boolean(),
});
export type OrderReturns = z.infer<typeof OrderReturns>;

/** Heavier than any parcel a customer sends back (150 lb). */
export const RETURN_PARCEL_MAX_OZ = 2400;

/** One parcel, from the customer to the warehouse. */
export const ReturnRatesInput = z.object({
  returnId: Id,
  boxId: Id,
  weightOz: z.number().positive().max(RETURN_PARCEL_MAX_OZ),
});
export type ReturnRatesInput = z.infer<typeof ReturnRatesInput>;

/** A quote for a return label; its id is the logged quote's, which the purchase buys from. */
export const ReturnRate = z.object({
  id: Id,
  provider: ShippingProviderId,
  carrierCode: z.string(),
  serviceCode: z.string(),
  serviceName: z.string(),
  amountCents: z.number().int(),
  currency: z.string(),
  deliveryDays: z.number().int().nullable(),
  /** The cheapest quote: the default choice (SPEC-returns open question 3). */
  cheapest: z.boolean(),
});
export type ReturnRate = z.infer<typeof ReturnRate>;

export const ReturnRates = z.object({
  /** Cheapest first. */
  rates: z.array(ReturnRate),
  /** Providers that failed to quote. */
  errors: z.array(RateError),
});
export type ReturnRates = z.infer<typeof ReturnRates>;

export const BuyReturnLabelInput = z.object({
  returnId: Id,
  /** A `ReturnRate.id` from this return's rates. */
  rateId: Id,
  idempotencyKey: IdempotencyKey,
});
export type BuyReturnLabelInput = z.infer<typeof BuyReturnLabelInput>;

/** Voids one of the return's labels at its provider; the row is kept. */
export const VoidReturnLabelInput = z.object({
  returnId: Id,
  labelId: Id,
  reason: z.string().trim().min(1).max(RETURN_REASON_MAX),
});
export type VoidReturnLabelInput = z.infer<typeof VoidReturnLabelInput>;

/**
 * Releases a return label whose purchase nobody could confirm: the reason says what was checked
 * at the provider (audited).
 */
export const MarkReturnLabelNotBoughtInput = VoidReturnLabelInput;
export type MarkReturnLabelNotBoughtInput = z.infer<typeof MarkReturnLabelNotBoughtInput>;

/**
 * Cancels a return whose parcel never came (`APPROVED`, `LABEL_SENT`; its live label is voided
 * first), or refuses an inspected one.
 */
export const RejectReturnInput = z.object({
  returnId: Id,
  reason: z.string().trim().min(1).max(RETURN_REASON_MAX),
});
export type RejectReturnInput = z.infer<typeof RejectReturnInput>;

/** Closes an inspected return without a refund; its restock lines still go back to stock. */
export const CloseReturnInput = z.object({
  returnId: Id,
  reason: z.string().trim().min(1).max(RETURN_REASON_MAX),
});
export type CloseReturnInput = z.infer<typeof CloseReturnInput>;
/** The Returns page's tabs (SPEC-returns "Reads"). Receivers see `expected` and `inspect` only. */
export const ReturnListTab = z.enum(["expected", "inspect", "refund", "closed"]);
export type ReturnListTab = z.infer<typeof ReturnListTab>;

/** How far back the Closed tab reaches. */
export const RETURNS_CLOSED_DAYS = 90;

export const ReturnListInput = z.object({
  tab: ReturnListTab.default("expected"),
  /** RMA number, order-number prefix or part of the customer's name. */
  search: z.string().trim().max(100).optional(),
  cursor: z.string().max(500).optional(),
  // Coerced: over /api/v1 it arrives as a query string.
  limit: z.coerce.number<number>().int().min(1).max(100).default(50),
});
export type ReturnListInput = z.input<typeof ReturnListInput>;

/** A return as the Returns page lists it. */
export const ReturnListRow = z.object({
  id: Id,
  rmaNumber: z.string(),
  status: ReturnStatus,
  orderId: Id,
  orderNumber: z.string(),
  customerName: z.string(),
  /** Each line's name and units, in line order. */
  lines: z.array(z.object({ name: z.string(), quantity: z.number().int() })),
  /** We pay return shipping; otherwise the customer does. */
  prepaidLabel: z.boolean(),
  createdAt: z.date(),
  closedAt: z.date().nullable(),
  /** The newest return label's state; null when none was bought. */
  labelState: LabelState.nullable(),
  /** A WooCommerce refund call for this return failed and waits for a retry. */
  refundFailed: z.boolean(),
});
export type ReturnListRow = z.infer<typeof ReturnListRow>;

export const ReturnListPage = z.object({
  rows: z.array(ReturnListRow),
  nextCursor: z.string().nullable(),
});
export type ReturnListPage = z.infer<typeof ReturnListPage>;

/**
 * An RMA number, with or without its `R`, in any case (SPEC-returns "RMA number"); otherwise an
 * order number, customer name, email or a label's tracking number.
 */
export const FindReturnInput = z.object({ q: z.string().trim().min(1).max(100) });
export type FindReturnInput = z.infer<typeof FindReturnInput>;

export const FoundReturn = z.object({
  id: Id,
  rmaNumber: z.string(),
  status: ReturnStatus,
  orderNumber: z.string(),
  customerName: z.string(),
});
export type FoundReturn = z.infer<typeof FoundReturn>;

/** A Completed order a parcel without an RMA number may have come from. */
export const FoundOrder = z.object({
  id: Id,
  number: z.string(),
  customerName: z.string(),
  customerEmail: z.string().nullable(),
  completedAt: z.date().nullable(),
});
export type FoundOrder = z.infer<typeof FoundOrder>;

/** At most this many orders match a lookup. */
export const RETURN_ORDER_MATCHES = 10;

export const ReturnFindResult = z.object({
  /** The return the query names by its RMA number; null when there is none. */
  return: FoundReturn.nullable(),
  /**
   * With no return found: Completed orders whose number, customer name, email or a label's
   * tracking number match, newest first, at most `RETURN_ORDER_MATCHES`.
   */
  orders: z.array(FoundOrder),
});
export type ReturnFindResult = z.infer<typeof ReturnFindResult>;

/** Statuses a parcel can be received or inspected in. */
export const RECEIVABLE_RETURN_STATUSES: readonly ReturnStatus[] = [
  "APPROVED",
  "LABEL_SENT",
  "RECEIVED",
];

export const RETURN_LOT_MAX = 100;

/** `UNOPENED` units go back to stock unless the receiver says otherwise; the rest don't. */
export const defaultRestock = (condition: ReturnItemCondition | null) => condition === "UNOPENED";

/**
 * One row of the inspected return: some units of an order line in one condition. A line whose
 * units differ is sent as several rows; an order line's rows always add up to its units on the
 * return.
 */
export const ReceiveLineInput = z.object({
  orderItemId: Id,
  quantity: z.number().int().min(1).max(10_000),
  /** Null until the units are looked at; `done` needs every one. */
  condition: ReturnItemCondition.nullable(),
  /** Defaults from the condition (`defaultRestock`); never true for `NOT_RECEIVED`. */
  restock: z.boolean().optional(),
  /** Typed or scanned; not checked against Lumexia. Blank clears it. */
  lotCode: z.string().trim().max(RETURN_LOT_MAX).optional(),
});
export type ReceiveLineInput = z.input<typeof ReceiveLineInput>;

export const ReceiveReturnInput = z.object({
  returnId: Id,
  lines: z.array(ReceiveLineInput).min(1).max(RETURN_LINES_MAX),
  /** Inspection is finished: the return goes to `INSPECTED`. Otherwise it is `RECEIVED`. */
  done: z.boolean().default(false),
  idempotencyKey: IdempotencyKey,
});
export type ReceiveReturnInput = z.input<typeof ReceiveReturnInput>;

/** Statuses a return is refunded from: it has been inspected (SPEC-returns "Refund and restock"). */
export const REFUNDABLE_RETURN_STATUSES: readonly ReturnStatus[] = ["INSPECTED", "UNANNOUNCED"];

/**
 * Statuses a return is refunded from without its parcel: it hasn't come (SPEC-returns
 * `refundWithoutReturn`).
 */
export const WITHOUT_RETURN_STATUSES: readonly ReturnStatus[] = ["APPROVED", "LABEL_SENT"];

/** `withoutReturn` proposes full line amounts, for a refund without the parcel. */
export const RefundProposalKind = z.enum(["refund", "withoutReturn"]);
export type RefundProposalKind = z.infer<typeof RefundProposalKind>;

export const RefundProposalInput = z.object({
  returnId: Id,
  kind: RefundProposalKind.optional(),
});
export type RefundProposalInput = z.infer<typeof RefundProposalInput>;

/** One return line's proposed refund: the price paid for its units, with their tax. */
export const RefundProposalLine = z.object({
  returnItemId: Id,
  name: z.string(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
  condition: ReturnItemCondition.nullable(),
  restock: z.boolean(),
  /** The most this line can refund; 0 for units that didn't come back. */
  proposedCents: z.number().int(),
});
export type RefundProposalLine = z.infer<typeof RefundProposalLine>;

export const RefundProposal = z.object({
  returnId: Id,
  currency: z.string(),
  lines: z.array(RefundProposalLine),
  /** The order's shipping with its tax: the most shipping can refund (it proposes 0). */
  shippingMaxCents: z.number().int(),
  /** What WooCommerce still allows to refund on the order, less refunds Woolrus has under way. */
  refundableCents: z.number().int(),
});
export type RefundProposal = z.infer<typeof RefundProposal>;

/** Cents, 0 up to a million dollars; core checks each against its proposal. */
const RefundCents = z.number().int().min(0).max(100_000_000);

export const RefundLineInput = z.object({ returnItemId: Id, amountCents: RefundCents });
export type RefundLineInput = z.infer<typeof RefundLineInput>;

/**
 * Refunds an inspected return through WooCommerce, restocking its restock lines in the same call.
 * Every line of the return is named once, at or below its proposal.
 */
export const RefundReturnInput = z.object({
  returnId: Id,
  lines: z.array(RefundLineInput).min(1).max(RETURN_LINES_MAX),
  shippingCents: RefundCents.default(0),
  /** Sent to WooCommerce as the refund's reason (the customer may see it). */
  reason: z.string().trim().min(1).max(RETURN_REASON_MAX),
  idempotencyKey: IdempotencyKey,
});
export type RefundReturnInput = z.input<typeof RefundReturnInput>;

/** Sends a FAILED WooCommerce refund call again, as it was (same amount, lines and marker). */
export const RetryRefundInput = z.object({ returnId: Id, refundId: Id });
export type RetryRefundInput = z.infer<typeof RetryRefundInput>;

/**
 * Refunds a return whose parcel isn't coming back, in one WooCommerce call without restock. Every
 * line of the return is named once, at or below its full price paid.
 */
export const RefundWithoutReturnInput = RefundReturnInput;
export type RefundWithoutReturnInput = z.input<typeof RefundWithoutReturnInput>;

/** One row of a parcel that came without an RMA number: units of an order line, looked at. */
export const UnannouncedLineInput = ReceiveLineInput.extend({ condition: ReturnItemCondition });
export type UnannouncedLineInput = z.input<typeof UnannouncedLineInput>;

/**
 * Creates an `UNANNOUNCED` return on a Completed order from what the parcel held. A line may be
 * sent as several rows when its units differ.
 */
export const ReceiveUnannouncedInput = z.object({
  orderId: Id,
  lines: z.array(UnannouncedLineInput).min(1).max(RETURN_LINES_MAX),
  /** An internal note on the new return. */
  note: NoteContent.optional(),
  idempotencyKey: IdempotencyKey,
});
export type ReceiveUnannouncedInput = z.input<typeof ReceiveUnannouncedInput>;

export const returns = {
  start: base
    .route({
      method: "POST",
      path: "/returns",
      tags,
      summary: "Open a return on a Completed order and give it an RMA number",
    })
    .input(StartReturnInput)
    .output(ReturnView),
  update: base
    .route({
      method: "PATCH",
      path: "/returns/{returnId}",
      tags,
      summary: "Change a return's lines, reason and who pays shipping, before the parcel comes",
    })
    .input(UpdateReturnInput)
    .output(ReturnView),
  list: base
    .route({
      method: "GET",
      path: "/returns",
      tags,
      summary: "Returns on one tab of the Returns page",
    })
    .input(ReturnListInput)
    .output(ReturnListPage),
  get: base
    .route({ method: "GET", path: "/returns/{returnId}", tags, summary: "One return" })
    .input(GetReturnInput)
    .output(ReturnView),
  rates: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/rates",
      tags,
      summary: "Quote a prepaid return label from the customer to the warehouse",
    })
    .input(ReturnRatesInput)
    .output(ReturnRates),
  buyLabel: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/label",
      tags,
      summary: "Buy a prepaid return label from one of the return's quotes",
    })
    .input(BuyReturnLabelInput)
    .output(ReturnView),
  voidLabel: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/label/{labelId}/void",
      tags,
      summary: "Void a return label at its provider (kept as VOIDED, or VOID_REJECTED if refused)",
    })
    .input(VoidReturnLabelInput)
    .output(ReturnView),
  markLabelNotBought: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/label/{labelId}/not-bought",
      tags,
      summary:
        "Release a return label whose purchase nobody could confirm, so another can be bought",
    })
    .input(MarkReturnLabelNotBoughtInput)
    .output(ReturnView),
  reject: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/reject",
      tags,
      summary:
        "Cancel a return whose parcel never came (voiding its label first), or refuse an inspected one",
    })
    .input(RejectReturnInput)
    .output(ReturnView),
  close: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/close",
      tags,
      summary: "Close an inspected return without a refund; its restock lines go back to stock",
    })
    .input(CloseReturnInput)
    .output(ReturnView),
  find: base
    .route({
      method: "GET",
      path: "/returns/find",
      tags,
      summary:
        "Find a return by its RMA number, or Completed orders by number, customer, email or tracking",
    })
    .input(FindReturnInput)
    .output(ReturnFindResult),
  receive: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/receive",
      tags,
      summary: "Log a returned parcel and record each unit's condition, restock and lot",
    })
    .input(ReceiveReturnInput)
    .output(ReturnView),
  refundProposal: base
    .route({
      method: "GET",
      path: "/returns/{returnId}/refund-proposal",
      tags,
      summary: "The amounts a refund of this return proposes, and the most it can refund",
    })
    .input(RefundProposalInput)
    .output(RefundProposal),
  refund: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/refund",
      tags,
      summary: "Refund the return through WooCommerce, restocking its restock lines",
    })
    .input(RefundReturnInput)
    .output(ReturnView),
  retryRefund: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/refunds/{refundId}/retry",
      tags,
      summary: "Send a failed WooCommerce refund call again",
    })
    .input(RetryRefundInput)
    .output(ReturnView),
  refundWithoutReturn: base
    .route({
      method: "POST",
      path: "/returns/{returnId}/refund-without-return",
      tags,
      summary:
        "Refund the return without its parcel: void its live label, mark every line Not received",
    })
    .input(RefundWithoutReturnInput)
    .output(ReturnView),
  receiveUnannounced: base
    .route({
      method: "POST",
      path: "/returns/unannounced",
      tags,
      summary: "Receive a parcel that came without an RMA number: a new, inspected return",
    })
    .input(ReceiveUnannouncedInput)
    .output(ReturnView),
  forOrder: base
    .route({
      method: "GET",
      path: "/orders/{orderId}/returns",
      tags,
      summary: "An order's returns, and how much of each line is returned or returnable",
    })
    .input(OrderReturnsInput)
    .output(OrderReturns),
};
