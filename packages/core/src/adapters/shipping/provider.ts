// The one way core talks to a shipping provider (SPEC-carriers "The seam"). Units at this boundary
// are ours: money in integer cents, weights in ounces, dimensions in inches, times as Dates.
// Adapters convert to and from the provider's units, and throw only `ShippingError`.

export const providerIds = ["SHIPSTATION", "BRIDGE_SOURCE"] as const; // Prisma enum ShippingProviderId
export type ProviderId = (typeof providerIds)[number];

/** A provider's whole `getRates` for one shipment, however many calls it makes inside. */
export const PROVIDER_TIMEOUT_MS = 20_000;

/**
 * `work`, or a `TimeoutError` after `ms` (which `shippingErrorFromCause` reads as `timeout`). The
 * call itself isn't cancelled: its late answer is dropped.
 */
export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DOMException("provider call timed out", "TimeoutError")),
      ms,
    );
  });
  work.catch(() => {}); // a late failure after the timeout isn't anyone's to handle
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a provider can do. Missing capabilities are skipped for that provider, never an error. */
export type ProviderCapabilities = {
  addressValidation: boolean;
  /**
   * Look a label up at the provider: by our idempotency key (`findLabel`), so `qa` can reconcile a
   * purchase whose response was lost, and by its id (`getLabelStatus`) to see if it was voided there.
   */
  labelLookup: boolean;
  void: boolean;
  manifests: boolean;
  /**
   * Can buy a label. A provider that can only quote (Bridge Source before booking is on) has its
   * rates stored and shown but never selected.
   */
  purchase: boolean;
  /**
   * Can buy a prepaid return label: a label from the customer back to the warehouse
   * (SPEC-returns "Return labels"). Return rates are asked only of providers with it.
   */
  returnLabels: boolean;
};

/**
 * Whether a provider account can buy labels, from what is stored about it: ShipStation always,
 * Bridge Source once `config.bookingEnabled` is set. Reads derive `quoteOnly` from this, so no
 * column carries it.
 */
export function providerCanPurchase(id: ProviderId, config: unknown): boolean {
  if (id !== "BRIDGE_SOURCE") return true;
  return (
    typeof config === "object" &&
    config !== null &&
    (config as Record<string, unknown>).bookingEnabled === true
  );
}

/** Adapter-only data stored with a service (`CarrierService.providerData`). */
export type ProviderData = Record<string, unknown>;

export type ProviderService = {
  code: string;
  name: string;
  domestic: boolean;
  international: boolean;
  providerData: ProviderData;
};

export type ProviderCarrier = {
  externalId: string;
  /** The carrier's own code (`ups`, `usps`): what tracking shows and the Woo push sends. */
  code: string;
  name: string;
  /** What the provider says to tell several accounts of one carrier apart. */
  nickname?: string;
  /** The account number's last 4 characters; the whole number is never kept. */
  accountSuffix?: string;
  /** Labels are paid from the provider's balance, not billed to the carrier account. */
  billedByProvider?: boolean;
  services: ProviderService[];
};

/** A complete postal address (ship-from, or a ship-to that passed resolution). */
export type ShipAddress = {
  name: string;
  company?: string;
  phone?: string;
  email?: string;
  address1: string;
  address2?: string;
  city: string;
  state: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
};

export type AddressCheck = {
  status: "verified" | "corrected" | "warning" | "error";
  /** The provider's normalised address, when it has one. */
  address?: ShipAddress;
  residential?: boolean;
  messages: string[];
};

/** A customs declaration for an international package (SPEC-shipping "Customs"), one item per package row. */
export type CustomsDeclaration = {
  contents: "merchandise";
  nonDelivery: "return_to_sender";
  items: {
    sku: string | null;
    description: string;
    quantity: number;
    valueCents: number;
    currency: string;
    hsCode: string;
    countryOfOrigin: string;
    weightOz?: number;
  }[];
};

/** One box of a shipment, as the provider sees it. */
export type Parcel = { lengthIn: number; widthIn: number; heightIn: number; weightOz: number };

