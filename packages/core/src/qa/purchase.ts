import { ShipFromAddress } from "@woolrus/contracts";
import type { Db, Prisma } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { z } from "zod";
import { shippingErrorFromCause } from "../adapters/shipping/errors";
import {
  type PurchasedLabel,
  type RateRequest,
  type ShipAddress,
  type ShippingProvider,
  withTimeout,
} from "../adapters/shipping/provider";
import { type AdapterFactories, createShippingProviders } from "../adapters/shipping/registry";
import type { ObjectStorage } from "../adapters/storage/storage";
import { recordAudit } from "../audit";
import { resolveShipTo } from "../carriers/address";
import { parcel } from "../carriers/rates";
import { AppError } from "../errors";
import { type Actor, can } from "../permissions";
import { loadSettings } from "../settings/service";
import { buildCustoms, customsLines, customsOrderItemInclude } from "../shipping/customs";
import { lockUnit } from "../workflow/lock";
import { notifyOrderChanged } from "../workflow/notify";
import { transition } from "../workflow/service";
import { isStored } from "./complete";
import { selectedRateSets } from "./shipments";

// The `labels.purchase` job (SPEC-qa "The labels.purchase job"). Complete QA already recorded a
// PURCHASING label per shipment; this buys each one, copies its PDF into our storage and moves the
// order to Ready as the user who pressed the button. The intent is written before every paid call
// (NFR-REL-02), so a retry looks the label up before it can buy twice.

/** One provider call, however long the provider takes to answer. */
export const PURCHASE_TIMEOUT_MS = 30_000;

/** A shipping label is a page or two; anything bigger isn't one. */
export const MAX_PDF_BYTES = 5 * 1024 * 1024;

/** Provider-supplied URLs are fetched over https only (`data:` is what the fake provider hands out). */
export const allowedPdfUrl = (url: string) => url.startsWith("https://") || url.startsWith("data:");

/** The bytes, once they are a PDF of a size a label can have; throws otherwise. */
export function assertPdf(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > MAX_PDF_BYTES) throw new Error("label PDF is too large");
  const magic = new TextDecoder().decode(bytes.subarray(0, 5));
  if (magic !== "%PDF-") throw new Error("label document is not a PDF");
  return bytes;
}

export type PurchaseDeps = { providers: ShippingProvider[]; storage: ObjectStorage };
export type PurchaseOptions = {
  now?: Date;
  timeoutMs?: number;
  /** The job's last try: a label still unresolved is settled instead of left for another retry. */
  finalAttempt?: boolean;
};
export type PurchasePayload = { orderId: string; requestedById: string };

const unknownKey = "errors.qa.purchaseUnknown" satisfies ErrorCode;

type Outcome =
  | { kind: "done" }
  /** Settled for now and not worth retrying: refused, or waiting for a person. */
  | { kind: "settled" }
  /** Worth another attempt: the provider or storage failed in a way that may pass. */
  | { kind: "retry"; error: unknown };

/** The packages a label covers, through its links, in the provider's request order. */
const labelInclude = {
  packages: {
    orderBy: { position: "asc" },
    include: {
      package: {
        include: {
          box: true,
          items: { include: { orderItem: { include: customsOrderItemInclude } } },
        },
      },
    },
  },
} as const satisfies Prisma.ShippingLabelInclude;

type Label = Prisma.ShippingLabelGetPayload<{ include: typeof labelInclude }>;
type LabelPackage = Label["packages"][number]["package"];

/**
 * The reference a label carries: the order number, or for a combined order the lead's number plus
 * how many orders ship with it (`1234+1`), short enough for any carrier (SPEC-combined-orders, open
 * question 1).
 */
async function labelReference(
  db: Db,
  order: { number: string; groupId: string | null },
): Promise<string> {
  if (order.groupId === null) return order.number;
  const members = await db.order.count({ where: { groupId: order.groupId } });
  return members > 1 ? `${order.number}+${members - 1}` : order.number;
}

