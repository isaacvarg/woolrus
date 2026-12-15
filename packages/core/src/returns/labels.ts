import {
  type BuyReturnLabelInput,
  type MarkReturnLabelNotBoughtInput,
  type RateError,
  type ReturnRates,
  type ReturnRatesInput,
  type ReturnView,
  ShipFromAddress,
  type VoidReturnLabelInput,
} from "@woolrus/contracts";
import type { Db, DbTx, LabelStatus, Prisma } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { z } from "zod";
import { ShippingError, shippingErrorFromCause } from "../adapters/shipping/errors";
import {
  type Parcel,
  PROVIDER_TIMEOUT_MS,
  type PurchasedLabel,
  type RateRequest,
  type ShipAddress,
  type ShippingProvider,
  withTimeout,
} from "../adapters/shipping/provider";
import type { ObjectStorage } from "../adapters/storage/storage";
import { recordAudit } from "../audit";
import { resolveShipTo } from "../carriers/address";
import { compareRates } from "../carriers/compare";
import { laneProviders, quoteParcel } from "../carriers/quote";
import { RATE_TTL_HOURS } from "../carriers/rates";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { uuidv7 } from "../ids";
import { type Actor, assertCan } from "../permissions";
import { markLabelNotBought, VOID_TIMEOUT_MS, voidLabelStep } from "../qa/labels";
import { allowedPdfUrl, assertPdf, PURCHASE_TIMEOUT_MS } from "../qa/purchase";
import { logRateFetch } from "../rate-history/log";
import { loadSettings } from "../settings/service";
import { toNumber } from "../units";
import { lockOrder } from "../workflow/lock";
import { assertReturnTransition } from "./machine";
import { loadReturn } from "./queries";

// Prepaid return labels (SPEC-returns "Return labels"): one parcel from the customer back to the
// warehouse, quoted by the providers that can make return labels and bought in the request. The
// purchase follows the QA purchase job's pattern: the PURCHASING label and its idempotency key are
// committed before the paid call, so a lost answer is looked up (`findLabel`) and never bought twice.

export type ReturnLabelDeps = { providers: ShippingProvider[] };
export type BuyReturnLabelDeps = ReturnLabelDeps & { storage: ObjectStorage };
export type ReturnLabelOptions = { now?: Date; timeoutMs?: number };

/** A return takes a label only before its parcel comes. */
const LABELLABLE = new Set(["APPROVED", "LABEL_SENT"]);
/** Labels that exist, or may exist, at the provider. */
export const LIVE_LABEL_STATUSES: LabelStatus[] = [
  "PURCHASING",
  "ACTIVE",
  "VOID_REQUESTED",
  "VOID_REJECTED",
];
const unknownKey = "errors.qa.purchaseUnknown" satisfies ErrorCode;
const PROCEDURE = "returns.buyLabel";

const providerData = z.record(z.string(), z.unknown()).catch({});

/** The providers that may quote and buy a return label. */
function returnProviders(providers: ShippingProvider[]): ShippingProvider[] {
  return providers.filter((p) => p.capabilities.returnLabels && p.capabilities.purchase);
}

type LabelContext = {
  returnId: string;
  orderId: string;
  rmaNumber: string;
  status: string;
  /** The order's ship-to: where the parcel starts. */
  customer: ShipAddress;
  /** The ship-from in Settings: where it goes. */
  warehouse: ShipAddress;
  items: RateRequest["items"];
};

/**
 * The return, if it may have a label: we pay its shipping, the parcel hasn't come, and the
 * customer is in the warehouse's country (international returns ship at the customer's cost).
 */
