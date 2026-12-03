import type { Invoice, InvoiceAdjustment, InvoiceLine, OrderAddress } from "@woolrus/contracts";
import type { DbTx } from "@woolrus/db";
import { z } from "zod";
import { notFound } from "../errors";
import { type Actor, assertCan } from "../permissions";
import { loadSettings } from "../settings/service";
import { storeLines } from "../sync/changes";
import { toCents, toNumber } from "../units";

// The customer invoice (SPEC-freight "Pallet paperwork"), laid out like the WooCommerce invoice
// attached to pallets today. Everything comes from the payload stored at import; there is no live
// store call. A purged order (operations "PII anonymization") keeps only its totals in the payload,
// so its lines and shipping come from the order's own columns and its customer shows as removed.

/** What `toInvoice` reads: the order row, and its lines with each one's catalog weight. */
export type InvoiceOrder = {
  number: string;
  orderedAt: Date;
  currency: string;
  totalCents: number;
  paymentMethod: string | null;
  shippingMethod: string | null;
  shippingChargedCents: number;
  piiRedactedAt: Date | null;
  rawPayload: unknown;
  items: {
    /** Null on a kit's component lines, which the store payload doesn't list. */
    wooLineItemId: number | null;
    name: string;
    sku: string | null;
    quantity: number;
    unitPriceCents: number;
    weightOz: number | null;
  }[];
};

// Lenient on purpose: a field Woo left out, or sent as "", reads as missing instead of failing the
// page. Amounts are decimal strings (line `price` is the one number, and isn't read here).
const text = z.string().nullish().catch(null);
const amount = z.union([z.string(), z.number()]).nullish().catch(null);
const list = <T extends z.ZodType>(item: T) => z.array(item).catch([]).default([]);

const Address = z
  .object({
    first_name: text,
    last_name: text,
    company: text,
    address_1: text,
    address_2: text,
    city: text,
    state: text,
    postcode: text,
    country: text,
    email: text,
    phone: text,
  })
  .partial();

const Payload = z.object({
  redacted: z.literal(true).optional().catch(undefined),
  payment_method_title: text,
  billing: Address.nullish().catch(null),
  shipping: Address.nullish().catch(null),
  line_items: list(
    z.object({
      id: z.number(),
      name: z.string().catch(""),
      sku: text,
      quantity: z.number().catch(0),
      subtotal: amount,
      total: amount,
    }),
  ),
  shipping_lines: list(z.object({ method_title: text, total: amount })),
  fee_lines: list(z.object({ name: text, total: amount })),
  coupon_lines: list(z.object({ code: text })),
  discount_total: amount,
  total_tax: amount,
  total: amount,
});

const cents = (value: string | number | null | undefined): number | null =>
  value === null || value === undefined || value === "" ? null : toCents(String(value));

/** A Woo address as `OrderAddress`, leaving out what's empty. */
function toAddress(a: z.infer<typeof Address> | null | undefined): OrderAddress {
  if (!a) return {};
  const name = [a.first_name, a.last_name].filter(Boolean).join(" ");
  const fields: OrderAddress = {
    name,
    company: a.company ?? undefined,
    address1: a.address_1 ?? undefined,
    address2: a.address_2 ?? undefined,
    city: a.city ?? undefined,
    state: a.state ?? undefined,
    postalCode: a.postcode ?? undefined,
    country: a.country ?? undefined,
    email: a.email ?? undefined,
    phone: a.phone ?? undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v)) as OrderAddress;
}

/** The invoice for `order`, pure. `storeName` is the heading; null leaves it out. */
export function toInvoice(order: InvoiceOrder, storeName: string | null): Invoice {
  const parsed = Payload.safeParse(order.rawPayload);
  const payload = parsed.success ? parsed.data : Payload.parse({});
  const redacted = order.piiRedactedAt !== null || payload.redacted === true;
  const weights = new Map(order.items.map((i) => [i.wooLineItemId, i.weightOz]));

  const lines: InvoiceLine[] =
    payload.line_items.length > 0
      ? payload.line_items.map((l) => ({
          name: l.name,
          sku: l.sku || null,
          weightOz: weights.get(l.id) ?? null,
          quantity: l.quantity,
          // Before coupons: the coupons get their own row, so the column adds up to the subtotal.
          totalCents: cents(l.subtotal) ?? cents(l.total) ?? 0,
        }))
      : // Store lines only: a kit's components are what the floor works, not what was bought.
        storeLines(order.items).map((i) => ({
          name: i.name,
          sku: i.sku,
          weightOz: i.weightOz,
          quantity: i.quantity,
          totalCents: i.unitPriceCents * i.quantity,
        }));

  const shipping =
    payload.shipping_lines.length > 0
      ? {
          totalCents: payload.shipping_lines.reduce((sum, s) => sum + (cents(s.total) ?? 0), 0),
          method:
            payload.shipping_lines
              .map((s) => s.method_title)
              .filter(Boolean)
              .join(", ") || null,
        }
      : order.shippingMethod !== null
        ? { totalCents: order.shippingChargedCents, method: order.shippingMethod }
        : null;

  const adjustments: InvoiceAdjustment[] = payload.fee_lines.map((f) => ({
    kind: "fee",
    name: f.name ?? "",
    amountCents: cents(f.total) ?? 0,
  }));
  const discount = cents(payload.discount_total) ?? 0;
  if (discount !== 0) {
    adjustments.push({
      kind: "discount",
      codes: payload.coupon_lines.flatMap((c) => (c.code ? [c.code] : [])),
      amountCents: -Math.abs(discount),
    });
  }

  return {
    storeName,
    number: order.number,
    orderedAt: order.orderedAt,
    currency: order.currency,
    paymentMethod: payload.payment_method_title || order.paymentMethod,
    redacted,
    billTo: redacted ? null : toAddress(payload.billing),
    shipTo: redacted ? null : toAddress(payload.shipping),
    lines,
    subtotalCents: lines.reduce((sum, l) => sum + l.totalCents, 0),
    shipping,
    adjustments,
    taxCents: cents(payload.total_tax),
    totalCents: cents(payload.total) ?? order.totalCents,
  };
}

/** The store's name for the heading: the ship-from company, else its name (Settings → General). */
export function storeNameOf(shipFrom: unknown): string | null {
  if (!shipFrom || typeof shipFrom !== "object") return null;
  const { company, name } = shipFrom as { company?: unknown; name?: unknown };
  if (typeof company === "string" && company.trim()) return company.trim();
  if (typeof name === "string" && name.trim()) return name.trim();
  return null;
}

/** Any order's invoice, for the print page (`invoice.print`). */
export async function getInvoice(db: DbTx, actor: Actor, { id }: { id: string }): Promise<Invoice> {
  assertCan(actor, "invoice.print");
  const order = await db.order.findUnique({
    where: { id },
    include: {
      items: {
        orderBy: { createdAt: "asc" },
        include: {
          product: { select: { weightOz: true } },
          variation: { select: { weightOz: true } },
        },
      },
    },
  });
  if (!order) throw notFound();
  const settings = await loadSettings(db);
  return toInvoice(
    {
      ...order,
      items: order.items.map((i) => ({
        ...i,
        // A variation without its own weight weighs what its product does, as in the store.
        weightOz: toNumber(i.variation?.weightOz ?? i.product?.weightOz ?? null),
      })),
    },
    storeNameOf(settings.shipFromAddress),
  );
}
