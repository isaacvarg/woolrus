import type { SimulatedFailure } from "./contract";
import { ShippingError, shippingErrorFromCause, shippingErrorFromStatus } from "./errors";
import type {
  AddressCheck,
  CustomsDeclaration,
  ProviderCapabilities,
  ProviderCarrier,
  ProviderId,
  ProviderLabelStatus,
  ProviderManifest,
  ProviderRate,
  PurchasedLabel,
  PurchaseInput,
  RateRequest,
  ShipAddress,
  ShippingProvider,
} from "./provider";

// In-memory providers for dev, unit tests and Playwright, in the two shapes the seam has to carry
// (SPEC-carriers "The seam"): one like ShipStation (every service in one call, rate ids, address
// validation, buys from the rate id) and one like Bridge Source (one quote per service, no rate id,
// books from the shipment, no address validation). Prices are deterministic. Rate ids encode what
// they quote, so a label can be bought in another process than the one that fetched the rate.
// Part of each service's base price is a per-shipment surcharge, so several boxes on one label cost
// less than the same boxes on a label each (SPEC-shipment-plans).

export type FakeProviderOptions = {
  /** Any value `"invalid"` makes every call fail as unauthorized. */
  credentials?: Record<string, string>;
  /** Added to every request the provider makes. */
  latencyMs?: number;
  /** Bought labels, by idempotency key. Pass one to share labels between instances. */
  labels?: Map<string, FakeLabel>;
  /** Made manifests. Pass one to share them between instances. */
  manifests?: FakeManifest[];
  /** The Bridge-Source-shaped fake can quote but not buy (stage 1); the other ignores it. */
  quoteOnly?: boolean;
};

export type FakeManifest = ProviderManifest & { carrierExternalId: string; shipDate: string };

export type FakeLabel = PurchasedLabel & {
  idempotencyKey: string;
  voided: boolean;
  /** The provider declines to void it (`VOID-REJECT-<n>` in the ship-to line 2). */
  voidRejected: boolean;
  /** Bought as a return label, and the reference it carries. */
  isReturn: boolean;
  reference: string;
};

/** One request the fake made, as the real provider would see it. */
export type FakeRequest = {
  operation: string;
  carrierExternalId?: string;
  serviceCode?: string;
  /** The declaration the request carried. */
  customs?: CustomsDeclaration;
  /** How many boxes a rate request carried. */
  parcelCount?: number;
};

type CatalogService = {
  code: string;
  name: string;
  domestic: boolean;
  international: boolean;
  baseCents: number;
  perOzCents: number;
  days: number;
  guaranteed: boolean;
};
type CatalogCarrier = {
  externalId: string;
  code: string;
  name: string;
  services: CatalogService[];
};

const UNAUTHORIZED_CREDENTIAL = "invalid";
/** Charged once per shipment, inside every service's base price: a box added to a shipment doesn't pay it again. */
export const FAKE_SHIPMENT_SURCHARGE_CENTS = 200;
const BRIDGE_QUOTE_CONCURRENCY = 4;

abstract class FakeProvider implements ShippingProvider {
  abstract readonly id: ProviderId;
  abstract readonly capabilities: ProviderCapabilities;
  readonly fake = true as const;
  readonly requests: FakeRequest[] = [];

  protected readonly labels: Map<string, FakeLabel>;
  protected readonly manifests: FakeManifest[];
  #loseManifest = false;
  readonly #credentials: Record<string, string>;
  readonly #latencyMs: number;
  #failures: SimulatedFailure[] = [];

  constructor(
    protected readonly catalog: CatalogCarrier[],
    options: FakeProviderOptions,
  ) {
    this.#credentials = options.credentials ?? {};
    this.#latencyMs = options.latencyMs ?? 0;
    this.labels = options.labels ?? new Map();
    this.manifests = options.manifests ?? [];
  }

  /** The next manifest is made but its response is lost (a timeout), so the retry has to look it up. */
  loseNextManifestResponse(): void {
    this.#loseManifest = true;
  }

  protected takeManifestLoss(): boolean {
    const lost = this.#loseManifest;
    this.#loseManifest = false;
    return lost;
  }