async function labelContext(db: Db | DbTx, returnId: string): Promise<LabelContext> {
  const row = await db.returnRequest.findUnique({
    where: { id: returnId },
    select: {
      id: true,
      orderId: true,
      rmaNumber: true,
      status: true,
      prepaidLabel: true,
      order: { select: { shipTo: true, shippingAddress: true, billingAddress: true } },
      items: { select: { quantity: true, orderItem: { select: { sku: true, name: true } } } },
      refunds: { select: { id: true }, take: 1 },
    },
  });
  if (!row) throw notFound();
  if (!row.prepaidLabel) throw new AppError("CONFLICT", "errors.returns.customerPays");
  if (!LABELLABLE.has(row.status)) {
    throw new AppError("CONFLICT", "errors.returns.illegalTransition", undefined, {
      params: { from: row.status, to: "LABEL_SENT" },
    });
  }
  // Refunded without return: the parcel isn't coming.
  if (row.refunds.length > 0) throw new AppError("CONFLICT", "errors.returns.refundStarted");
  const from = ShipFromAddress.safeParse((await loadSettings(db as DbTx)).shipFromAddress);
  if (!from.success) throw new AppError("BAD_REQUEST", "errors.carriers.noShipFrom");
  // The stored ship-to (maybe corrected by the address check), else the store's address.
  const stored =
    row.order.shipTo === null
      ? null
      : resolveShipTo({ shippingAddress: row.order.shipTo, billingAddress: null });
  const resolved = stored?.kind === "complete" ? stored : resolveShipTo(row.order);
  if (resolved.kind !== "complete") {
    throw new AppError("CONFLICT", "errors.returns.addressIncomplete");
  }
  if (resolved.address.country !== from.data.country) {
    throw new AppError("CONFLICT", "errors.returns.international");
  }
  return {
    returnId: row.id,
    orderId: row.orderId,
    rmaNumber: row.rmaNumber,
    status: row.status,
    customer: resolved.address,
    warehouse: from.data,
    items: row.items.map((item) => ({
      sku: item.orderItem.sku,
      name: item.orderItem.name,
      quantity: item.quantity,
    })),
  };
}

/** The shipment a return label is quoted and bought for: customer → warehouse, one parcel. */
function returnShipment(ctx: LabelContext, parcel: Parcel): Omit<RateRequest, "services"> {
  return {
    orderNumber: ctx.rmaNumber,
    shipFrom: ctx.customer,
    shipTo: ctx.warehouse,
    // Assumption 7: an address with a company is a business.
    residential: !ctx.warehouse.company,
    packages: [parcel],
    items: ctx.items,
  };
}

/** The box's outer size (its inner size when it has none) and the weight. */
async function returnParcel(db: Db, boxId: string, weightOz: number): Promise<Parcel> {
  const box = await db.box.findUnique({ where: { id: boxId } });
  if (!box || box.archivedAt) {
    throw new AppError("BAD_REQUEST", "errors.validation", { boxId: "errors.field.invalid" });
  }
  return {
    lengthIn: toNumber(box.outerLengthIn ?? box.lengthIn),
    widthIn: toNumber(box.outerWidthIn ?? box.widthIn),
    heightIn: toNumber(box.outerHeightIn ?? box.heightIn),
    weightOz,
  };
}

/**
 * Quotes a return label from every enabled provider that can make one, and logs the fetch with
 * source `RETURN`. Rates aren't stored on the return: a rate's id is its logged quote, which
 * `buyReturnLabel` buys from.
 */
export async function returnRates(
  db: Db,
  actor: Actor,
  input: ReturnRatesInput,
  deps: ReturnLabelDeps,
  { timeoutMs = PROVIDER_TIMEOUT_MS }: ReturnLabelOptions = {},
): Promise<ReturnRates> {
  assertCan(actor, "return.manage");
  const ctx = await labelContext(db, input.returnId);
  const providers = returnProviders(deps.providers);
  if (providers.length === 0) throw new AppError("CONFLICT", "errors.returns.noReturnProviders");
  const parcel = await returnParcel(db, input.boxId, input.weightOz);

  const lane = await laneProviders(db, providers, { domestic: true });
  const outcomes = await quoteParcel(lane, returnShipment(ctx, parcel), { timeoutMs });
  const rates = outcomes.flatMap((o) => (o.ok ? o.rates : [])).sort(compareRates);
  const errors: RateError[] = outcomes.flatMap((o) =>
    o.ok
      ? []
      : [{ provider: o.provider, messageKey: o.messageKey, ...(o.params && { params: o.params }) }],
  );

  const { quoteIds } = await db.$transaction((tx) =>
    logRateFetch(tx, {
      source: "RETURN",
      // An admin asked for these rates, as Refresh rates does for an order.
      trigger: "REFRESH",
      orderId: ctx.orderId,
      // The lane is where the parcel goes: the warehouse.
      shipTo: ctx.warehouse,
      residential: !ctx.warehouse.company,
      international: false,
      boxId: input.boxId,
      parcel,
      providerErrors: errors,
      rates: rates.map((rate) => ({
        ...rate,
        carrierId: rate.service.carrierId,
        serviceId: rate.service.id,
        carrierCode: rate.service.carrier.code,
        quoteOnly: false,
      })),
      fakeProviders: new Set(providers.filter((p) => p.fake).map((p) => p.id)),
    }),
  );
  return {
    rates: rates.map((rate, i) => ({
      id: quoteIds[i] as string,
      provider: rate.provider,
      carrierCode: rate.service.carrier.code,
      serviceCode: rate.serviceCode,
      serviceName: rate.serviceName,
      amountCents: rate.amountCents,
      currency: rate.currency,
      deliveryDays: rate.deliveryDays ?? null,
      cheapest: i === 0,
    })),
    errors,
  };
}

