import { toCents } from "../../units";
import type {
  CreateRefundInput,
  DimensionUnit,
  ListOrdersQuery,
  ShipmentTrackingInput,
  StoreAdapter,
  WeightUnit,
} from "./adapter";
import { StoreError } from "./errors";
import {
  parseOrder,
  parseOrderNote,
  parseProduct,
  parseRefund,
  parseShipmentTracking,
  parseVariation,
  type WooOrder,
  type WooProduct,
  type WooRefund,
  type WooVariation,
} from "./schemas";

// In-memory WooCommerce for core tests. It keeps raw REST JSON (snake_case, as the store sends it)
// and answers through the same schemas as the HTTP adapter, with the same paging (100 per page,
// newest first, at least one page). Every change moves its clock one second forward and stamps
// `date_modified_gmt`, so `modifiedAfter` behaves like the real store's.

type Json = Record<string, unknown>;

/** A line item. `id` keeps an existing line on edit; `product: 0` is a product deleted in the store. */
export type FakeLineInput = {
  id?: number;
  product?: number;
  variation?: number;
  quantity?: number;
  price?: string;
  name?: string;
  sku?: string;
} & Json;

/** Any raw order field (`customer_note`, `shipping`, `shipping_lines`…), plus `lines`. */
export type FakeOrderInput = { status?: string; lines?: FakeLineInput[] } & Json;

export type FakeProductInput = { variations?: Json[] } & Json;

type Method = Exclude<keyof StoreAdapter, symbol>;

const PER_PAGE = 100;
const START = new Date("2026-10-01T12:00:00Z");

/** WooCommerce's own payment gateways that can't refund through the API. */
const OFFLINE_GATEWAYS = new Set(["cod", "bacs", "cheque"]);

export class FakeStoreAdapter implements StoreAdapter {
  readonly calls: { method: Method; args: unknown[] }[] = [];
  units: { weight: WeightUnit; dimension: DimensionUnit };

  #clock = START.getTime();
  #nextId = 1000;
  #nextLineId = 1;
  #orders = new Map<number, Json>();
  #products = new Map<number, Json>();
  #variations = new Map<number, Json[]>();
  #notes = new Map<number, Json[]>();
  #trackings = new Map<number, Json[]>();
  #refunds = new Map<number, Json[]>();
  #loseNextRefund: StoreError | null = null;
  #astInstalled = true;
  #loseNextTracking: StoreError | null = null;
  #failures: { method: Method; error: StoreError }[] = [];
  #defaultProductId: number | null = null;
  #loseNextNote: StoreError | null = null;

  constructor(options: { units?: { weight: WeightUnit; dimension: DimensionUnit } } = {}) {
    this.units = options.units ?? { weight: "lbs", dimension: "in" };
  }

