import type { DimensionUnit, WeightUnit } from "../../units";
import type {
  WooOrder,
  WooOrderNote,
  WooProduct,
  WooRefund,
  WooShipmentTracking,
  WooVariation,
} from "./schemas";

export { type DimensionUnit, dimensionUnits, type WeightUnit, weightUnits } from "../../units";

export type {
  WooAddress,
  WooLineItem,
  WooMeta,
  WooOrder,
  WooOrderNote,
  WooProduct,
  WooRefund,
  WooShipmentTracking,
  WooVariation,
} from "./schemas";

/**
 * One order line (or shipping line, with quantity 0) of a refund, in cents: `refundCents` is the
 * amount without tax, `taxes` the tax per WooCommerce tax rate id.
 */
export type RefundLineInput = {
  id: number;
  quantity: number;
  refundCents: number;
  taxes: { id: number; cents: number }[];
};

/**
 * `POST /orders/{id}/refunds`. `apiRefund` asks the payment gateway to send the money back;
 * `restockItems` raises stock by each line's quantity (WooCommerce's own increase, which can't race a
 * sale). A 0 amount with `restockItems` is accepted (checked on the dev store, 2026-12-14).
 */
export type CreateRefundInput = {
  amountCents: number;
  reason: string;
  apiRefund: boolean;
  restockItems: boolean;
  lineItems: RefundLineInput[];
};

/**
 * One AST tracking item. A carrier AST knows goes by its name (`tracking_provider`); any other is a
 * custom provider, with the tracking link when there is one.
 */
export type ShipmentTrackingInput = {
  trackingNumber: string;
  /** `YYYY-MM-DD`. */
  dateShipped: string;
  provider: { name: string; custom: false } | { name: string; custom: true; link: string | null };
};

export type ListOrdersQuery = {
  status?: "processing";
  modifiedAfter?: Date;
  include?: number[];
  page: number;
};

/**
 * Everything sync needs from WooCommerce (REST v3). Every method throws `StoreError`. Sync
 * services take this as an argument: `createStoreAdapter` for the real store, the fake in tests.
 */
export interface StoreAdapter {
  /** Succeeds when the URL is a WooCommerce store and the keys can read orders. */
  ping(): Promise<void>;
  getUnits(): Promise<{ weight: WeightUnit; dimension: DimensionUnit }>;
  listOrders(q: ListOrdersQuery): Promise<{ orders: WooOrder[]; totalPages: number }>;
  /** null when the store has no such order. */
  getOrder(id: number): Promise<WooOrder | null>;
  /** By id with `include=`, in batches of 100. Ids the store doesn't have are just missing. */
  getProducts(ids: number[]): Promise<WooProduct[]>;
  listProducts(page: number): Promise<{ products: WooProduct[]; totalPages: number }>;
  /** Every variation of a variable product, all pages. */
  listVariations(productId: number): Promise<WooVariation[]>;
  /** Every note of the order, all pages. Throws `notFound` for an order the store doesn't have. */
  listOrderNotes(orderId: number): Promise<WooOrderNote[]>;
  /** One order note. A customer note is emailed by WooCommerce; the text goes as plain text. */
  addOrderNote(
    orderId: number,
    note: { note: string; customerNote: boolean },
  ): Promise<{ noteId: number }>;
  /** True when the store has AST's `wc-shipment-tracking/v3` route, false when it doesn't. */
  hasShipmentTracking(): Promise<boolean>;
  /** Every tracking item of the order. Throws `trackingUnavailable` without AST, `notFound` for an unknown order. */
  listShipmentTrackings(orderId: number): Promise<WooShipmentTracking[]>;
  /** One tracking item; AST keeps one per call, so the caller matches by number first. */
  addShipmentTracking(
    orderId: number,
    item: ShipmentTrackingInput,
  ): Promise<{ trackingId: string }>;
  /** Removes one tracking item from the order. An item that is already gone counts as removed. */
  deleteShipmentTracking(orderId: number, trackingId: string): Promise<void>;
  /** Every refund of the order, all pages, newest first. Throws `notFound` for an unknown order. */
  listRefunds(orderId: number): Promise<WooRefund[]>;
  /**
   * One refund. Never retried here: a lost response is found by its reason marker. A gateway that
   * declines, or an amount over what's left, is `rejected` (WooCommerce answers those with a 500).
   */
  createRefund(orderId: number, input: CreateRefundInput): Promise<WooRefund>;
  /** Sets the order Completed; WooCommerce treats a repeat as a no-op. */
  completeOrder(orderId: number): Promise<void>;
}