/**
 * Buys a return label from one of the return's quotes, stores its PDF at `labels/<labelId>.pdf`
 * and moves the return to `LABEL_SENT`. Idempotent. A label whose purchase is still unsettled (a
 * lost answer, a PDF that wasn't copied) is settled again instead of buying another.
 */
export async function buyReturnLabel(
  db: Db,
  actor: Actor,
  input: BuyReturnLabelInput,
  deps: BuyReturnLabelDeps,
  { now = new Date(), timeoutMs = PURCHASE_TIMEOUT_MS }: ReturnLabelOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  let labelId: string;
  try {
    ({ labelId } = await db.$transaction((tx) =>
      withIdempotency(tx, input.idempotencyKey, PROCEDURE, actor, () =>
        recordIntent(tx, actor, input, deps, now),
      ),
    ));
  } catch (error) {
    const winner = await raceWinner<{ labelId: string }>(
      db,
      input.idempotencyKey,
      PROCEDURE,
      actor,
    );
    if (!winner) throw error;
    labelId = winner.labelId;
  }
  await new LabelPurchase(db, deps, actor, now, timeoutMs).settle(labelId);
  return loadReturn(db, input.returnId);
}

/** The PURCHASING label, committed before any paid call; or the unsettled one to finish. */
async function recordIntent(
  tx: DbTx,
  actor: Actor,
  { returnId, rateId }: BuyReturnLabelInput,
  deps: ReturnLabelDeps,
  now: Date,
): Promise<{ labelId: string }> {
  const found = await tx.returnRequest.findUnique({
    where: { id: returnId },
    select: { orderId: true },
  });
  if (!found) throw notFound();
  // Serialises label purchases with the return's other writes.
  await lockOrder(tx, found.orderId);
  await labelContext(tx, returnId);

  const live = await tx.shippingLabel.findFirst({
    where: { returnId, status: { in: LIVE_LABEL_STATUSES } },
    select: { id: true, status: true, storageKey: true },
  });
  if (live?.status === "PURCHASING" || (live?.status === "ACTIVE" && live.storageKey === null)) {
    return { labelId: live.id };
  }
  if (live) throw new AppError("CONFLICT", "errors.returns.labelExists");

  const quote = await tx.rateQuote.findUnique({
    where: { id: rateId },
    include: { fetch: { select: { source: true, orderId: true } } },
  });
  if (quote?.fetch.source !== "RETURN" || quote.fetch.orderId !== found.orderId) {
    throw notFound();
  }
  if (quote.createdAt.getTime() + RATE_TTL_HOURS * 3_600_000 <= now.getTime()) {
    throw new AppError("CONFLICT", "errors.qa.rateExpired");
  }
  if (!returnProviders(deps.providers).some((p) => p.id === quote.provider)) {
    throw new AppError("CONFLICT", "errors.qa.providerUnavailable");
  }
  const label = await tx.shippingLabel.create({
    data: {
      returnId,
      status: "PURCHASING",
      provider: quote.provider,
      idempotencyKey: uuidv7(now.getTime()),
      carrierCode: quote.carrierCode,
      serviceCode: quote.serviceCode,
      currency: quote.currency,
      carrierId: quote.carrierId,
      serviceId: quote.serviceId,
      quotedAmountCents: quote.amountCents,
      rateQuoteId: quote.id,
      purchasedById: actor.userId,
    },
    select: { id: true },
  });
  return { labelId: label.id };
}

const labelInclude = {
  rateQuote: {
    include: {
      fetch: true,
      carrier: { select: { externalId: true } },
      service: { select: { code: true, providerData: true } },
    },
  },
} as const satisfies Prisma.ShippingLabelInclude;

type Label = Prisma.ShippingLabelGetPayload<{ include: typeof labelInclude }>;