  /** Makes the next `times` requests fail the way the provider's transport would. */
  failNext(failure: SimulatedFailure, times = 1): void {
    for (let i = 0; i < times; i++) this.#failures.push(failure);
  }

  async ping(): Promise<void> {
    await this.request({ operation: "ping" });
  }

  async listCarriers(): Promise<ProviderCarrier[]> {
    await this.request({ operation: "listCarriers" });
    return this.catalog.map((carrier) => ({
      externalId: carrier.externalId,
      code: carrier.code,
      name: carrier.name,
      services: carrier.services.map((service) => ({
        code: service.code,
        name: service.name,
        domestic: service.domestic,
        international: service.international,
        providerData: this.providerData(service),
      })),
    }));
  }

  abstract getRates(request: RateRequest): Promise<ProviderRate[]>;
  abstract purchaseLabel(input: PurchaseInput): Promise<PurchasedLabel>;

  protected providerData(_service: CatalogService): Record<string, unknown> {
    return {};
  }

  /** One round trip: latency, then a queued failure or a credentials check. */
  protected async request(request: FakeRequest): Promise<void> {
    this.requests.push(request);
    if (this.#latencyMs > 0) await new Promise((r) => setTimeout(r, this.#latencyMs));
    const failure = this.#failures.shift();
    if (failure === "network") {
      throw shippingErrorFromCause(request.operation, new TypeError("fetch failed"));
    }
    if (failure === "timeout") {
      throw shippingErrorFromCause(
        request.operation,
        new DOMException("The operation timed out", "TimeoutError"),
      );
    }
    if (failure !== undefined) {
      throw shippingErrorFromStatus(request.operation, failure, `fake_${failure}`);
    }
    if (Object.values(this.#credentials).includes(UNAUTHORIZED_CREDENTIAL)) {
      throw shippingErrorFromStatus(request.operation, 401, "invalid_credentials");
    }
  }

  /**
   * The catalog service a request names, if it ships to that country and takes that many boxes.
   * Dev trigger: `NO-MULTI-<service code>` in the ship-to's second line makes that service quote no
   * rate for a shipment of 2+ boxes, as a carrier without multi-package shipments does.
   * `MAX-BOXES-<n>` makes every service quote no rate for a shipment of more than n boxes, as a
   * carrier with a box limit does (the dev seed's 3-box order, so its cheapest plan groups two).
   */
  protected service(
    request: RateRequest,
    carrierExternalId: string,
    code: string,
  ): { carrier: CatalogCarrier; service: CatalogService } | null {
    const carrier = this.catalog.find((c) => c.externalId === carrierExternalId);
    const service = carrier?.services.find((s) => s.code === code);
    if (!carrier || !service) return null;
    const domestic = request.shipTo.country === request.shipFrom.country;
    if (!(domestic ? service.domestic : service.international)) return null;
    const noMulti: string[] =
      (request.shipTo.address2 ?? "").match(/NO-MULTI-[A-Za-z0-9_]+/g) ?? [];
    if (request.packages.length > 1 && noMulti.includes(`NO-MULTI-${code}`)) return null;
    const maxBoxes = /MAX-BOXES-(\d+)/.exec(request.shipTo.address2 ?? "")?.[1];
    if (maxBoxes !== undefined && request.packages.length > Number(maxBoxes)) return null;
    return { carrier, service };
  }

  /** The surcharge once, then each box's share of the base and its weight. One box: base + weight. */
  protected price(service: CatalogService, request: RateRequest): number {
    const perBox = service.baseCents - FAKE_SHIPMENT_SURCHARGE_CENTS;
    return request.packages.reduce(
      (sum, parcel) => sum + perBox + service.perOzCents * Math.ceil(parcel.weightOz),
      FAKE_SHIPMENT_SURCHARGE_CENTS,
    );
  }

  #slowed = new Set<string>();

  /**
   * Dev and e2e triggers in the ship-to's second line: `FAIL-BUY-<n>` refuses the label covering
   * package `n` as `notOffered`; `SLOW-BUY` buys the label but loses the first response (a timeout), so the
   * retry has to find it by its idempotency key instead of buying again. `VOID-REJECT-<n>` makes the
   * provider decline to void the label covering package `n` (see `newLabel`).
   */
  protected purchaseTrigger(input: PurchaseInput): "slow" | undefined {
    const line = input.shipment.shipTo.address2 ?? "";
    const failing = /FAIL-BUY-(\d+)/.exec(line)?.[1];
    if (failing !== undefined && input.packageNumbers.includes(Number(failing))) {
      throw new ShippingError(
        "notOffered",
        "purchaseLabel 422 service_not_offered",
        422,
        "The service is not available for this shipment.",
      );
    }
    return line.includes("SLOW-BUY") && !this.#slowed.has(input.idempotencyKey)
      ? "slow"
      : undefined;
  }

  /** A provider can't book an international shipment without a declaration. */
  protected requireCustoms({ shipment }: PurchaseInput): void {
    if (shipment.shipTo.country !== shipment.shipFrom.country && !shipment.customs) {
      throw new ShippingError("rejected", "purchaseLabel 422 customs_required", 422);
    }
  }

  /** Throws the lost response after the label was bought, once per key. */
  protected loseResponse(input: PurchaseInput): never {
    this.#slowed.add(input.idempotencyKey);
    throw shippingErrorFromCause(
      "purchaseLabel",
      new DOMException("The operation timed out", "TimeoutError"),
    );
  }

  /** Whether the provider will decline to void this package's label. */
  protected voidRejects(input: PurchaseInput): boolean {
    const rejected = /VOID-REJECT-(\d+)/.exec(input.shipment.shipTo.address2 ?? "")?.[1];
    return rejected !== undefined && input.packageNumbers.includes(Number(rejected));
  }

  protected newLabel(
    input: PurchaseInput,
    fields: Pick<
      PurchasedLabel,
      "providerLabelId" | "document" | "costCents" | "providerShipmentId"
    >,
  ): FakeLabel {
    const packages = input.shipment.packages.map(() => ({ trackingNumber: `FAKE${digits(18)}` }));
    const label: FakeLabel = {
      ...fields,
      trackingNumber: packages[0]?.trackingNumber ?? `FAKE${digits(18)}`,
      packages,
      carrierCode:
        this.catalog.find((c) => c.externalId === input.rate.carrierExternalId)?.code ??
        input.rate.carrierExternalId,
      serviceCode: input.rate.serviceCode,
      currency: "USD",
      shipDate: startOfDay(new Date()),
      idempotencyKey: input.idempotencyKey,
      voided: false,
      voidRejected: this.voidRejects(input),
      isReturn: input.isReturn === true,
      reference: input.reference,
    };
    this.labels.set(input.idempotencyKey, label);
    return label;
  }

  protected label({
    idempotencyKey,
    voided,
    voidRejected,
    isReturn,
    reference,
    ...label
  }: FakeLabel): PurchasedLabel {
    return label;
  }

  /** The label bought with this key, as the fake keeps it (tests read `isReturn` and `reference`). */
  bought(idempotencyKey: string): FakeLabel | undefined {
    return this.labels.get(idempotencyKey);
  }
}

/** Shaped like ShipStation API v2. */
export class FakeShipStationProvider extends FakeProvider {
  readonly id = "SHIPSTATION" as const;
  /** Voided labels that this instance didn't buy. */
  readonly #voidedElsewhere = new Set<string>();
  readonly capabilities = {
    addressValidation: true,
    labelLookup: true,
    void: true,
    manifests: true,
    purchase: true,
    returnLabels: true,
  };

  constructor(options: FakeProviderOptions = {}) {
    super(
      [
        {
          externalId: "se-demo-ground",
          code: "demo_ground",
          name: "Demo Ground",
          services: [
            service("demo_ground", "Demo Ground", "domestic", 450, 12, 5),
            service("demo_ground_saver", "Demo Ground Saver", "domestic", 395, 14, 7),
          ],
        },
        {
          externalId: "se-demo-express",
          code: "demo_express",
          name: "Demo Express",
          services: [
            service("demo_express", "Demo Express", "domestic", 1250, 20, 2, true),
            service(
              "demo_express_intl",
              "Demo Express International",
              "international",
              3200,
              40,
              6,
            ),
          ],
        },
      ],
      options,
    );
  }

  /** Corrects any address line containing "Street"; a postal code of 00000 doesn't exist. */
  async validateAddress(address: ShipAddress): Promise<AddressCheck> {
    await this.request({ operation: "validateAddress" });
    const residential = !address.company;
    if (address.postalCode === "00000") {
      return { status: "error", messages: ["Address not found."] };
    }
    const fix = (line?: string) => line?.replace(/\bStreet\b/g, "St");
    const corrected = {
      ...address,
      address1: fix(address.address1) ?? "",
      address2: fix(address.address2),
    };
    if (address.address2 === undefined) delete corrected.address2;
    if (corrected.address1 !== address.address1 || corrected.address2 !== address.address2) {
      return {
        status: "corrected",
        address: corrected,
        residential,
        messages: ["Street abbreviated."],
      };
    }
    return { status: "verified", address, residential, messages: [] };
  }

  /** Every requested service in one call, each with a rate id. */
  async getRates(request: RateRequest): Promise<ProviderRate[]> {
    await this.request({
      operation: "getRates",
      customs: request.customs,
      parcelCount: request.packages.length,
    });
    const shipmentId = `se-shp-${crypto.randomUUID()}`;
    return request.services.flatMap(({ carrierExternalId, code }) => {
      const match = this.service(request, carrierExternalId, code);
      if (!match) return [];
      const amountCents = this.price(match.service, request);
      return [
        {
          // Unique per quote, as ShipStation's are; the purchase reads the price back from it.
          providerRateId: `se-rate:${carrierExternalId}:${code}:${amountCents}:${shipmentId}`,
          providerShipmentId: shipmentId,
          carrierExternalId,
          serviceCode: code,
          serviceName: match.service.name,
          amountCents,
          currency: "USD",
          deliveryDays: match.service.days,
          estimatedDeliveryAt: addDays(startOfDay(new Date()), match.service.days),
          guaranteed: match.service.guaranteed,
          trackable: true,
        },
      ];
    });
  }

  /** Buys from the rate id; the same idempotency key returns the label already bought. */
  async purchaseLabel(input: PurchaseInput): Promise<PurchasedLabel> {
    await this.request({ operation: "purchaseLabel", customs: input.shipment.customs });
    this.requireCustoms(input);
    const existing = this.labels.get(input.idempotencyKey);
    if (existing) return this.label(existing);
    const slow = this.purchaseTrigger(input);
    const [prefix, carrierExternalId, code, amount] = (input.rate.providerRateId ?? "").split(":");
    const known = this.catalog
      .find((c) => c.externalId === carrierExternalId)
      ?.services.some((s) => s.code === code);
    if (prefix !== "se-rate" || !known || !amount) {
      throw shippingErrorFromStatus("purchaseLabel", 400, "rate_not_found");
    }
    const id = `se-label-${crypto.randomUUID()}`;
    const bought = this.newLabel(input, {
      providerLabelId: id,
      providerShipmentId: input.rate.providerShipmentId,
      costCents: Number(amount),
      document: {
        url: `data:application/pdf;base64,${btoa(fakeLabelPdf(id, input.shipment.packages.length))}`,
      },
    });
    if (slow) this.loseResponse(input);
    return this.label(bought);
  }

  async findLabel(idempotencyKey: string): Promise<PurchasedLabel | null> {
    await this.request({ operation: "findLabel" });
    const label = this.labels.get(idempotencyKey);
    return label ? this.label(label) : null;
  }

  /** Declines a label that is already voided, as ShipStation answers `approved: false`. */
  async voidLabel(providerLabelId: string): Promise<{ approved: boolean; message?: string }> {
    await this.request({ operation: "voidLabel" });
    const label = [...this.labels.values()].find((l) => l.providerLabelId === providerLabelId);
    if (label?.voided) return { approved: false, message: "Label already voided." };
    if (label?.voidRejected) return { approved: false, message: "The carrier won't void it." };
    this.voidOutside(providerLabelId);
    return { approved: true };
  }

  /** Test hook: voids the label as if someone did it in the provider's own screens. */
  voidOutside(providerLabelId: string): void {
    const label = [...this.labels.values()].find((l) => l.providerLabelId === providerLabelId);
    if (label) label.voided = true;
    else this.#voidedElsewhere.add(providerLabelId);
  }

  /**
   * A label this process didn't buy (the worker did, or a fixture) is active unless voided here. Dev
   * and e2e triggers, as `voidOutside` can't reach another process: an id starting `se-voided-` was
   * voided outside, and one starting `se-missing-` isn't known to the provider.
   */
  async getLabelStatus(providerLabelId: string): Promise<ProviderLabelStatus> {
    await this.request({ operation: "getLabelStatus" });
    if (providerLabelId.startsWith("se-missing-")) return "notFound";
    const label = [...this.labels.values()].find((l) => l.providerLabelId === providerLabelId);
    const voided =
      label?.voided ||
      this.#voidedElsewhere.has(providerLabelId) ||
      providerLabelId.startsWith("se-voided-");
    return voided ? "voided" : "active";
  }

  async createManifest(input: {
    carrierExternalId: string;
    shipDate: string;
    providerLabelIds: string[];
  }): Promise<ProviderManifest> {
    await this.request({ operation: "createManifest", carrierExternalId: input.carrierExternalId });
    if (input.providerLabelIds.length === 0) {
      throw shippingErrorFromStatus("createManifest", 400, "field_value_required");
    }
    const id = `se-manifest-${crypto.randomUUID()}`;
    const manifest: FakeManifest = {
      providerManifestId: id,
      providerLabelIds: [...input.providerLabelIds],
      document: { pdf: new TextEncoder().encode(fakeLabelPdf(id).replace("LABEL", "MANIFEST")) },
      carrierExternalId: input.carrierExternalId,
      shipDate: input.shipDate,
    };
    this.manifests.push(manifest);
    if (this.takeManifestLoss()) {
      throw shippingErrorFromCause(
        "createManifest",
        new DOMException("The operation timed out", "TimeoutError"),
      );
    }
    return this.manifest(manifest);
  }

  async findManifests(input: {
    carrierExternalId: string;
    shipDate: string;
  }): Promise<ProviderManifest[]> {
    await this.request({ operation: "findManifests", carrierExternalId: input.carrierExternalId });
    return this.manifests
      .filter(
        (m) => m.carrierExternalId === input.carrierExternalId && m.shipDate === input.shipDate,
      )
      .map((m) => this.manifest(m));
  }

  private manifest({ carrierExternalId, shipDate, ...manifest }: FakeManifest): ProviderManifest {
    return manifest;
  }
}

/** Shaped like Bridge Source's REST and CORE APIs. */
export class FakeBridgeSourceProvider extends FakeProvider {
  readonly id = "BRIDGE_SOURCE" as const;
  readonly capabilities: ProviderCapabilities;

  constructor(options: FakeProviderOptions = {}) {
    super(
      [
        {
          externalId: "DEMOGND",
          code: "demo_ground",
          name: "Demo Ground",
          services: [
            service("GND", "Demo Ground", "domestic", 430, 13, 5),
            service("GNDECO", "Demo Ground Economy", "domestic", 410, 13, 8),
          ],
        },
        {
          externalId: "DEMOEXP",
          code: "demo_express",
          name: "Demo Express",
          services: [
            service("EXP", "Demo Express", "domestic", 1290, 18, 2, true),
            service("EXPINTL", "Demo Express International", "international", 3050, 42, 6),
          ],
        },
      ],
      options,
    );
    this.capabilities = {
      addressValidation: false,
      labelLookup: false,
      void: true,
      manifests: false,
      purchase: options.quoteOnly !== true,
      // Bridge Source can't make return labels (SPEC-returns "Adapter additions").
      returnLabels: false,
    };
  }

  protected override providerData(): Record<string, unknown> {
    return { packageTypeCode: "CUSTOM" };
  }

  /** One quote per service, a few at a time; quotes carry no rate id, estimate or expiry. */
  async getRates(request: RateRequest): Promise<ProviderRate[]> {
    const rates: ProviderRate[] = [];
    const queue = [...request.services];
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const rate = await this.#quote(request, next);
        if (rate) rates.push(rate);
      }
    };
    await Promise.all(Array.from({ length: BRIDGE_QUOTE_CONCURRENCY }, worker));
    return rates;
  }