class Purchase {
  constructor(
    private readonly db: Db,
    private readonly deps: PurchaseDeps,
    private readonly actor: Actor,
    private readonly orderId: string,
    private readonly now: Date,
    private readonly timeoutMs: number,
    private readonly finalAttempt = false,
  ) {}

  /** Tells the screens something about the order changed. */
  private async notify(): Promise<void> {
    const order = await this.db.order.findUnique({
      where: { id: this.orderId },
      select: { status: true },
    });
    if (order) await notifyOrderChanged(this.db, { id: this.orderId, status: order.status });
  }

  /** Refuses the label: `reason` is the provider's own words, when it gave any. */
  private async fail(label: Label, messageKey: ErrorCode, reason?: string): Promise<Outcome> {
    await this.db.shippingLabel.updateMany({
      where: { id: label.id, status: "PURCHASING" },
      data: { status: "PURCHASE_FAILED", error: messageKey, errorReason: reason ?? null },
    });
    await this.notify();
    return { kind: "settled" };
  }

  private async markUnknown(label: Label): Promise<Outcome> {
    await this.db.shippingLabel.updateMany({
      where: { id: label.id, status: "PURCHASING" },
      data: { error: unknownKey },
    });
    await this.notify();
    return { kind: "settled" };
  }

  /** The shipment the provider books from, rebuilt from the label's packages and the order. */
  private async shipment(packages: readonly LabelPackage[]): Promise<RateRequest | ErrorCode> {
    // The lead's: its ship-to serves its combined order (SPEC-combined-orders "QA, rates and labels").
    const order = await this.db.order.findUniqueOrThrow({ where: { id: this.orderId } });
    const to = resolveShipTo({ shippingAddress: order.shipTo, billingAddress: null });
    const from = ShipFromAddress.safeParse((await loadSettings(this.db)).shipFromAddress);
    const sizes = packages.map(parcel);
    if (to.kind !== "complete" || sizes.some((size) => size === null)) {
      return "errors.carriers.packageIncomplete";
    }
    if (!from.success) return "errors.carriers.noShipFrom";
    const shipTo: ShipAddress = to.address;
    const abroad = shipTo.country !== from.data.country;
    const items = packages.flatMap((pkg) => pkg.items);
    const declaration = abroad ? buildCustoms(customsLines(items)) : null;
    if (declaration && !declaration.complete) return "errors.shipping.customsIncomplete";
    return {
      orderNumber: await labelReference(this.db, order),
      shipFrom: from.data,
      shipTo,
      residential: order.shipToResidential ?? !shipTo.company,
      packages: sizes.filter((size) => size !== null),
      items: items.map((item) => ({
        sku: item.orderItem.sku,
        name: item.orderItem.name,
        quantity: item.quantity,
      })),
      ...(declaration && { customs: declaration.customs }),
      services: [],
    };
  }

  /** The selected rate of the rate set covering exactly the label's packages. */
  private async selectedRate(packages: readonly LabelPackage[]) {
    const ids = packages.map((pkg) => pkg.id);
    const sets = await selectedRateSets(this.db, ids);
    const same = (set: { packageIds: readonly string[] }) =>
      set.packageIds.length === ids.length && ids.every((id) => set.packageIds.includes(id));
    return sets.find(same)?.rate;
  }