class LabelPurchase {
  constructor(
    private readonly db: Db,
    private readonly deps: BuyReturnLabelDeps,
    private readonly actor: Actor,
    private readonly now: Date,
    private readonly timeoutMs: number,
  ) {}

  /** Settles the label; throws an `AppError` saying why when it ends unbought. */
  async settle(labelId: string): Promise<void> {
    const label = await this.db.shippingLabel.findUniqueOrThrow({
      where: { id: labelId },
      include: labelInclude,
    });
    if (label.status === "ACTIVE") {
      if (label.storageKey === null) await this.copyPdf(label);
      return;
    }
    // A replay of a refused purchase answers with the same refusal, not a success that bought nothing.
    if (label.status === "PURCHASE_FAILED") {
      throw new AppError("CONFLICT", (label.error ?? "errors.qa.providerUnavailable") as ErrorCode);
    }
    if (label.status !== "PURCHASING") return;
    if (label.error === unknownKey) throw new AppError("CONFLICT", unknownKey);
    const quote = label.rateQuote;
    const provider = this.deps.providers.find((p) => p.id === label.provider);
    if (!quote || !label.returnId) return this.fail(label, "errors.qa.providerUnavailable");
    if (!provider) return this.fail(label, "errors.qa.providerUnavailable");

    let ctx: LabelContext;
    try {
      ctx = await labelContext(this.db, label.returnId);
    } catch (error) {
      if (error instanceof AppError) return this.fail(label, error.messageKey);
      throw error;
    }
    const { fetch } = quote;
    const parcel: Parcel = {
      lengthIn: toNumber(fetch.lengthIn),
      widthIn: toNumber(fetch.widthIn),
      heightIn: toNumber(fetch.heightIn),
      weightOz: toNumber(fetch.weightOz),
    };
    const service = {
      carrierExternalId: quote.carrier.externalId,
      code: quote.service.code,
      providerData: providerData.parse(quote.service.providerData),
    };
    const shipment: RateRequest = { ...returnShipment(ctx, parcel), services: [service] };

    let attempted = label.purchaseAttemptedAt !== null;
    if (label.purchaseAttemptedAt && this.inFlight(label.purchaseAttemptedAt)) {
      // Another request is inside the paid call (or its lookup): a lookup now would miss the label
      // it's buying, and claiming it again would buy a second one.
      throw new AppError("CONFLICT", "errors.returns.labelInProgress");
    }
    try {
      if (attempted) {
        // An earlier attempt may have bought it: look before buying, or never buy again.
        if (!provider.capabilities.labelLookup || !provider.findLabel) {
          return this.markUnknown(label);
        }
        const found = await withTimeout(provider.findLabel(label.idempotencyKey), this.timeoutMs);
        if (found) return this.bought(label, ctx, found);
      }
      // A quote's provider rate id isn't kept: ask again for this service, at the quoted price
      // or less, so a provider buying by rate id has a fresh one.
      const quotes = await withTimeout(provider.getRates(shipment), this.timeoutMs);
      const fresh = quotes.find(
        (q) => q.carrierExternalId === service.carrierExternalId && q.serviceCode === service.code,
      );
      if (!fresh || fresh.amountCents > (label.quotedAmountCents ?? 0)) {
        return this.fail(label, "errors.qa.rateExpired");
      }

      // The intent, committed before the paid call; compare-and-set so a racing request doesn't buy.
      const claimed = await this.db.shippingLabel.updateMany({
        where: {
          id: label.id,
          status: "PURCHASING",
          purchaseAttemptedAt: label.purchaseAttemptedAt,
        },
        data: { purchaseAttemptedAt: this.now },
      });
      if (claimed.count === 0) throw new AppError("CONFLICT", "errors.returns.labelInProgress");
      attempted = true;
      const purchased = await withTimeout(
        provider.purchaseLabel({
          rate: {
            providerRateId: fresh.providerRateId,
            providerShipmentId: fresh.providerShipmentId,
            carrierExternalId: service.carrierExternalId,
            serviceCode: service.code,
            providerData: service.providerData,
          },
          shipment,
          packageNumbers: [1],
          idempotencyKey: label.idempotencyKey,
          reference: ctx.rmaNumber,
          isReturn: true,
          format: "pdf",
          size: "4x6",
        }),
        this.timeoutMs,
      );
      return this.bought(label, ctx, purchased);
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      const error =
        cause instanceof ShippingError ? cause : shippingErrorFromCause("purchaseLabel", cause);
      if (error.permanent || !attempted) return this.fail(label, error.messageKey, error.reason);
      return this.resolveLost(label, ctx, provider, error.messageKey);
    }
  }