  async #quote(
    request: RateRequest,
    { carrierExternalId, code, providerData }: RateRequest["services"][number],
  ): Promise<ProviderRate | null> {
    await this.request({
      operation: "getRates",
      carrierExternalId,
      serviceCode: code,
      customs: request.customs,
      parcelCount: request.packages.length,
    });
    if (!providerData.packageTypeCode) {
      throw shippingErrorFromStatus("getRates", 422, "PACKAGE_TYPE_REQUIRED");
    }
    const match = this.service(request, carrierExternalId, code);
    if (!match) return null;
    return {
      carrierExternalId,
      serviceCode: code,
      serviceName: match.service.name,
      amountCents: this.price(match.service, request),
      currency: "USD",
      guaranteed: match.service.guaranteed,
      trackable: true,
    };
  }

  /** Books from the full shipment; the label PDF comes back as bytes. */
  async purchaseLabel(input: PurchaseInput): Promise<PurchasedLabel> {
    if (!this.capabilities.purchase) {
      throw new ShippingError("rejected", "bookingDisabled");
    }
    await this.request({ operation: "purchaseLabel", customs: input.shipment.customs });
    this.requireCustoms(input);
    const slow = this.purchaseTrigger(input);
    const match = this.service(
      input.shipment,
      input.rate.carrierExternalId,
      input.rate.serviceCode,
    );
    if (!match || !input.rate.providerData.packageTypeCode) {
      throw shippingErrorFromStatus("purchaseLabel", 422, "INVALID_SERVICE");
    }
    const bookNumber = `BS${digits(10)}`;
    const bought = this.newLabel(input, {
      providerLabelId: bookNumber,
      costCents: this.price(match.service, input.shipment),
      document: {
        pdf: new TextEncoder().encode(fakeLabelPdf(bookNumber, input.shipment.packages.length)),
      },
    });
    if (slow) this.loseResponse(input);
    return this.label(bought);
  }

  async voidLabel(providerLabelId: string): Promise<{ approved: boolean; message?: string }> {
    await this.request({ operation: "voidLabel" });
    const label = [...this.labels.values()].find((l) => l.providerLabelId === providerLabelId);
    if (label?.voidRejected) return { approved: false, message: "The carrier won't void it." };
    if (label) label.voided = true;
    return { approved: true };
  }
}