  /**
   * The provider ids to buy with. Alike shipments are quoted once and the answer copied to each
   * set (SPEC-shipment-plans "Quoting"), so two shipments of one plan can hold the same provider
   * rate, which a provider buying by rate id sells once. A grouping's rate that another of the
   * order's selected shipments also holds is quoted again for this shipment alone; null when that
   * quote no longer offers the service at the selected price or less.
   */
  private async rateIds(
    provider: ShippingProvider,
    rate: NonNullable<Awaited<ReturnType<Purchase["selectedRate"]>>>,
    shipment: RateRequest,
  ): Promise<{ providerRateId?: string; providerShipmentId?: string } | null> {
    const own = {
      providerRateId: rate.providerRateId ?? undefined,
      providerShipmentId: rate.providerShipmentId ?? undefined,
    };
    // Only groupings are copied: a one-box set's rate is its own quote.
    if (!rate.providerRateId) return own;
    if ((await this.db.rateSetPackage.count({ where: { rateSetId: rate.rateSetId } })) < 2) {
      return own;
    }
    const shared = await this.db.shippingRate.count({
      where: {
        id: { not: rate.id },
        selected: true,
        providerRateId: rate.providerRateId,
        rateSet: { orderId: this.orderId },
      },
    });
    if (shared === 0) return own;
    const service = {
      carrierExternalId: rate.carrier.externalId,
      code: rate.service.code,
      providerData: z.record(z.string(), z.unknown()).catch({}).parse(rate.service.providerData),
    };
    const quotes = await withTimeout(
      provider.getRates({ ...shipment, services: [service] }),
      this.timeoutMs,
    );
    const fresh = quotes.find(
      (q) => q.carrierExternalId === service.carrierExternalId && q.serviceCode === service.code,
    );
    // QA and the cost guard approved the selected price: a dearer one is a changed rate.
    if (!fresh?.providerRateId || fresh.amountCents > rate.amountCents) return null;
    return { providerRateId: fresh.providerRateId, providerShipmentId: fresh.providerShipmentId };
  }

  /** Settles one label; never throws, so one package can't stop the others. */
  async settle(label: Label): Promise<Outcome> {
    try {
      if (label.status === "ACTIVE") return await this.copyPdf(label);
      if (label.error === unknownKey) return { kind: "settled" }; // waits for a person
      const packages = label.packages.map((link) => link.package);
      if (packages.length === 0) return await this.fail(label, "errors.carriers.packageIncomplete");
      const provider = this.deps.providers.find((p) => p.id === label.provider);
      if (!provider) return await this.fail(label, "errors.qa.providerUnavailable");

      if (label.purchaseAttemptedAt) {
        // An earlier attempt may have bought it: look before buying, or never buy again.
        if (!provider.capabilities.labelLookup || !provider.findLabel) {
          return await this.markUnknown(label);
        }
        const found = await withTimeout(provider.findLabel(label.idempotencyKey), this.timeoutMs);
        if (found) return await this.bought(label, found);
      }

      const rate = await this.selectedRate(packages);
      if (!rate || (rate.expiresAt && rate.expiresAt <= this.now)) {
        return await this.fail(label, "errors.qa.rateExpired");
      }
      const shipment = await this.shipment(packages);
      if (typeof shipment === "string") return await this.fail(label, shipment);
      const ids = await this.rateIds(provider, rate, shipment);
      if (!ids) return await this.fail(label, "errors.qa.rateExpired");

      // The intent, committed before the paid call. Compare-and-set on what this run read, so a
      // second job racing on the same label sees the claim and doesn't buy: the first run
      // settles it, and the sweep finds it by its idempotency key if that run dies.
      const claimed = await this.db.shippingLabel.updateMany({
        where: {
          id: label.id,
          status: "PURCHASING",
          purchaseAttemptedAt: label.purchaseAttemptedAt,
        },
        data: { purchaseAttemptedAt: this.now },
      });
      if (claimed.count === 0) return { kind: "settled" };
      const purchased = await withTimeout(
        provider.purchaseLabel({
          rate: {
            ...ids,
            carrierExternalId: rate.carrier.externalId,
            serviceCode: rate.service.code,
            providerData: z
              .record(z.string(), z.unknown())
              .catch({})
              .parse(rate.service.providerData),
          },
          shipment: {
            ...shipment,
            services: [
              {
                carrierExternalId: rate.carrier.externalId,
                code: rate.service.code,
                providerData: z
                  .record(z.string(), z.unknown())
                  .catch({})
                  .parse(rate.service.providerData),
              },
            ],
          },
          packageNumbers: packages.map((pkg) => pkg.number),
          idempotencyKey: label.idempotencyKey,
          reference: shipment.orderNumber,
          format: "pdf",
          size: "4x6",
        }),
        this.timeoutMs,
      );
      return await this.bought(label, purchased);
    } catch (cause) {
      // A refusal is final for this label; anything else (provider down, a timeout) may pass.
      const error = shippingErrorFromCause("purchaseLabel", cause);
      if (error.permanent) return await this.fail(label, error.messageKey, error.reason);
      if (this.finalAttempt) return await this.resolveUnfinished(label, error.messageKey);
      return { kind: "retry", error: cause };
    }
  }