  /**
   * Whether an attempt may still be running: the paid call and the lookup after a lost answer each
   * take up to `timeoutMs`; a minute more covers the rest of the request. Older is a crashed one.
   */
  private inFlight(attemptedAt: Date): boolean {
    return this.now.getTime() - attemptedAt.getTime() < 2 * this.timeoutMs + 60_000;
  }

  /** The paid call ended without an answer: look the label up, or wait for a person. */
  private async resolveLost(
    label: Label,
    ctx: LabelContext,
    provider: ShippingProvider,
    messageKey: ErrorCode,
  ): Promise<void> {
    if (!provider.capabilities.labelLookup || !provider.findLabel) return this.markUnknown(label);
    let found: PurchasedLabel | null;
    try {
      found = await withTimeout(provider.findLabel(label.idempotencyKey), this.timeoutMs);
    } catch {
      return this.markUnknown(label);
    }
    return found ? this.bought(label, ctx, found) : this.fail(label, messageKey);
  }

  private async fail(label: Label, messageKey: ErrorCode, reason?: string): Promise<never> {
    await this.db.shippingLabel.updateMany({
      where: { id: label.id, status: "PURCHASING" },
      data: { status: "PURCHASE_FAILED", error: messageKey, errorReason: reason ?? null },
    });
    throw new AppError("CONFLICT", messageKey);
  }

  private async markUnknown(label: Label): Promise<never> {
    await this.db.shippingLabel.updateMany({
      where: { id: label.id, status: "PURCHASING" },
      data: { error: unknownKey },
    });
    throw new AppError("CONFLICT", unknownKey);
  }

  /** Records the bought label, moves an Approved return to `LABEL_SENT`, then copies the PDF. */
  private async bought(label: Label, ctx: LabelContext, purchased: PurchasedLabel): Promise<void> {
    const url = "url" in purchased.document ? purchased.document.url : null;
    const costCents = purchased.costCents ?? label.quotedAmountCents;
    await this.db.$transaction(async (tx) => {
      await lockOrder(tx, ctx.orderId);
      await tx.shippingLabel.update({
        where: { id: label.id },
        data: {
          status: "ACTIVE",
          providerLabelId: purchased.providerLabelId,
          providerShipmentId: purchased.providerShipmentId ?? null,
          trackingNumber: purchased.trackingNumber,
          carrierCode: purchased.carrierCode,
          serviceCode: purchased.serviceCode,
          costCents,
          currency: purchased.currency,
          shipDate: purchased.shipDate,
          purchasedAt: this.now,
          pdfUrl: url,
          error: null,
          errorReason: null,
        },
      });
      const current = await tx.returnRequest.findUniqueOrThrow({
        where: { id: ctx.returnId },
        select: { status: true },
      });
      // Only from Approved: a parcel received (or a return ended) while the paid call was out keeps
      // its status, and the label it paid for is still recorded.
      if (current.status === "APPROVED") {
        assertReturnTransition(current.status, "LABEL_SENT");
        await tx.returnRequest.update({
          where: { id: ctx.returnId },
          data: { status: "LABEL_SENT" },
        });
      }
      await recordAudit(tx, this.actor, {
        entityType: "ReturnRequest",
        entityId: ctx.returnId,
        orderId: ctx.orderId,
        action: "return.label",
        after: {
          rmaNumber: ctx.rmaNumber,
          labelId: label.id,
          carrierCode: purchased.carrierCode,
          serviceCode: purchased.serviceCode,
          trackingNumber: purchased.trackingNumber,
          costCents,
          quotedAmountCents: label.quotedAmountCents,
        },
        at: this.now,
      });
    });
    await this.copyPdf({ ...label, pdfUrl: url }, purchased);
  }

  /** Puts the PDF in our storage. A failure leaves the label bought; buying again copies it. */
  private async copyPdf(label: Label, purchased?: PurchasedLabel): Promise<void> {
    try {
      const bytes = assertPdf(await this.pdfSource(label, purchased));
      const key = `labels/${label.id}.pdf`;
      await this.deps.storage.put(key, bytes, "application/pdf");
      await this.db.shippingLabel.update({ where: { id: label.id }, data: { storageKey: key } });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("CONFLICT", "errors.returns.labelPdf");
    }
  }

