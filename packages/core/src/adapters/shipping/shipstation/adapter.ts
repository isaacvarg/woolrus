import type { z } from "zod";
import {
  providerReason,
  ShippingError,
  shippingErrorFromCause,
  shippingErrorFromStatus,
} from "../errors";
import {
  type AddressCheck,
  type CustomsDeclaration,
  PROVIDER_TIMEOUT_MS,
  type ProviderCarrier,
  type ProviderLabelStatus,
  type ProviderManifest,
  type ProviderRate,
  type PurchasedLabel,
  type PurchaseInput,
  type RateRequest,
  type ShipAddress,
  type ShippingProvider,
} from "../provider";
import {
  type ApiError,
  carriersResponse,
  createManifestResponse,
  errorResponse,
  labelSchema,
  labelStatusResponse,
  labelsResponse,
  manifestsResponse,
  ratesResponse,
  validateResponse,
  voidResponse,
} from "./schemas";

export type ShipStationCredentials = { apiKey: string };

export type ShipStationOptions = { fetch?: typeof fetch; timeoutMs?: number };

const BASE_URL = "https://api.shipstation.com";

/** ShipStation keeps only the first 50 characters of `external_shipment_id`. */
const MAX_EXTERNAL_ID = 50;

type Residential = "yes" | "no" | "unknown";

/** ShipStation's codes and fields that mean it refused an address. */
const ADDRESS_CODES = new Set(["invalid_address", "verification_failure"]);
const ADDRESS_FIELD = /^ship_(to|from)\./;

/**
 * A refusal ShipStation's structured fields explain: an address (first, since it's the fix to
 * make), or a carrier's business rule, which for a rate means it doesn't run that service here
 * (e.g. UPS Standard from a US origin). Anything else stays `rejected`.
 */
function refusal(errors: ApiError[] | null | undefined): ShippingError["kind"] | null {
  if (!errors?.length) return null;
  const address = errors.some(
    (e) => ADDRESS_CODES.has(e.error_code ?? "") || ADDRESS_FIELD.test(e.field_name ?? ""),
  );
  if (address) return "addressRejected";
  const businessRules = errors.some(
    (e) =>
      (e.error_source === "carrier" && e.error_type === "business_rules") ||
      e.error_code === "carrier_not_supported",
  );
  return businessRules ? "notOffered" : null;
}

/**
 * `shippingErrorFromStatus`, narrowed to the refusal `errors` explain when it's a `rejected`, with
 * ShipStation's messages as the screen-only `reason` (e.g. a carrier refusing a short phone number).
 */
function errorFrom(operation: string, status: number, errors: ApiError[] | null | undefined) {
  const error = shippingErrorFromStatus(operation, status, errors?.[0]?.error_code ?? undefined);
  const kind = (error.kind === "rejected" ? refusal(errors) : null) ?? error.kind;
  const reason = providerReason((errors ?? []).map((e) => e.message));
  return new ShippingError(kind, error.detail, error.status, reason);
}

const cents = (money: { amount: number } | null | undefined) =>
  money ? Math.round(money.amount * 100) : 0;

/** Our address in ShipStation's shape; empty optional fields are left out. */
function toShipStation(address: ShipAddress, residential: Residential) {
  return {
    name: address.name,
    ...(address.company && { company_name: address.company }),
    ...(address.phone && { phone: address.phone }),
    ...(address.email && { email: address.email }),
    address_line1: address.address1,
    ...(address.address2 && { address_line2: address.address2 }),
    city_locality: address.city,
    state_province: address.state,
    postal_code: address.postalCode,
    country_code: address.country,
    address_residential_indicator: residential,
  };
}

const money = (valueCents: number, currency: string) => ({
  currency: currency.toLowerCase(),
  amount: valueCents / 100,
});

/** The declaration in ShipStation's `customs` block (ShipEngine v2: `customs_items` with tariff code and origin). */
function toCustoms(customs: CustomsDeclaration) {
  return {
    contents: customs.contents,
    non_delivery: customs.nonDelivery,
    customs_items: customs.items.map((item) => ({
      ...(item.sku && { sku: item.sku }),
      description: item.description,
      quantity: item.quantity,
      value: money(item.valueCents, item.currency),
      harmonized_tariff_code: item.hsCode,
      country_of_origin: item.countryOfOrigin,
    })),
  };
}