  /**
   * The last try ended without an answer. Failed only on the provider's word that no label exists
   * (or when no paid call was ever made); a label that may exist waits for a person.
   */
  private async resolveUnfinished(label: Label, messageKey: ErrorCode): Promise<Outcome> {
    if (!(await this.attempted(label))) return await this.fail(label, messageKey);
    const provider = this.deps.providers.find((p) => p.id === label.provider);
    if (!provider?.capabilities.labelLookup || !provider.findLabel)
      return await this.markUnknown(label);
    try {
      const found = await withTimeout(provider.findLabel(label.idempotencyKey), this.timeoutMs);
      return found ? await this.bought(label, found) : await this.fail(label, messageKey);
    } catch {
      return await this.markUnknown(label);
    }
  }

  /** Whether the intent was committed by the attempt that just failed (the loaded row predates it). */
  private async attempted(label: Label): Promise<boolean> {
    const row = await this.db.shippingLabel.findUnique({
      where: { id: label.id },
      select: { purchaseAttemptedAt: true },
    });
    return row?.purchaseAttemptedAt != null;
  }

  /** Records a bought label, then copies its PDF. */
  private async bought(label: Label, purchased: PurchasedLabel): Promise<Outcome> {
    const url = "url" in purchased.document ? purchased.document.url : null;
    await this.db.$transaction(async (tx) => {
      await tx.shippingLabel.update({
        where: { id: label.id },
        data: {
          status: "ACTIVE",
          providerLabelId: purchased.providerLabelId,
          providerShipmentId: purchased.providerShipmentId ?? label.providerShipmentId,
          trackingNumber: purchased.trackingNumber,
          carrierCode: purchased.carrierCode,
          serviceCode: purchased.serviceCode,
          costCents: purchased.costCents ?? label.quotedAmountCents,
          currency: purchased.currency,
          shipDate: purchased.shipDate,
          purchasedAt: this.now,
          pdfUrl: url,
          error: null,
          errorReason: null,
        },
      });
      // One tracking number per box, in request order (the links' position order).
      for (const [i, link] of label.packages.entries()) {
        const trackingNumber = purchased.packages[i]?.trackingNumber ?? purchased.trackingNumber;
        await tx.shippingLabelPackage.update({
          where: { labelId_packageId: { labelId: label.id, packageId: link.packageId } },
          data: { trackingNumber },
        });
      }
      await recordAudit(tx, this.actor, {
        entityType: "ShippingLabel",
        entityId: label.id,
        action: "label.purchase",
        orderId: this.orderId,
        after: {
          packageIds: label.packages.map((link) => link.packageId),
          trackingNumber: purchased.trackingNumber,
          costCents: purchased.costCents ?? label.quotedAmountCents,
          quotedAmountCents: label.quotedAmountCents,
        },
        at: this.now,
      });
    });
    await this.notify();
    return this.copyPdf({ ...label, status: "ACTIVE", pdfUrl: url }, purchased);
  }

  /** Puts the label's PDF in our storage. A failure is retried; nothing is bought again. */
  private async copyPdf(label: Label, purchased?: PurchasedLabel): Promise<Outcome> {
    try {
      const bytes = await this.pdfBytes(label, purchased);
      const key = `labels/${label.id}.pdf`;
      await this.deps.storage.put(key, bytes, "application/pdf");
      await this.db.shippingLabel.update({ where: { id: label.id }, data: { storageKey: key } });
      await this.notify();
      return { kind: "done" };
    } catch (error) {
      return { kind: "retry", error };
    }
  }

  /** What we store as the label: a PDF, of a size a label can have. */
  private async pdfBytes(label: Label, purchased?: PurchasedLabel): Promise<Uint8Array> {
    return assertPdf(await this.pdfSource(label, purchased));
  }