export type RateRequest = {
  orderNumber: string;
  shipFrom: ShipAddress;
  shipTo: ShipAddress;
  residential: boolean;
  /**
   * The shipment's boxes, 1…n, in package-number order (SPEC-shipment-plans "Provider seam"). A
   * provider that won't carry several boxes in one shipment refuses as `rejected` or returns no rate.
   */
  packages: Parcel[];
  /** Every package's items. */
  items: { sku: string | null; name: string; quantity: number }[];
  /** Set when the package ships abroad; the fakes refuse an international purchase without it. */
  customs?: CustomsDeclaration;
  /** Only enabled carriers and services (FR-SHIP-02). */
  services: { carrierExternalId: string; code: string; providerData: ProviderData }[];
  /**
   * Quotes only, never bought: the provider keeps nothing about the request. Rate Lab sets it, as
   * ShipStation otherwise leaves a pending shipment in the account per quote (SPEC-rate-lab).
   */
  quick?: boolean;
};

export type ProviderRate = {
  /** ShipStation buys from a rate id; Bridge Source has none. */
  providerRateId?: string;
  providerShipmentId?: string;
  carrierExternalId: string;
  serviceCode: string;
  serviceName: string;
  amountCents: number;
  currency: string;
  deliveryDays?: number;
  estimatedDeliveryAt?: Date;
  guaranteed: boolean;
  trackable: boolean;
  /** The provider's own expiry; the rate fetch applies `RATE_TTL_HOURS` when it has none. */
  expiresAt?: Date;
};

export type PurchaseInput = {
  rate: {
    providerRateId?: string;
    providerShipmentId?: string;
    carrierExternalId: string;
    serviceCode: string;
    providerData: ProviderData;
  };
  /** Rebuilt by `qa` from the package and ship-to; a provider without rate ids books from it. */
  shipment: RateRequest;
  /**
   * The order's package numbers the shipment covers, one per `shipment.packages` entry; providers
   * ignore them, the fakes use them for dev triggers.
   */
  packageNumbers: number[];
  idempotencyKey: string;
  /** Printed on the label: the order number, or a return's RMA number. */
  reference: string;
  /**
   * A return label (SPEC-returns): `shipment.shipFrom` is the customer and `shipment.shipTo` the
   * warehouse, and the provider marks the label as a return.
   */
  isReturn?: boolean;
  format: "pdf";
  size: "4x6";
};

export type PurchasedLabel = {
  providerLabelId: string;
  providerShipmentId?: string;
  /** The shipment's master tracking number (ShipStation: the first package's). */
  trackingNumber: string;
  /** One per requested package, in request order. A one-box label has one, equal to `trackingNumber`. */
  packages: { trackingNumber: string }[];
  carrierCode: string;
  serviceCode: string;
  costCents?: number;
  currency: string;
  document: { url: string } | { pdf: Uint8Array };
  shipDate: Date;
};

/** A provider's end-of-day manifest (SCAN form) for one carrier account and ship date. */
export type ProviderManifest = {
  providerManifestId: string;
  providerLabelIds: string[];
  document: { url: string } | { pdf: Uint8Array };
};

/** Where a bought label stands at its provider; one still processing there is `active`. */
export type ProviderLabelStatus = "active" | "voided" | "notFound";

export interface ShippingProvider {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;
  /** Set only by the fake adapters, so the quote log can flag their quotes (SPEC-rate-history). */
  readonly fake?: true;
  /** Succeeds when the credentials are accepted. */
  ping(): Promise<void>;
  listCarriers(): Promise<ProviderCarrier[]>;
  validateAddress?(address: ShipAddress): Promise<AddressCheck>;
  getRates(request: RateRequest): Promise<ProviderRate[]>;
  purchaseLabel(input: PurchaseInput): Promise<PurchasedLabel>;
  findLabel?(idempotencyKey: string): Promise<PurchasedLabel | null>;
  /** `approved: false` is the provider declining, returned rather than thrown. */
  voidLabel?(providerLabelId: string): Promise<{ approved: boolean; message?: string }>;
  /** Only providers with the `labelLookup` capability (SPEC-shipping "Check at provider"). */
  getLabelStatus?(providerLabelId: string): Promise<ProviderLabelStatus>;
  /** Manifests these labels; only providers with the `manifests` capability. `shipDate` is YYYY-MM-DD. */
  createManifest?(input: {
    carrierExternalId: string;
    shipDate: string;
    providerLabelIds: string[];
  }): Promise<ProviderManifest>;
  /** The manifests already made for this account and day, so a lost response is never repeated. */
  findManifests?(input: {
    carrierExternalId: string;
    shipDate: string;
  }): Promise<ProviderManifest[]>;
}