const toItems = (request: RateRequest) =>
  request.items.map((item) => ({
    name: item.name,
    quantity: item.quantity,
    ...(item.sku && { sku: item.sku }),
  }));

/** A parcel in ShipStation's shape, with `reference` printed on its label when given. */
const toPackage = (parcel: RateRequest["packages"][number], reference?: string) => ({
  package_code: "package",
  weight: { value: parcel.weightOz, unit: "ounce" },
  dimensions: {
    unit: "inch",
    length: parcel.lengthIn,
    width: parcel.widthIn,
    height: parcel.heightIn,
  },
  ...(reference && {
    label_messages: { reference1: reference, reference2: null, reference3: null },
  }),
});

const deliveryLines = (a: ShipAddress) =>
  [a.address1, a.address2 ?? "", a.city, a.state, a.postalCode, a.country].map((part) =>
    part.trim().toUpperCase(),
  );

/**
 * `qa` fetches the label server-side, so only ShipStation's own hosts (v2 runs on ShipEngine's) are
 * accepted: any other would be a request to wherever a response said. Confirm against the live API.
 */
const DOWNLOAD_DOMAINS = ["shipstation.com", "shipengine.com"];

function isShipStationDownload(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return (
    protocol === "https:" &&
    DOWNLOAD_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
  );
}

/**
 * Each package's tracking number, in the shipment's package order (`sequence` when ShipStation gives
 * it). A one-package label may list no packages: its tracking number is then the label's.
 */
function packageTracking(label: z.output<typeof labelSchema>): { trackingNumber: string }[] {
  const packages = [...(label.packages ?? [])]
    .map((p, index) => ({ order: p.sequence ?? index + 1, trackingNumber: p.tracking_number }))
    .sort((a, b) => a.order - b.order);
  if (packages.length === 0) return [{ trackingNumber: label.tracking_number }];
  return packages.map((p) => ({ trackingNumber: p.trackingNumber || label.tracking_number }));
}

function toLabel(label: z.output<typeof labelSchema>, operation: string): PurchasedLabel {
  const url = label.label_download.pdf ?? label.label_download.href;
  if (!url || !isShipStationDownload(url)) {
    throw new ShippingError("unavailable", `${operation} malformed`);
  }
  return {
    providerLabelId: label.label_id,
    ...(label.shipment_id && { providerShipmentId: label.shipment_id }),
    trackingNumber: label.tracking_number,
    packages: packageTracking(label),
    carrierCode: label.carrier_code,
    serviceCode: label.service_code,
    costCents: cents(label.shipment_cost) + cents(label.insurance_cost),
    currency: label.shipment_cost.currency.toUpperCase(),
    document: { url },
    shipDate: label.ship_date,
  };
}

function toManifest(
  manifest: z.output<typeof manifestsResponse>["manifests"][number],
  operation: string,
): ProviderManifest {
  const url = manifest.manifest_download?.href;
  if (!url || !isShipStationDownload(url)) {
    throw new ShippingError("unavailable", `${operation} malformed`);
  }
  return {
    providerManifestId: manifest.manifest_id,
    providerLabelIds: manifest.label_ids ?? [],
    document: { url },
  };
}

/**
 * ShipStation API v2 over plain `fetch` (SPEC-carriers "ShipStation adapter"; no SDK, like the
 * WooCommerce and Resend adapters). UPS and every other carrier connected in the ShipStation
 * account come through it. It doesn't retry: the rate fetch job and `qa` do.
 */