  private async pdfSource(label: Label, purchased?: PurchasedLabel): Promise<Uint8Array> {
    if (purchased && "pdf" in purchased.document) return purchased.document.pdf;
    let url = purchased && "url" in purchased.document ? purchased.document.url : label.pdfUrl;
    if (!url) {
      // The bytes came with the purchase and weren't kept: ask the provider for the label again.
      const provider = this.deps.providers.find((p) => p.id === label.provider);
      const found = await provider?.findLabel?.(label.idempotencyKey);
      if (!found) throw new Error("no PDF source for the label");
      if ("pdf" in found.document) return found.document.pdf;
      url = found.document.url;
    }
    if (!allowedPdfUrl(url)) throw new Error("label PDF URL is not https");
    const response = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!response.ok) throw new Error(`label PDF download failed: ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_PDF_BYTES) throw new Error("label PDF is too large");
    return new Uint8Array(await response.arrayBuffer());
  }

  /** QA → Ready as the requester, once every package has its label stored. Never throws for a refusal. */
  async finish(requestedById: string): Promise<void> {
    const user = await this.db.user.findUnique({ where: { id: requestedById } });
    if (!user?.active) return;
    const actor: Actor = { userId: user.id, roles: user.roles, stationId: null };
    if (!can(actor, "order.qa")) return;

    await this.db.$transaction(async (tx) => {
      // The whole combined order: the move below takes every member with it.
      const { order } = await lockUnit(tx, this.orderId);
      if (order.status !== "QA" || order.claimedById !== user.id) return;
      const packages = await tx.package.findMany({
        where: { orderId: this.orderId },
        select: {
          labelLinks: {
            where: { live: true },
            select: { label: { select: { status: true, storageKey: true } } },
          },
        },
      });
      if (
        packages.length === 0 ||
        !packages.every(
          (p) => p.labelLinks.length > 0 && p.labelLinks.every(({ label }) => isStored(label)),
        )
      ) {
        return;
      }
      try {
        await transition(
          tx,
          actor,
          {
            orderId: this.orderId,
            expectedVersion: order.version,
            to: "READY",
            kind: "completeQa",
          },
          { now: this.now, ignoreClaimExpiry: true },
        );
      } catch (error) {
        // Held, a critical issue, a takeover: the labels stay and the next Complete QA moves it.
        if (!(error instanceof AppError)) throw error;
      }
    });
  }
}

/**
 * One `labels.purchase` run for an order. Throws, so pg-boss retries, when a label's outcome may
 * still change (the provider was unavailable, or a PDF copy failed); a refusal is final for that
 * label and doesn't throw.
 */
export async function purchaseLabels(
  db: Db,
  deps: PurchaseDeps,
  { orderId, requestedById }: PurchasePayload,
  { now = new Date(), timeoutMs = PURCHASE_TIMEOUT_MS, finalAttempt = false }: PurchaseOptions = {},
): Promise<void> {
  const requester = await db.user.findUnique({ where: { id: requestedById } });
  const actor: Actor = {
    userId: requestedById,
    roles: requester?.roles ?? [],
    stationId: null,
  };
  const run = new Purchase(db, deps, actor, orderId, now, timeoutMs, finalAttempt);

  const labels = await db.shippingLabel.findMany({
    where: {
      orderId,
      OR: [{ status: "PURCHASING" }, { status: "ACTIVE", storageKey: null }],
    },
    include: labelInclude,
    orderBy: { createdAt: "asc" },
  });
  const outcomes = await Promise.all(labels.map((label) => run.settle(label)));

  const retry = outcomes.find((o) => o.kind === "retry");
  if (retry) throw retry.error;
  await run.finish(requestedById);
}

export type PurchaseJobOptions = {
  adapters?: AdapterFactories;
  storage: ObjectStorage;
  finalAttempt?: boolean;
};

/** The worker's handler: the enabled providers, then `purchaseLabels`. */
export async function runLabelsPurchaseJob(
  db: Db,
  payload: PurchasePayload,
  { adapters, storage, finalAttempt }: PurchaseJobOptions,
): Promise<void> {
  const providers = await createShippingProviders(db, adapters);
  await purchaseLabels(db, { providers, storage }, payload, { finalAttempt });
}