  /** The store's clock: the timestamp the last change was stamped with. */
  now(): Date {
    return new Date(this.#clock);
  }

  /** Makes the next `times` calls of `method` throw `error`. */
  failNext(method: Method, error: StoreError, times = 1): void {
    for (let i = 0; i < times; i++) this.#failures.push({ method, error });
  }

  // ---- Store-side changes --------------------------------------------------------------------

  /** A `processing` order with one line of a default product unless `lines` says otherwise. */
  addOrder(input: FakeOrderInput = {}): WooOrder {
    const { lines = [{}], ...fields } = input;
    const id = this.#nextId++;
    const at = this.#tick();
    const customer = {
      first_name: "Test",
      last_name: "Customer",
      company: "",
      address_1: "1 Main St",
      address_2: "",
      city: "Austin",
      state: "TX",
      postcode: "78701",
      country: "US",
      phone: "",
    };
    const order: Json = {
      id,
      number: String(id),
      status: "processing",
      currency: "USD",
      customer_note: "",
      payment_method_title: "Credit card",
      date_created_gmt: at,
      billing: { ...customer, email: "customer@example.test" },
      shipping: customer,
      shipping_lines: [{ id: this.#nextLineId++, method_title: "Flat rate", total: "5.00" }],
      refunds: [],
      meta_data: [],
      ...fields,
      line_items: lines.map((line) => this.#line(line)),
      date_modified_gmt: at,
    };
    if (fields.total === undefined) order.total = orderTotal(order);
    this.#orders.set(id, order);
    return parseOrder(structuredClone(order));
  }

  /** Merges raw fields into the order. `lines` replaces the line items (keep one by its `id`). */
  editOrder(id: number, patch: FakeOrderInput): WooOrder {
    const order = this.#order(id);
    const { lines, ...fields } = patch;
    Object.assign(order, fields);
    if (lines) {
      const existing = new Map((order.line_items as Json[]).map((l) => [l.id, l]));
      order.line_items = lines.map((line) => {
        const current = line.id === undefined ? undefined : existing.get(line.id);
        return current ? this.#editLine(current, line) : this.#line(line);
      });
      if (fields.total === undefined) order.total = orderTotal(order);
    }
    // A `date_modified_gmt` in the patch stands for an edit within the same second (Woo's resolution).
    order.date_modified_gmt = fields.date_modified_gmt ?? this.#tick();
    return parseOrder(structuredClone(order));
  }

  cancelOrder(id: number): WooOrder {
    return this.editOrder(id, { status: "cancelled" });
  }

  /**
   * A refund made by hand in the store: `amount` (default: what's left), no restock. Refunding
   * everything sets status `refunded`.
   */
  refundOrder(id: number, amount?: string, reason = ""): WooOrder {
    const cents = amount === undefined ? this.#refundable(this.#order(id)) : toCents(amount);
    this.#addRefund(id, {
      amountCents: cents,
      reason,
      apiRefund: false,
      restockItems: false,
      lineItems: [],
    });
    return parseOrder(structuredClone(this.#order(id)));
  }

  /** The order's refunds as raw REST JSON, oldest first (what refund tests assert on). */
  refundsOf(orderId: number): {
    id: number;
    amount: string;
    reason: string;
    refunded_payment: boolean;
    restock_items: boolean;
    line_items: {
      id: number;
      quantity: number;
      refund_total: string;
      refund_tax: { id: number; refund_total: string }[];
    }[];
  }[] {
    return structuredClone((this.#refunds.get(orderId) ?? []) as never);
  }

  /** The next `createRefund` call makes the refund but throws `error` as if the response were lost. */
  loseNextRefundResponse(error: StoreError): void {
    this.#loseNextRefund = error;
  }

  /** A product's or variation's stock quantity (null when the store doesn't manage it). */
  stockOf(productId: number, variationId?: number): number | null {
    const row = variationId
      ? this.#variations.get(productId)?.find((v) => v.id === variationId)
      : this.#products.get(productId);
    if (!row) throw new Error(`FakeStoreAdapter: no product ${productId}/${variationId ?? ""}`);
    return (row.stock_quantity as number | null) ?? null;
  }

  /** A simple product unless `type` says otherwise; `variations` are raw variation fields. */
  addProduct(input: FakeProductInput = {}): WooProduct {
    const { variations = [], ...fields } = input;
    const id = this.#nextId++;
    const product: Json = {
      id,
      type: "simple",
      name: `Product ${id}`,
      sku: `SKU-${id}`,
      price: "10.00",
      weight: "0.5",
      dimensions: { length: "4", width: "3", height: "2" },
      stock_quantity: 100,
      virtual: false,
      global_unique_id: "",
      images: [],
      meta_data: [],
      date_created_gmt: this.#tick(),
      ...fields,
    };
    const children = variations.map((v) => ({
      id: this.#nextId++,
      name: "",
      sku: "",
      price: product.price,
      weight: "",
      dimensions: { length: "", width: "", height: "" },
      stock_quantity: null,
      virtual: false,
      global_unique_id: "",
      image: null,
      attributes: [],
      meta_data: [],
      parent_id: id,
      ...v,
    }));
    product.variations = children.map((v) => v.id);
    this.#products.set(id, product);
    this.#variations.set(id, children);
    return parseProduct(structuredClone(product));
  }

  /** Changes raw product fields; `variations` replaces a variation's fields by id. */
  editProduct(id: number, input: FakeProductInput): WooProduct {
    const product = this.#products.get(id);
    if (!product) throw new Error(`FakeStoreAdapter: no product ${id}`);
    const { variations, ...fields } = input;
    Object.assign(product, fields);
    for (const patch of variations ?? []) {
      const child = this.#variations.get(id)?.find((v) => v.id === patch.id);
      if (child) Object.assign(child, patch);
    }
    return parseProduct(structuredClone(product));
  }

  /** Deletes a product (and its variations) from the store. */
  removeProduct(id: number): void {
    this.#products.delete(id);
    this.#variations.delete(id);
  }

  /** Notes the store holds for the order, as raw REST JSON (what `woo.push` tests assert on). */
  notesOf(orderId: number): { id: number; note: string; customer_note: boolean }[] {
    return structuredClone((this.#notes.get(orderId) ?? []) as never);
  }

  /** The next `addOrderNote` call stores the note but throws `error` as if the response were lost. */
  loseNextNoteResponse(error: StoreError): void {
    this.#loseNextNote = error;
  }

  /** Installs or removes the AST plugin (installed by default, like the dev store). */
  setShipmentTrackingPlugin(installed: boolean): void {
    this.#astInstalled = installed;
  }

  /** Tracking items the store holds for the order, as raw AST JSON. */
  trackingsOf(orderId: number): {
    tracking_id: string;
    tracking_provider: string;
    tracking_link: string;
    tracking_number: string;
    date_shipped: string;
  }[] {
    return structuredClone((this.#trackings.get(orderId) ?? []) as never);
  }

  /** The next `addShipmentTracking` call stores the item but throws `error` as if the response were lost. */
  loseNextTrackingResponse(error: StoreError): void {
    this.#loseNextTracking = error;
  }

  // ---- StoreAdapter --------------------------------------------------------------------------

  async ping(): Promise<void> {
    this.#call("ping");
  }

  async getUnits() {
    this.#call("getUnits");
    return { ...this.units };
  }

  async listOrders(q: ListOrdersQuery) {
    this.#call("listOrders", q);
    const matching = [...this.#orders.values()]
      .filter(
        (o) =>
          (!q.status || o.status === q.status) &&
          (!q.modifiedAfter || gmtDate(o.date_modified_gmt) > q.modifiedAfter) &&
          (!q.include || q.include.includes(o.id as number)),
      )
      .sort(newestFirst);
    return {
      orders: page(matching, q.page).map((o) => parseOrder(structuredClone(o))),
      totalPages: pageCount(matching),
    };
  }

  async getOrder(id: number): Promise<WooOrder | null> {
    this.#call("getOrder", id);
    const order = this.#orders.get(id);
    return order ? parseOrder(structuredClone(order)) : null;
  }

  async getProducts(ids: number[]): Promise<WooProduct[]> {
    this.#call("getProducts", ids);
    return [...this.#products.values()]
      .filter((p) => ids.includes(p.id as number))
      .sort(newestFirst)
      .map((p) => parseProduct(structuredClone(p)));
  }

  async listProducts(n: number) {
    this.#call("listProducts", n);
    const all = [...this.#products.values()].sort(newestFirst);
    return {
      products: page(all, n).map((p) => parseProduct(structuredClone(p))),
      totalPages: pageCount(all),
    };
  }

  async listVariations(productId: number): Promise<WooVariation[]> {
    this.#call("listVariations", productId);
    return (this.#variations.get(productId) ?? []).map((v) => parseVariation(structuredClone(v)));
  }

  async listOrderNotes(orderId: number) {
    this.#call("listOrderNotes", orderId);
    this.#order(orderId, "notFound");
    return (this.#notes.get(orderId) ?? []).map((n) => parseOrderNote(structuredClone(n)));
  }

  async addOrderNote(orderId: number, input: { note: string; customerNote: boolean }) {
    this.#call("addOrderNote", orderId, input);
    this.#order(orderId, "notFound");
    const note = { id: this.#nextId++, note: input.note, customer_note: input.customerNote };
    this.#notes.set(orderId, [...(this.#notes.get(orderId) ?? []), note]);
    const lost = this.#loseNextNote;
    this.#loseNextNote = null;
    if (lost) throw lost;
    return { noteId: note.id };
  }

  async hasShipmentTracking() {
    this.#call("hasShipmentTracking");
    return this.#astInstalled;
  }

  async listShipmentTrackings(orderId: number) {
    this.#call("listShipmentTrackings", orderId);
    this.#requireTracking(orderId);
    return (this.#trackings.get(orderId) ?? []).map((t) =>
      parseShipmentTracking(structuredClone(t)),
    );
  }

  async addShipmentTracking(orderId: number, input: ShipmentTrackingInput) {
    this.#call("addShipmentTracking", orderId, input);
    this.#requireTracking(orderId);
    // Like AST: a custom provider is stored under no known name, with the link it was given.
    const item: Json = {
      tracking_id: String(this.#nextId++).padStart(32, "0"),
      tracking_provider: input.provider.custom ? "" : input.provider.name,
      tracking_link: input.provider.custom ? (input.provider.link ?? "") : "",
      tracking_number: input.trackingNumber,
      date_shipped: input.dateShipped,
    };
    this.#trackings.set(orderId, [...(this.#trackings.get(orderId) ?? []), item]);
    const lost = this.#loseNextTracking;
    this.#loseNextTracking = null;
    if (lost) throw lost;
    return { trackingId: item.tracking_id as string };
  }

  async deleteShipmentTracking(orderId: number, trackingId: string): Promise<void> {
    this.#call("deleteShipmentTracking", orderId, trackingId);
    this.#requireTracking(orderId);
    const kept = (this.#trackings.get(orderId) ?? []).filter((t) => t.tracking_id !== trackingId);
    this.#trackings.set(orderId, kept);
  }

  async listRefunds(orderId: number): Promise<WooRefund[]> {
    this.#call("listRefunds", orderId);
    this.#order(orderId, "notFound");
    return (this.#refunds.get(orderId) ?? [])
      .toReversed()
      .map((r) => parseRefund(structuredClone(r)));
  }

  async createRefund(orderId: number, input: CreateRefundInput): Promise<WooRefund> {
    this.#call("createRefund", orderId, input);
    const order = this.#order(orderId, "notFound");
    // WooCommerce: "Invalid refund amount." for more than what's left (a 500, read as rejected).
    if (input.amountCents < 0 || input.amountCents > this.#refundable(order)) {
      throw new StoreError("rejected", `POST /orders/${orderId}/refunds: 500`, 500);
    }
    // With `api_refund` WooCommerce asks the gateway whatever the amount, 0 included; the offline
    // gateways can't refund through it ("does not support automatic refunds", a 500).
    if (input.apiRefund && OFFLINE_GATEWAYS.has(String(order.payment_method ?? ""))) {
      throw new StoreError("rejected", `POST /orders/${orderId}/refunds: 500`, 500);
    }
    const refund = this.#addRefund(orderId, input);
    const lost = this.#loseNextRefund;
    this.#loseNextRefund = null;
    if (lost) throw lost;
    return parseRefund(structuredClone(refund));
  }

  async completeOrder(orderId: number) {
    this.#call("completeOrder", orderId);
    this.#order(orderId, "notFound");
    this.editOrder(orderId, { status: "completed" });
  }

  // ---- Internals -----------------------------------------------------------------------------

  #call(method: Method, ...args: unknown[]): void {
    this.calls.push({ method, args });
    const index = this.#failures.findIndex((f) => f.method === method);
    const [failure] = index >= 0 ? this.#failures.splice(index, 1) : [];
    if (failure) throw failure.error;
  }

  #refundable(order: Json): number {
    const refunded = (order.refunds as Json[]).reduce(
      (sum, r) => sum - toCents(r.total as string),
      0,
    );
    return toCents(order.total as string) - refunded;
  }

  /** Records a refund on the order, and raises stock for its lines with `restockItems`, as Woo does. */
  #addRefund(orderId: number, input: CreateRefundInput): Json {
    const order = this.#order(orderId);
    const left = this.#refundable(order);
    // WooCommerce keys a refund's lines by id: a repeated id replaces the earlier entry.
    const lineItems = [...new Map(input.lineItems.map((line) => [line.id, line])).values()];
    const refund: Json = {
      id: this.#nextId++,
      amount: formatCents(input.amountCents),
      reason: input.reason,
      refunded_payment: input.apiRefund,
      restock_items: input.restockItems,
      line_items: lineItems.map((line) => ({
        id: line.id,
        quantity: line.quantity,
        refund_total: formatCents(line.refundCents),
        refund_tax: line.taxes.map((t) => ({ id: t.id, refund_total: formatCents(t.cents) })),
      })),
    };
    this.#refunds.set(orderId, [...(this.#refunds.get(orderId) ?? []), refund]);
    if (input.restockItems) {
      for (const line of lineItems) {
        const item = (order.line_items as Json[]).find((l) => l.id === line.id);
        if (!item || line.quantity <= 0) continue;
        const variationId = item.variation_id as number;
        const productId = item.product_id as number;
        const row = variationId
          ? this.#variations.get(productId)?.find((v) => v.id === variationId)
          : this.#products.get(productId);
        if (row && typeof row.stock_quantity === "number") row.stock_quantity += line.quantity;
      }
    }
    this.editOrder(orderId, {
      refunds: [
        ...(order.refunds as Json[]),
        { id: refund.id, reason: input.reason, total: formatCents(-input.amountCents) },
      ],
      ...(input.amountCents >= left ? { status: "refunded" } : {}),
    });
    return refund;
  }

  #requireTracking(orderId: number): void {
    if (!this.#astInstalled) throw new StoreError("trackingUnavailable", "no AST route", 404);
    this.#order(orderId, "notFound");
  }

  #tick(): string {
    this.#clock += 1000;
    return new Date(this.#clock).toISOString().slice(0, 19);
  }

  #order(id: number, missing: "throw" | "notFound" = "throw"): Json {
    const order = this.#orders.get(id);
    if (!order && missing === "notFound") throw new StoreError("notFound", `order ${id}`, 404);
    if (!order) throw new Error(`FakeStoreAdapter: no order ${id}`);
    return order;
  }

  /** A new line, named and priced from its product (and variation) like WooCommerce does. */
  #line(input: FakeLineInput): Json {
    const { id, product: productId = this.#defaultProduct(), variation, ...fields } = input;
    const product = this.#products.get(productId);
    const child = this.#variations.get(productId)?.find((v) => v.id === variation);
    const source = child ?? product;
    const line: Json = {
      id: id ?? this.#nextLineId++,
      name: [product?.name ?? `Deleted product`, child?.name].filter(Boolean).join(" - "),
      product_id: productId,
      variation_id: child ? child.id : 0,
      quantity: 1,
      sku: source?.sku ?? "",
      price: source?.price ?? "10.00",
      image: { id: "", src: "" },
      meta_data: [],
      ...fields,
    };
    return withLineTotal(line);
  }

  #editLine(current: Json, input: FakeLineInput): Json {
    const { id: _id, product: _product, variation: _variation, ...fields } = input;
    return withLineTotal({ ...current, ...fields });
  }

  #defaultProduct(): number {
    this.#defaultProductId ??= this.addProduct({ name: "Fake Product", sku: "FAKE" }).id;
    return this.#defaultProductId;
  }
}

/** Woo sends line `price` as a JSON number and `total` as a string. */
function withLineTotal(line: Json): Json {
  const price = String(line.price);
  return {
    ...line,
    price: Number(price),
    total: formatCents(toCents(price) * (line.quantity as number)),
  };
}

function orderTotal(order: Json): string {
  const sum = (rows: Json[]) => rows.reduce((s, r) => s + toCents(String(r.total)), 0);
  return formatCents(sum(order.line_items as Json[]) + sum(order.shipping_lines as Json[]));
}

function formatCents(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function gmtDate(value: unknown): Date {
  return new Date(`${value as string}Z`);
}

function newestFirst(a: Json, b: Json): number {
  return (
    gmtDate(b.date_created_gmt).getTime() - gmtDate(a.date_created_gmt).getTime() ||
    (b.id as number) - (a.id as number)
  );
}

function page<T>(rows: T[], n: number): T[] {
  return rows.slice((n - 1) * PER_PAGE, n * PER_PAGE);
}

function pageCount(rows: unknown[]): number {
  return Math.max(1, Math.ceil(rows.length / PER_PAGE));
}