/** Builds the fake standing in for a provider's adapter. */
export function createFakeShippingProvider(
  id: ProviderId,
  options: FakeProviderOptions = {},
): FakeShipStationProvider | FakeBridgeSourceProvider {
  return id === "SHIPSTATION"
    ? new FakeShipStationProvider(options)
    : new FakeBridgeSourceProvider(options);
}

export function isFakeShippingProvider(provider: ShippingProvider): boolean {
  return provider instanceof FakeProvider;
}

function service(
  code: string,
  name: string,
  scope: "domestic" | "international",
  baseCents: number,
  perOzCents: number,
  days: number,
  guaranteed = false,
): CatalogService {
  return {
    code,
    name,
    domestic: scope === "domestic",
    international: scope === "international",
    baseCents,
    perOzCents,
    days,
    guaranteed,
  };
}

function digits(count: number): string {
  return Array.from({ length: count }, () => Math.floor(Math.random() * 10)).join("");
}

function startOfDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * A PDF reading "FAKE LABEL <id>", one page per box (a multi-package label prints a page per
 * package), small but valid enough for a viewer.
 */
export function fakeLabelPdf(id: string, pages = 1): string {
  const text = `FAKE LABEL ${id}`.replace(/[()\\]/g, "");
  const count = Math.max(1, pages);
  // Objects: 1 catalog, 2 pages, 3 font, then a page and its content stream per box.
  const kids = Array.from({ length: count }, (_, i) => `${4 + 2 * i} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${count} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let i = 0; i < count; i++) {
    const label = count === 1 ? text : `${text} ${i + 1}/${count}`;
    const stream = `BT /F1 18 Tf 36 200 Td (${label}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 288 432] /Contents ${5 + 2 * i} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}