export class ShipStationAdapter implements ShippingProvider {
  readonly id = "SHIPSTATION" as const;
  readonly capabilities = {
    addressValidation: true,
    labelLookup: true,
    void: true,
    manifests: true,
    purchase: true,
    returnLabels: true,
  };

  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly credentials: ShipStationCredentials,
    options: ShipStationOptions = {},
  ) {
    this.doFetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  }

  /** Any 2xx from the carrier list means the key is accepted. */
  async ping(): Promise<void> {
    const response = await this.send("ping", "GET", "/v2/carriers");
    await response.body?.cancel(); // unread, it would hold the connection until collected
  }

  /**
   * Carriers with no services (not set up, or off on our plan) can't be rated, so they're left out.
   * A carrier that needs a funded balance is one ShipStation bills itself (its own UPS or USPS rates).
   */
  async listCarriers(): Promise<ProviderCarrier[]> {
    const { carriers } = await this.call("listCarriers", "GET", "/v2/carriers", carriersResponse);
    return carriers.flatMap((carrier) => {
      const services = [
        ...new Map((carrier.services ?? []).map((s) => [s.service_code, s])).values(),
      ];
      if (services.length === 0) return [];
      return [
        {
          externalId: carrier.carrier_id,
          code: carrier.carrier_code,
          name: carrier.friendly_name || carrier.nickname || carrier.carrier_code,
          ...(carrier.nickname && { nickname: carrier.nickname }),
          ...(carrier.account_number && { accountSuffix: carrier.account_number.slice(-4) }),
          billedByProvider: carrier.requires_funded_amount === true,
          services: services.map((s) => ({
            code: s.service_code,
            name: s.name,
            domestic: s.domestic,
            international: s.international,
            providerData: { carrierCode: carrier.carrier_code },
          })),
        },
      ];
    });
  }

  /**
   * `verified` with a different delivery line (beyond letter case) is our `corrected`; ShipStation's
   * `unverified` (it couldn't check, e.g. an unsupported country) is a `warning`. The contact fields
   * stay ours, since ShipStation upper-cases them.
   */
  async validateAddress(address: ShipAddress): Promise<AddressCheck> {
    const [result] = await this.call(
      "validateAddress",
      "POST",
      "/v2/addresses/validate",
      validateResponse,
      [toShipStation(address, "unknown")],
    );
    if (!result) throw new ShippingError("unavailable", "validateAddress malformed");
    const messages = (result.messages ?? []).map((m) => m.message);
    const matched = result.matched_address;
    const indicator = matched?.address_residential_indicator;
    const residential = indicator === "yes" ? true : indicator === "no" ? false : undefined;
    const extras = residential === undefined ? {} : { residential };
    if (!matched || result.status === "error") {
      return { status: result.status === "error" ? "error" : "warning", ...extras, messages };
    }
    const normalised: ShipAddress = {
      name: address.name,
      ...(address.company && { company: address.company }),
      ...(address.phone && { phone: address.phone }),
      ...(address.email && { email: address.email }),
      address1: matched.address_line1,
      ...(matched.address_line2 && { address2: matched.address_line2 }),
      city: matched.city_locality,
      state: matched.state_province,
      postalCode: matched.postal_code,
      country: matched.country_code.toUpperCase(),
    };
    if (result.status !== "verified") {
      return { status: "warning", address: normalised, ...extras, messages };
    }
    const same = deliveryLines(normalised).join("\n") === deliveryLines(address).join("\n");
    return same
      ? { status: "verified", address, ...extras, messages }
      : { status: "corrected", address: normalised, ...extras, messages };
  }

  /**
   * One call for every enabled service. ShipStation crosses `carrier_ids` with `service_codes`, so
   * rates for pairs we didn't ask for are dropped here. A rate's price includes its surcharges.
   */
  async getRates(request: RateRequest): Promise<ProviderRate[]> {
    if (request.services.length === 0) return [];
    const unique = (values: string[]) => [...new Set(values)];
    const body = {
      rate_options: {
        carrier_ids: unique(request.services.map((s) => s.carrierExternalId)),
        service_codes: unique(request.services.map((s) => s.code)),
        preferred_currency: "usd",
        // Quick rates store no shipment, so a lab quote leaves nothing in the account; their rates
        // have no rate id and can't be bought.
        ...(request.quick && { rate_type: "quick" }),
      },
      shipment: {
        validate_address: "no_validation",
        shipment_number: request.orderNumber,
        ship_from: toShipStation(request.shipFrom, "no"),
        ship_to: toShipStation(request.shipTo, request.residential ? "yes" : "no"),
        items: toItems(request),
        ...(request.customs && { customs: toCustoms(request.customs) }),
        // Several packages make one multi-package shipment, rated and bought as one label.
        packages: request.packages.map((parcel) => toPackage(parcel)),
      },
    };
    const response = await this.call("getRates", "POST", "/v2/rates", ratesResponse, body);
    const { rate_response: result } = response;
    if (result.status === "error") {
      // A 200 that quoted nothing: ShipStation refused the shipment (address, dimensions…).
      throw errorFrom("getRates", 200, result.errors);
    }
    const requested = new Set(request.services.map((s) => `${s.carrierExternalId}/${s.code}`));
    const shipmentId = result.shipment_id ?? response.shipment_id;
    return result.rates
      .filter((rate) => requested.has(`${rate.carrier_id}/${rate.service_code}`))
      .map((rate) => ({
        ...(rate.rate_id && { providerRateId: rate.rate_id }),
        ...(shipmentId && { providerShipmentId: shipmentId }),
        carrierExternalId: rate.carrier_id,
        serviceCode: rate.service_code,
        serviceName: rate.service_type,
        amountCents:
          cents(rate.shipping_amount) +
          cents(rate.insurance_amount) +
          cents(rate.confirmation_amount) +
          cents(rate.other_amount),
        currency: rate.shipping_amount.currency.toUpperCase(),
        ...(rate.delivery_days != null && { deliveryDays: rate.delivery_days }),
        ...(rate.estimated_delivery_date && { estimatedDeliveryAt: rate.estimated_delivery_date }),
        guaranteed: rate.guaranteed_service,
        trackable: rate.trackable,
      }));
  }

  /**
   * Buys from the rate id; our idempotency key becomes the shipment's `external_shipment_id`. A
   * return label is bought from the shipment instead (`returnLabel`).
   */
  async purchaseLabel(input: PurchaseInput): Promise<PurchasedLabel> {
    if (input.idempotencyKey.length > MAX_EXTERNAL_ID) {
      throw new ShippingError("rejected", "purchaseLabel key too long");
    }
    if (input.isReturn) return this.returnLabel(input);
    const rateId = input.rate.providerRateId;
    if (!rateId) throw new ShippingError("rejected", "purchaseLabel no rate id");
    const label = await this.call(
      "purchaseLabel",
      "POST",
      `/v2/labels/rates/${encodeURIComponent(rateId)}`,
      labelSchema,
      {
        label_format: input.format,
        label_layout: input.size,
        label_download_type: "url",
        validate_address: "no_validation",
        external_shipment_id: input.idempotencyKey,
      },
    );
    return toLabel(label, "purchaseLabel");
  }

  /**
   * A return label (docs.shipstation.com/return-labels, read 2026-12-14): v2 takes `is_return_label`
   * only on `POST /v2/labels`, which buys from an inline shipment, and doesn't swap the addresses,
   * so ship-from is the customer and ship-to the warehouse, as `PurchaseInput` already has them.
   * The RMA number goes in `rma_number` and, since that isn't printed, in the package's first label
   * message. `carrier_default` charges as the carrier does (USPS on creation, UPS on first scan).
   */
  private async returnLabel(input: PurchaseInput): Promise<PurchasedLabel> {
    const { shipment } = input;
    const label = await this.call("purchaseLabel", "POST", "/v2/labels", labelSchema, {
      is_return_label: true,
      rma_number: input.reference,
      charge_event: "carrier_default",
      label_format: input.format,
      label_layout: input.size,
      label_download_type: "url",
      validate_address: "no_validation",
      shipment: {
        carrier_id: input.rate.carrierExternalId,
        service_code: input.rate.serviceCode,
        external_shipment_id: input.idempotencyKey,
        // We don't know whether the customer's address is a home; the ship-to is the warehouse.
        ship_from: toShipStation(shipment.shipFrom, "unknown"),
        ship_to: toShipStation(shipment.shipTo, shipment.residential ? "yes" : "no"),
        items: toItems(shipment),
        packages: shipment.packages.map((parcel) => toPackage(parcel, input.reference)),
      },
    });
    return toLabel(label, "purchaseLabel");
  }

  /** The live label bought with this key; a voided or failed one doesn't count. */
  async findLabel(idempotencyKey: string): Promise<PurchasedLabel | null> {
    const query = new URLSearchParams({ external_shipment_id: idempotencyKey });
    const { labels } = await this.call("findLabel", "GET", `/v2/labels?${query}`, labelsResponse);
    const label = labels.find(
      (l) =>
        l.external_shipment_id === idempotencyKey && l.status !== "voided" && l.status !== "error",
    );
    return label ? toLabel(label, "findLabel") : null;
  }

  /**
   * Whether a bought label is still live, by its id. A status that says neither (`error`, or one
   * ShipStation adds later) is `unavailable` rather than a guess, so nothing is written from it.
   */
  async getLabelStatus(providerLabelId: string): Promise<ProviderLabelStatus> {
    let label: z.output<typeof labelStatusResponse>;
    try {
      label = await this.call(
        "getLabelStatus",
        "GET",
        `/v2/labels/${encodeURIComponent(providerLabelId)}`,
        labelStatusResponse,
      );
    } catch (error) {
      if (error instanceof ShippingError && error.status === 404) return "notFound";
      throw error;
    }
    if (label.voided || label.status === "voided") return "voided";
    if (label.status === "completed" || label.status === "processing") return "active";
    throw new ShippingError("unavailable", "getLabelStatus unexpected status");
  }

  async voidLabel(providerLabelId: string): Promise<{ approved: boolean; message?: string }> {
    const result = await this.call(
      "voidLabel",
      "PUT",
      `/v2/labels/${encodeURIComponent(providerLabelId)}/void`,
      voidResponse,
    );
    return { approved: result.approved, ...(result.message && { message: result.message }) };
  }

  /**
   * An explicit manifest of these labels. ShipStation can answer `in_progress` with no document yet;
   * that's `unavailable`, and the caller's `findManifests` picks the manifest up once it is ready.
   */
  async createManifest(input: {
    carrierExternalId: string;
    shipDate: string;
    providerLabelIds: string[];
  }): Promise<ProviderManifest> {
    const result = await this.call(
      "createManifest",
      "POST",
      "/v2/manifests",
      createManifestResponse,
      {
        carrier_id: input.carrierExternalId,
        ship_date: input.shipDate,
        label_ids: input.providerLabelIds,
      },
    );
    const [manifest] = result.manifests ?? [];
    if (result.status === "in_progress" || !manifest) {
      throw new ShippingError("unavailable", "createManifest in_progress");
    }
    return toManifest(manifest, "createManifest");
  }

  async findManifests(input: {
    carrierExternalId: string;
    shipDate: string;
  }): Promise<ProviderManifest[]> {
    const query = new URLSearchParams({
      carrier_id: input.carrierExternalId,
      ship_date_start: `${input.shipDate}T00:00:00.000Z`,
      ship_date_end: `${input.shipDate}T23:59:59.999Z`,
    });
    const { manifests } = await this.call(
      "findManifests",
      "GET",
      `/v2/manifests?${query}`,
      manifestsResponse,
    );
    return manifests.map((manifest) => toManifest(manifest, "findManifests"));
  }

  private async call<Schema extends z.ZodType>(
    operation: string,
    method: string,
    path: string,
    schema: Schema,
    body?: unknown,
  ): Promise<z.output<Schema>> {
    const response = await this.send(operation, method, path, body);
    let json: unknown;
    try {
      json = await response.json();
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw shippingErrorFromCause(operation, error);
      }
      throw new ShippingError("unavailable", `${operation} malformed`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ShippingError("unavailable", `${operation} malformed`);
    return parsed.data;
  }

  /** The response when it's a 2xx; otherwise a `ShippingError` keeping only ShipStation's error code. */
  private async send(
    operation: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.doFetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          "API-Key": this.credentials.apiKey,
          Accept: "application/json",
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw shippingErrorFromCause(operation, error);
    }
    if (response.ok) return response;
    throw errorFrom(operation, response.status, await apiErrors(response));
  }
}

async function apiErrors(response: Response): Promise<ApiError[] | undefined> {
  try {
    const parsed = errorResponse.safeParse(await response.json());
    return parsed.success ? parsed.data.errors : undefined;
  } catch {
    return undefined;
  }
}