  private async pdfSource(label: Label, purchased?: PurchasedLabel): Promise<Uint8Array> {
    if (purchased && "pdf" in purchased.document) return purchased.document.pdf;
    let url = purchased && "url" in purchased.document ? purchased.document.url : label.pdfUrl;
    if (!url) {
      const provider = this.deps.providers.find((p) => p.id === label.provider);
      const found = await provider?.findLabel?.(label.idempotencyKey);
      if (!found) throw new Error("no PDF source for the label");
      if ("pdf" in found.document) return found.document.pdf;
      url = found.document.url;
    }
    if (!allowedPdfUrl(url)) throw new Error("label PDF URL is not https");
    const response = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw new Error(`label PDF download failed: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

/**
 * A return label's stored PDF, for the download route: `return.manage` only, and only labels
 * bought for a return (order labels print through `label-prints`).
 */
export async function returnLabelPdf(
  db: Db,
  actor: Actor,
  storage: Pick<ObjectStorage, "get">,
  labelId: string,
): Promise<Uint8Array> {
  assertCan(actor, "return.manage");
  const label = await db.shippingLabel.findUnique({
    where: { id: labelId },
    select: { returnId: true, storageKey: true },
  });
  if (!label?.returnId || !label.storageKey) throw notFound();
  const object = await storage.get(label.storageKey);
  return new Uint8Array(await new Response(object.body).arrayBuffer());
}

/**
 * Voids one of the return's labels through the order-label void step (SPEC-returns "Return
 * labels" 5). Approved → `VOIDED`, kept; refused → `VOID_REJECTED`, which can be voided again or
 * written off (`writeOffLabel`). The return's status doesn't change.
 */
export async function voidReturnLabel(
  db: Db,
  actor: Actor,
  { returnId, labelId, reason }: VoidReturnLabelInput,
  deps: ReturnLabelDeps,
  { now = new Date(), timeoutMs = VOID_TIMEOUT_MS }: ReturnLabelOptions = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  const label = await db.shippingLabel.findUnique({
    where: { id: labelId },
    select: { returnId: true },
  });
  if (!label || label.returnId !== returnId) throw notFound();
  await voidLabelStep(
    db,
    actor,
    { labelId, reason },
    { now, providers: deps.providers, timeoutMs, forReturn: true },
  );
  return loadReturn(db, returnId);
}

/**
 * Releases one of the return's labels whose purchase nobody could confirm (`purchaseUnknown`):
 * the admin has checked the provider and found no label, so the return can be labelled again,
 * cancelled or refunded without its parcel.
 */
export async function markReturnLabelNotBought(
  db: Db,
  actor: Actor,
  { returnId, labelId, reason }: MarkReturnLabelNotBoughtInput,
  { now = new Date() }: { now?: Date } = {},
): Promise<ReturnView> {
  assertCan(actor, "return.manage");
  const label = await db.shippingLabel.findUnique({
    where: { id: labelId },
    select: { returnId: true },
  });
  if (!label || label.returnId !== returnId) throw notFound();
  await markLabelNotBought(db, actor, { labelId, reason }, { now });
  return loadReturn(db, returnId);
}

/**
 * Voids the return's live label, if it has one, before the return closes without its parcel
 * (cancel, refund without return). Throws when it can't be voided: still being bought, or refused
 * (`VOID_REJECTED` until voided again or written off). A transient failure throws the provider's
 * error and leaves `VOID_REQUESTED`, which the next try repeats.
 */
export async function voidLiveReturnLabel(
  db: Db,
  actor: Actor,
  returnId: string,
  reason: string,
  deps: ReturnLabelDeps,
  options: ReturnLabelOptions = {},
): Promise<void> {
  const live = await db.shippingLabel.findFirst({
    where: { returnId, status: { in: LIVE_LABEL_STATUSES } },
    select: { id: true, status: true },
  });
  if (!live) return;
  if (live.status === "PURCHASING")
    throw new AppError("CONFLICT", "errors.returns.labelInProgress");
  const { status } = await voidLabelStep(
    db,
    actor,
    { labelId: live.id, reason },
    {
      now: options.now,
      providers: deps.providers,
      timeoutMs: options.timeoutMs ?? VOID_TIMEOUT_MS,
      forReturn: true,
    },
  );
  if (status !== "VOIDED") throw new AppError("CONFLICT", "errors.returns.voidRefused");
}
