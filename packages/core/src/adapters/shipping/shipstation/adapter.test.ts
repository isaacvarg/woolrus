import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  contractShipFrom,
  contractShipTo,
  describeShippingProvider,
  type SimulatedFailure,
} from "../contract";
import { ShippingError } from "../errors";
import type { PurchaseInput, RateRequest } from "../provider";
import { buildShippingProvider } from "../registry";
import addressCorrected from "./__fixtures__/address-corrected.json" with { type: "json" };
import addressError from "./__fixtures__/address-error.json" with { type: "json" };
import addressVerified from "./__fixtures__/address-verified.json" with { type: "json" };
import addressWarning from "./__fixtures__/address-warning.json" with { type: "json" };
import carriers from "./__fixtures__/carriers.json" with { type: "json" };
import error400 from "./__fixtures__/error-400.json" with { type: "json" };
import error401 from "./__fixtures__/error-401.json" with { type: "json" };
import error404 from "./__fixtures__/error-404.json" with { type: "json" };
import error429 from "./__fixtures__/error-429.json" with { type: "json" };
import error500 from "./__fixtures__/error-500.json" with { type: "json" };
import errorManifestCarrier from "./__fixtures__/error-manifest-carrier.json" with { type: "json" };
import label from "./__fixtures__/label.json" with { type: "json" };
import labelMulti from "./__fixtures__/label-multi.json" with { type: "json" };
import labelReturn from "./__fixtures__/label-return.json" with { type: "json" };
import labelVoided from "./__fixtures__/label-voided.json" with { type: "json" };
import labelsEmpty from "./__fixtures__/labels-empty.json" with { type: "json" };
import manifestCreated from "./__fixtures__/manifest-created.json" with { type: "json" };
import manifestInProgress from "./__fixtures__/manifest-in-progress.json" with { type: "json" };
import manifestsEmpty from "./__fixtures__/manifests-empty.json" with { type: "json" };
import manifestsList from "./__fixtures__/manifests-list.json" with { type: "json" };
import rates from "./__fixtures__/rates.json" with { type: "json" };
import ratesError from "./__fixtures__/rates-error.json" with { type: "json" };
import ratesMulti from "./__fixtures__/rates-multi.json" with { type: "json" };
import voidApproved from "./__fixtures__/void-approved.json" with { type: "json" };
import voidDeclined from "./__fixtures__/void-declined.json" with { type: "json" };
import { ShipStationAdapter } from "./adapter";

const apiKey = "TEST_shipstation_key_9f8e7d";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const errorBodies = { 400: error400, 401: error401, 429: error429, 500: error500 };

type Call = { method: string; url: URL; headers: Headers; body: unknown };

/** Rate ids in `rates-multi.json`: buying one returns a multi-package label. */
const multiRateIds = new Set(ratesMulti.rate_response.rates.map((r) => r.rate_id));

/**
 * ShipStation's v2 API played back from the fixtures. A shipment of several packages is rated from
 * `rates-multi.json`, and its rates buy `label-multi.json`. Purchases are remembered by
 * `external_shipment_id`, so a lookup finds the label bought before it, as the real API does.
 */
function fixtureApi(overrides: Record<string, () => Response> = {}) {
  const calls: Call[] = [];
  const failures: SimulatedFailure[] = [];
  const bought = new Map<string, typeof label | typeof labelMulti | typeof labelReturn>();
  const manifests: (typeof manifestCreated.manifests)[number][] = [];

  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, headers: new Headers(init.headers), body });

    const failure = failures.shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
    if (failure) return json(errorBodies[failure], failure);

    const route = `${method} ${url.pathname}`;
    const override = overrides[route];
    if (override) return override();
    if (route === "GET /v2/carriers") return json(carriers);
    if (route === "POST /v2/rates") {
      const { shipment } = body as { shipment: { packages: unknown[] } };
      return json(shipment.packages.length > 1 ? ratesMulti : rates);
    }
    if (route === "POST /v2/addresses/validate") return json(addressVerified);
    if (method === "POST" && url.pathname.startsWith("/v2/labels/rates/")) {
      const key = (body as { external_shipment_id: string }).external_shipment_id;
      const n = bought.size + 1;
      const rateId = decodeURIComponent(url.pathname.slice("/v2/labels/rates/".length));
      const made = multiRateIds.has(rateId)
        ? {
            ...labelMulti,
            label_id: `se-50001${n}`,
            tracking_number: `1Z0000000000000${n}1`,
            packages: labelMulti.packages.map((p) => ({
              ...p,
              tracking_number: `1Z0000000000000${n}${p.sequence}`,
            })),
            external_shipment_id: key,
          }
        : {
            ...label,
            label_id: `se-50000${n}`,
            tracking_number: `1Z00000000000000${n}`,
            external_shipment_id: key,
          };
      bought.set(key, made);
      return json(made);
    }
    if (route === "POST /v2/labels") {
      // A return label: bought from the inline shipment, not from a rate.
      const { shipment, rma_number } = body as {
        shipment: { external_shipment_id: string };
        rma_number: string;
      };
      const made = {
        ...labelReturn,
        external_shipment_id: shipment.external_shipment_id,
        rma_number,
      };
      bought.set(shipment.external_shipment_id, made);
      return json(made);
    }
    if (route === "GET /v2/labels") {
      const found = bought.get(url.searchParams.get("external_shipment_id") ?? "");
      return json(found ? { ...labelsEmpty, labels: [found], total: 1, pages: 1 } : labelsEmpty);
    }
    if (method === "PUT" && url.pathname.endsWith("/void")) return json(voidApproved);
    if (route === "POST /v2/manifests") {
      const { label_ids, carrier_id } = body as { label_ids: string[]; carrier_id: string };
      const made = {
        ...(manifestCreated.manifests[0] as (typeof manifestCreated.manifests)[number]),
        label_ids,
        carrier_id,
      };
      manifests.push(made);
      return json({ ...manifestCreated, manifests: [made] });
    }
    if (route === "GET /v2/manifests") {
      const found = manifests.filter((m) => m.carrier_id === url.searchParams.get("carrier_id"));
      return json(found.length > 0 ? { ...manifestsList, manifests: found } : manifestsEmpty);
    }
    return json({ errors: [{ error_code: "not_found" }] }, 404);
  };

  return {
    fetch,
    calls,
    failNext: (failure: SimulatedFailure) => failures.push(failure),
  };
}

function setup(overrides?: Record<string, () => Response>) {
  const api = fixtureApi(overrides);
  return { ...api, provider: new ShipStationAdapter({ apiKey }, { fetch: api.fetch }) };
}

const request: RateRequest = {
  orderNumber: "CONTRACT-1001",
  shipFrom: contractShipFrom,
  shipTo: contractShipTo,
  residential: true,
  packages: [{ lengthIn: 10, widthIn: 8, heightIn: 4, weightOz: 22.5 }],
  items: [{ sku: "SKU-1", name: "Contract item", quantity: 2 }],
  services: [
    { carrierExternalId: "se-1000001", code: "ups_ground", providerData: {} },
    { carrierExternalId: "se-1000001", code: "ups_next_day_air", providerData: {} },
    { carrierExternalId: "se-1000002", code: "usps_ground_advantage", providerData: {} },
    { carrierExternalId: "se-1000002", code: "usps_priority_mail", providerData: {} },
  ],
};

const purchaseInput = (idempotencyKey = "label-key-1"): PurchaseInput => ({
  rate: {
    providerRateId: "se-3000001",
    providerShipmentId: "se-2000001",
    carrierExternalId: "se-1000001",
    serviceCode: "ups_ground",
    providerData: {},
  },
  shipment: request,
  packageNumbers: [1],
  idempotencyKey,
  reference: request.orderNumber,
  format: "pdf",
  size: "4x6",
});

/** Two boxes in one shipment, as `rates-multi.json` answers it. */
const twoBoxRequest: RateRequest = {
  ...request,
  orderNumber: "CONTRACT-1002",
  packages: [...request.packages, { lengthIn: 12, widthIn: 10, heightIn: 6, weightOz: 40 }],
};

const multiPurchaseInput = (idempotencyKey = "multi-key-1"): PurchaseInput => ({
  ...purchaseInput(idempotencyKey),
  rate: {
    providerRateId: "se-3000011",
    providerShipmentId: "se-2000002",
    carrierExternalId: "se-1000001",
    serviceCode: "ups_ground",
    providerData: {},
  },
  shipment: twoBoxRequest,
  packageNumbers: [1, 2],
  reference: twoBoxRequest.orderNumber,
});

/** A return: the customer (ship-from) sends one parcel back to the warehouse (ship-to). */
const returnPurchaseInput = (idempotencyKey = "return-key-1"): PurchaseInput => ({
  rate: {
    providerRateId: "se-3000001",
    providerShipmentId: "se-2000001",
    carrierExternalId: "se-1000001",
    serviceCode: "ups_ground",
    providerData: {},
  },
  shipment: {
    ...request,
    orderNumber: "RMA-1001",
    shipFrom: contractShipTo,
    shipTo: contractShipFrom,
    residential: false,
  },
  packageNumbers: [1],
  idempotencyKey,
  reference: "RMA-1001",
  isReturn: true,
  format: "pdf",
  size: "4x6",
});

async function rejection(promise: Promise<unknown>): Promise<ShippingError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof ShippingError)) throw new Error(`expected a ShippingError, got ${error}`);
  return error;
}

describeShippingProvider("ShipStationAdapter", () => {
  const { provider, failNext } = setup();
  return { provider, failNext, secrets: [apiKey] };
});

describe("ShipStation adapter", () => {
  it("is built by the registry for ShipStation credentials", () => {
    // CI runs the tests with SHIPPING_PROVIDERS=fake, which would build the fake instead.
    vi.stubEnv("SHIPPING_PROVIDERS", "");
    try {
      expect(buildShippingProvider("SHIPSTATION", { apiKey }, {})).toBeInstanceOf(
        ShipStationAdapter,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sends the key in the API-Key header to api.shipstation.com", async () => {
    const { provider, calls } = setup();
    await provider.ping();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url.href).toBe("https://api.shipstation.com/v2/carriers");
    expect(calls[0]?.headers.get("api-key")).toBe(apiKey);
  });

  it("lists carriers with their services, skipping a carrier that has none", async () => {
    const { provider } = setup();
    const list = await provider.listCarriers();
    // `code` is the carrier's own (ups), not the account-specific carrier id.
    expect(list.map((c) => [c.externalId, c.code, c.name])).toEqual([
      ["se-1000001", "ups", "UPS"],
      ["se-1000002", "stamps_com", "USPS"],
    ]);
    expect(list[0]?.services).toEqual([
      {
        code: "ups_ground",
        name: "UPS® Ground",
        domestic: true,
        international: false,
        providerData: { carrierCode: "ups" },
      },
      {
        code: "ups_next_day_air",
        name: "UPS Next Day Air®",
        domestic: true,
        international: false,
        providerData: { carrierCode: "ups" },
      },
      {
        code: "ups_worldwide_express",
        name: "UPS Worldwide Express®",
        domestic: false,
        international: true,
        providerData: { carrierCode: "ups" },
      },
    ]);
  });

  it("keeps each account's nickname, account number ending and who bills it", async () => {
    const { provider } = setup();
    const list = await provider.listCarriers();
    expect(list.map((c) => [c.nickname, c.accountSuffix, c.billedByProvider])).toEqual([
      ["UPS by ShipStation", "XXXX", false],
      ["USPS by ShipStation", "XXXX", true],
    ]);
  });

  describe("rates", () => {
    it("asks for the enabled carriers and services with the shipment inline, in ounces and inches", async () => {
      const { provider, calls } = setup();
      await provider.getRates(request);
      const call = calls.at(-1);
      expect(call?.method).toBe("POST");
      expect(call?.url.pathname).toBe("/v2/rates");
      expect(call?.body).toEqual({
        rate_options: {
          carrier_ids: ["se-1000001", "se-1000002"],
          service_codes: [
            "ups_ground",
            "ups_next_day_air",
            "usps_ground_advantage",
            "usps_priority_mail",
          ],
          preferred_currency: "usd",
        },
        shipment: {
          validate_address: "no_validation",
          shipment_number: "CONTRACT-1001",
          ship_from: {
            name: "Woolrus Warehouse",
            company_name: "Woolrus",
            phone: "5555550100",
            address_line1: "100 Contract Way",
            city_locality: "Austin",
            state_province: "TX",
            postal_code: "78701",
            country_code: "US",
            address_residential_indicator: "no",
          },
          ship_to: {
            name: "Contract Customer",
            address_line1: "742 Evergreen Terrace",
            city_locality: "Springfield",
            state_province: "OR",
            postal_code: "97477",
            country_code: "US",
            address_residential_indicator: "yes",
          },
          items: [{ name: "Contract item", quantity: 2, sku: "SKU-1" }],
          packages: [
            {
              package_code: "package",
              weight: { value: 22.5, unit: "ounce" },
              dimensions: { unit: "inch", length: 10, width: 8, height: 4 },
            },
          ],
        },
      });
    });

    it("sends every box of a multi-package shipment in shipment.packages, in order", async () => {
      const { provider, calls } = setup();
      await provider.getRates(twoBoxRequest);
      const body = calls.at(-1)?.body as { shipment: { packages: unknown[] } };
      expect(body.shipment.packages).toEqual([
        {
          package_code: "package",
          weight: { value: 22.5, unit: "ounce" },
          dimensions: { unit: "inch", length: 10, width: 8, height: 4 },
        },
        {
          package_code: "package",
          weight: { value: 40, unit: "ounce" },
          dimensions: { unit: "inch", length: 12, width: 10, height: 6 },
        },
      ]);
    });

    it("quotes a 2-package shipment as one rate per service, dropping a service that refuses it", async () => {
      const { provider } = setup();
      const quoted = await provider.getRates(twoBoxRequest);
      // USPS answers a multi-package shipment with an invalid rate (no rate id), so it's absent.
      expect(quoted.map((r) => [r.serviceCode, r.providerRateId, r.amountCents])).toEqual([
        ["ups_ground", "se-3000011", 2292],
        ["ups_next_day_air", "se-3000012", 8140],
      ]);
      expect(quoted.every((r) => r.providerShipmentId === "se-2000002")).toBe(true);
    });

    it("sends no customs block for a domestic shipment", async () => {
      const { provider, calls } = setup();
      await provider.getRates(request);
      expect(JSON.stringify(calls.at(-1)?.body)).not.toContain("customs");
    });

    it("asks for quick rates when the request is quick, so no shipment is left in the account", async () => {
      const { provider, calls } = setup();
      await provider.getRates({ ...request, quick: true });
      const body = calls.at(-1)?.body as { rate_options: Record<string, unknown> };
      expect(body.rate_options.rate_type).toBe("quick");

      await provider.getRates(request);
      expect(calls.at(-1)?.body).toMatchObject({ rate_options: {} });
      expect(JSON.stringify(calls.at(-1)?.body)).not.toContain("rate_type");
    });

    it("maps the declaration to the shipment's customs block", async () => {
      const { provider, calls } = setup();
      await provider.getRates({
        ...request,
        shipTo: { ...request.shipTo, country: "CA" },
        customs: {
          contents: "merchandise",
          nonDelivery: "return_to_sender",
          items: [
            {
              sku: "SOAP",
              description: "Soap bar",
              quantity: 2,
              valueCents: 900,
              currency: "USD",
              hsCode: "340111",
              countryOfOrigin: "US",
              weightOz: 8,
            },
          ],
        },
      });
      const body = calls.at(-1)?.body as { shipment: { customs: unknown } };
      expect(body.shipment.customs).toEqual({
        contents: "merchandise",
        non_delivery: "return_to_sender",
        customs_items: [
          {
            sku: "SOAP",
            description: "Soap bar",
            quantity: 2,
            value: { currency: "usd", amount: 9 },
            harmonized_tariff_code: "340111",
            country_of_origin: "US",
          },
        ],
      });
    });

    it("maps rates to cents with surcharges, drops services not asked for and invalid rates", async () => {
      const { provider } = setup();
      const result = await provider.getRates(request);
      expect(result).toEqual([
        {
          providerRateId: "se-3000001",
          providerShipmentId: "se-2000001",
          carrierExternalId: "se-1000001",
          serviceCode: "ups_ground",
          serviceName: "UPS® Ground",
          amountCents: 1339,
          currency: "USD",
          deliveryDays: 4,
          estimatedDeliveryAt: new Date("2026-10-31T23:00:00Z"),
          guaranteed: false,
          trackable: true,
        },
        {
          providerRateId: "se-3000002",
          providerShipmentId: "se-2000001",
          carrierExternalId: "se-1000001",
          serviceCode: "ups_next_day_air",
          serviceName: "UPS Next Day Air®",
          amountCents: 4810,
          currency: "USD",
          deliveryDays: 1,
          estimatedDeliveryAt: new Date("2026-10-28T10:30:00Z"),
          guaranteed: true,
          trackable: true,
        },
        {
          providerRateId: "se-3000003",
          providerShipmentId: "se-2000001",
          carrierExternalId: "se-1000002",
          serviceCode: "usps_ground_advantage",
          serviceName: "USPS Ground Advantage",
          amountCents: 729,
          currency: "USD",
          guaranteed: false,
          trackable: true,
        },
      ]);
    });

    it("makes no call when no service is enabled", async () => {
      const { provider, calls } = setup();
      expect(await provider.getRates({ ...request, services: [] })).toEqual([]);
      expect(calls).toHaveLength(0);
    });

    it("reads a rate response with status error as a refused address, keeping only its code", async () => {
      const { provider } = setup({ "POST /v2/rates": () => json(ratesError) });
      const error = await rejection(provider.getRates(request));
      expect(error).toMatchObject({ kind: "addressRejected", permanent: true });
      expect(error.detail).toBe("getRates 200 invalid_address");
      expect(error.message).not.toContain("postal code");
    });

    it("reads a carrier's business-rule refusal as a service it doesn't offer", async () => {
      const refusal = {
        error_source: "carrier",
        error_type: "business_rules",
        error_code: "unspecified",
        message: "A shipping carrier error occurred: The requested service is invalid.",
        carrier_id: "se-1000001",
        carrier_code: "ups",
      };
      const body = {
        ...ratesError,
        rate_response: { ...ratesError.rate_response, errors: [refusal, refusal] },
      };
      const { provider } = setup({ "POST /v2/rates": () => json(body) });
      const error = await rejection(provider.getRates(request));
      expect(error).toMatchObject({ kind: "notOffered", permanent: true });
      expect(error.detail).toBe("getRates 200 unspecified");
      expect(error.message).not.toContain("invalid");
    });

    it("reads a refusal naming a ship-to or ship-from field as a refused address", async () => {
      const body = {
        errors: [
          {
            error_source: "shipengine",
            error_type: "validation",
            error_code: "invalid_field_value",
            message: "ship_to.postal_code: '97477' is not valid.",
            field_name: "ship_to.postal_code",
          },
        ],
      };
      const { provider } = setup({ "POST /v2/rates": () => json(body, 400) });
      const error = await rejection(provider.getRates(request));
      expect(error).toMatchObject({ kind: "addressRejected", status: 400 });
      expect(error.detail).toBe("getRates 400 invalid_field_value");
    });
  });

  describe("address validation", () => {
    it("is verified, keeping the customer's spelling, when only the case differs", async () => {
      const { provider, calls } = setup();
      const check = await provider.validateAddress(contractShipTo);
      expect(calls.at(-1)?.body).toEqual([
        {
          name: "Contract Customer",
          address_line1: "742 Evergreen Terrace",
          city_locality: "Springfield",
          state_province: "OR",
          postal_code: "97477",
          country_code: "US",
          address_residential_indicator: "unknown",
        },
      ]);
      expect(check).toEqual({
        status: "verified",
        address: contractShipTo,
        residential: true,
        messages: [],
      });
    });

    it("is corrected with the matched street and postal code, keeping our contact fields", async () => {
      const { provider } = setup({
        "POST /v2/addresses/validate": () => json(addressCorrected),
      });
      const check = await provider.validateAddress({
        ...contractShipTo,
        company: "Example Co",
        phone: "5555550199",
        address1: "100 Example Street",
        address2: "Suite 5",
      });
      expect(check).toEqual({
        status: "corrected",
        address: {
          name: "Contract Customer",
          company: "Example Co",
          phone: "5555550199",
          address1: "100 EXAMPLE ST STE 5",
          city: "SPRINGFIELD",
          state: "OR",
          postalCode: "97477-1234",
          country: "US",
        },
        residential: false,
        messages: ["Street suffix was standardized."],
      });
    });

    it("passes a warning through with the matched address", async () => {
      const { provider } = setup({ "POST /v2/addresses/validate": () => json(addressWarning) });
      const check = await provider.validateAddress(contractShipTo);
      expect(check.status).toBe("warning");
      expect(check.address?.address1).toBe("742 EVERGREEN TER");
      expect(check.residential).toBeUndefined();
      expect(check.messages).toEqual(["There was a change or addition to the street name."]);
    });

    it("is an error with no address when nothing matched", async () => {
      const { provider } = setup({ "POST /v2/addresses/validate": () => json(addressError) });
      expect(await provider.validateAddress({ ...contractShipTo, postalCode: "00000" })).toEqual({
        status: "error",
        messages: ["Invalid Postal Code"],
      });
    });

    it("caps the provider's messages it passes on, which are stored and shown", async () => {
      const long = [{ ...addressWarning[0], messages: [{ message: "x".repeat(5_000) }] }];
      const { provider } = setup({ "POST /v2/addresses/validate": () => json(long) });
      const [message] = (await provider.validateAddress(contractShipTo)).messages;
      expect(message).toHaveLength(500);
    });

    it("treats unverified as a warning", async () => {
      const unverified = [{ ...addressVerified[0], status: "unverified", matched_address: null }];
      const { provider } = setup({ "POST /v2/addresses/validate": () => json(unverified) });
      expect((await provider.validateAddress(contractShipTo)).status).toBe("warning");
    });
  });

  describe("labels", () => {
    it("refuses a label whose download isn't on a ShipStation host", async () => {
      // `qa` fetches this URL server-side: another host would be an SSRF, and maybe a leaked key.
      for (const url of [
        "https://evil.example.com/label.pdf",
        "https://shipstation.com.evil.example/label.pdf",
        "http://api.shipstation.com/v2/downloads/label.pdf",
      ]) {
        const elsewhere = { ...label, label_download: { pdf: url, href: url } };
        const { provider } = setup({
          "POST /v2/labels/rates/se-3000001": () => json(elsewhere),
        });
        expect(await rejection(provider.purchaseLabel(purchaseInput()))).toMatchObject({
          kind: "unavailable",
          detail: "purchaseLabel malformed",
        });
      }
    });

    it("buys a 4x6 PDF from the rate id with our key as the external shipment id", async () => {
      const { provider, calls } = setup();
      const bought = await provider.purchaseLabel(purchaseInput("label-key-1"));
      const call = calls.at(-1);
      expect(call?.method).toBe("POST");
      expect(call?.url.pathname).toBe("/v2/labels/rates/se-3000001");
      expect(call?.body).toEqual({
        label_format: "pdf",
        label_layout: "4x6",
        label_download_type: "url",
        validate_address: "no_validation",
        external_shipment_id: "label-key-1",
      });
      expect(bought).toEqual({
        providerLabelId: "se-500001",
        providerShipmentId: "se-2000001",
        trackingNumber: "1Z000000000000001",
        carrierCode: "ups",
        serviceCode: "ups_ground",
        costCents: 1339,
        currency: "USD",
        document: { url: "https://api.shipstation.com/v2/downloads/10/fixture/label-5000001.pdf" },
        shipDate: new Date("2026-10-27T00:00:00Z"),
        packages: [{ trackingNumber: "1Z000000000000001" }],
      });
    });

    it("buys a 2-package label, keeping each package's tracking number in package order", async () => {
      const { provider } = setup();
      const bought = await provider.purchaseLabel(multiPurchaseInput("multi-key-1"));
      expect(bought).toMatchObject({
        providerLabelId: "se-500011",
        providerShipmentId: "se-2000002",
        trackingNumber: "1Z000000000000011",
        costCents: 2292,
        packages: [
          { trackingNumber: "1Z000000000000011" },
          { trackingNumber: "1Z000000000000012" },
        ],
      });
      // findLabel reads the same packages, so a reconciled purchase keeps them too.
      expect((await provider.findLabel("multi-key-1"))?.packages).toEqual(bought.packages);
    });

    it("orders packages by their sequence, whatever order ShipStation lists them in", async () => {
      const reversed = { ...labelMulti, packages: [...labelMulti.packages].reverse() };
      const { provider } = setup({ "POST /v2/labels/rates/se-3000011": () => json(reversed) });
      const bought = await provider.purchaseLabel(multiPurchaseInput());
      expect(bought.packages).toEqual([
        { trackingNumber: "1Z0000000000000A1" },
        { trackingNumber: "1Z0000000000000A2" },
      ]);
    });

    it("refuses a rate without a rate id, or a key ShipStation would truncate, without a call", async () => {
      const { provider, calls } = setup();
      const input = purchaseInput();
      const noRate = await rejection(
        provider.purchaseLabel({ ...input, rate: { ...input.rate, providerRateId: undefined } }),
      );
      expect(noRate).toMatchObject({ kind: "rejected", detail: "purchaseLabel no rate id" });
      const longKey = await rejection(provider.purchaseLabel(purchaseInput("k".repeat(51))));
      expect(longKey).toMatchObject({ kind: "rejected", detail: "purchaseLabel key too long" });
      expect(calls).toHaveLength(0);
    });

    it("keeps the carrier's message as the screen-only reason when it refuses a label", async () => {
      // e.g. a carrier refusing a ship-to phone number with too few digits.
      const refusal = {
        error_source: "carrier",
        error_type: "validation",
        error_code: "invalid_field_value",
        message: "  Ship To phone\nnumber is invalid. ",
      };
      const { provider } = setup({
        "POST /v2/labels/rates/se-3000001": () =>
          json({ request_id: "r", errors: [refusal, refusal] }, 400),
      });
      const error = await rejection(provider.purchaseLabel(purchaseInput()));
      expect(error).toMatchObject({
        kind: "rejected",
        detail: "purchaseLabel 400 invalid_field_value",
        reason: "Ship To phone number is invalid.",
      });
      expect(error.message).not.toContain("phone");
    });

    it("says it can make return labels", () => {
      expect(setup().provider.capabilities.returnLabels).toBe(true);
    });

    it("buys a return label from the shipment, customer to warehouse, with the RMA as reference", async () => {
      // v2 takes `is_return_label` only on POST /v2/labels, not when buying from a rate, and
      // doesn't swap the addresses: ship-from is the customer, ship-to the warehouse.
      const { provider, calls } = setup();
      const input = returnPurchaseInput("return-key-1");
      await provider.purchaseLabel(input);
      const call = calls.at(-1);
      expect(call?.method).toBe("POST");
      expect(call?.url.pathname).toBe("/v2/labels");
      expect(call?.body).toEqual({
        is_return_label: true,
        rma_number: "RMA-1001",
        charge_event: "carrier_default",
        label_format: "pdf",
        label_layout: "4x6",
        label_download_type: "url",
        validate_address: "no_validation",
        shipment: {
          carrier_id: "se-1000001",
          service_code: "ups_ground",
          external_shipment_id: "return-key-1",
          ship_from: expect.objectContaining({
            name: contractShipTo.name,
            address_line1: contractShipTo.address1,
            address_residential_indicator: "unknown",
          }),
          ship_to: expect.objectContaining({
            name: contractShipFrom.name,
            address_line1: contractShipFrom.address1,
            address_residential_indicator: "no",
          }),
          items: [{ name: "Contract item", quantity: 2, sku: "SKU-1" }],
          packages: [
            {
              package_code: "package",
              weight: { value: 22.5, unit: "ounce" },
              dimensions: { unit: "inch", length: 10, width: 8, height: 4 },
              label_messages: { reference1: "RMA-1001", reference2: null, reference3: null },
            },
          ],
        },
      });
    });

    it("maps the recorded return label to a PurchasedLabel, and finds it again by our key", async () => {
      const { provider } = setup();
      const bought = await provider.purchaseLabel(returnPurchaseInput("return-key-1"));
      expect(bought).toEqual({
        providerLabelId: "se-5000021",
        providerShipmentId: "se-2000021",
        trackingNumber: "1Z000000000000021",
        packages: [{ trackingNumber: "1Z000000000000021" }],
        carrierCode: "ups",
        serviceCode: "ups_ground",
        costCents: 1185,
        currency: "USD",
        document: { url: "https://api.shipstation.com/v2/downloads/10/fixture/label-5000021.pdf" },
        shipDate: new Date("2026-12-14T00:00:00Z"),
      });
      expect(await provider.findLabel("return-key-1")).toEqual(bought);
    });

    it("buys a return label without a rate id, but refuses a key ShipStation would truncate", async () => {
      const { provider, calls } = setup();
      const input = returnPurchaseInput();
      await provider.purchaseLabel({
        ...input,
        rate: { ...input.rate, providerRateId: undefined },
      });
      expect(calls).toHaveLength(1);
      const longKey = await rejection(provider.purchaseLabel(returnPurchaseInput("k".repeat(51))));
      expect(longKey).toMatchObject({ kind: "rejected", detail: "purchaseLabel key too long" });
      expect(calls).toHaveLength(1);
    });

    it("finds a label by our key, ignoring voided and failed ones", async () => {
      // qa adopts what this returns after a lost response, so a dead label must never come back.
      const voided = { ...label, status: "voided", voided: true, external_shipment_id: "k" };
      const failed = { ...label, status: "error", external_shipment_id: "k" };
      const { provider, calls } = setup({
        "GET /v2/labels": () =>
          json({ ...labelsEmpty, labels: [voided, failed], total: 2, pages: 1 }),
      });
      expect(await provider.findLabel("k")).toBeNull();
      expect(calls.at(-1)?.url.searchParams.get("external_shipment_id")).toBe("k");
    });

    it("voids by label id and returns approval", async () => {
      const { provider, calls } = setup();
      expect(await provider.voidLabel("se-5000001")).toEqual({
        approved: true,
        message: "Request for refund submitted. This label has been voided.",
      });
      expect(calls.at(-1)).toMatchObject({ method: "PUT" });
      expect(calls.at(-1)?.url.pathname).toBe("/v2/labels/se-5000001/void");
    });

    it("returns approved: false rather than throwing", async () => {
      const { provider } = setup({
        "PUT /v2/labels/se-5000001/void": () => json(voidDeclined),
      });
      expect(await provider.voidLabel("se-5000001")).toEqual({
        approved: false,
        message: "This label has already been used and cannot be voided.",
      });
    });

    describe("status by label id", () => {
      const statusOf = (body: unknown, status = 200) =>
        setup({ "GET /v2/labels/se-5000001": () => json(body, status) });

      it.each([
        ["completed", label, 200, "active"],
        ["processing", { ...label, status: "processing" }, 200, "active"],
        ["voided", labelVoided, 200, "voided"],
        ["flagged voided", { ...label, voided: true }, 200, "voided"],
        ["unknown to ShipStation", error404, 404, "notFound"],
      ] as const)("reads a label that is %s", async (_case, body, status, expected) => {
        const { provider, calls } = statusOf(body, status);
        expect(await provider.getLabelStatus("se-5000001")).toBe(expected);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.method).toBe("GET");
      });

      it.each(["error", "something_new"])("won't guess at status %s", async (status) => {
        const { provider } = statusOf({ ...label, status });
        expect(await rejection(provider.getLabelStatus("se-5000001"))).toMatchObject({
          kind: "unavailable",
          detail: "getLabelStatus unexpected status",
        });
      });

      it("surfaces a transient failure with its message key", async () => {
        const { provider, failNext } = setup();
        failNext(500);
        expect(await rejection(provider.getLabelStatus("se-5000001"))).toMatchObject({
          messageKey: "errors.shipping.unavailable",
          status: 500,
        });
      });
    });
  });

  it("has scrubbed fixtures: no key, phone, email or account number", () => {
    const dir = new URL("./__fixtures__/", import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const text = readFileSync(new URL(file, dir), "utf8");
      expect(text, file).not.toMatch(/api[-_]?key"\s*:/i);
      expect(text, file).not.toMatch(/"(phone|email)"\s*:\s*"[^"]/);
      expect(text, file).not.toMatch(/"account_number"\s*:\s*"(?!X+")/);
    }
  });

  describe("manifests", () => {
    const input = {
      carrierExternalId: "se-1000002",
      shipDate: "2026-11-02",
      providerLabelIds: ["se-5000001", "se-5000002"],
    };

    it("creates an explicit manifest of the labels and returns its download", async () => {
      const { provider, calls } = setup();
      const made = await provider.createManifest(input);
      const call = calls.at(-1);
      expect(call?.method).toBe("POST");
      expect(call?.url.pathname).toBe("/v2/manifests");
      expect(call?.body).toEqual({
        carrier_id: "se-1000002",
        ship_date: "2026-11-02",
        label_ids: ["se-5000001", "se-5000002"],
      });
      expect(made).toEqual({
        providerManifestId: "se-6000001",
        providerLabelIds: ["se-5000001", "se-5000002"],
        document: {
          url: "https://api.shipstation.com/v2/downloads/10/fixture/manifest-6000001.pdf",
        },
      });
    });

    it("treats an in-progress manifest as unavailable, to be looked up later", async () => {
      const { provider } = setup({ "POST /v2/manifests": () => json(manifestInProgress) });
      expect(await rejection(provider.createManifest(input))).toMatchObject({
        kind: "unavailable",
        permanent: false,
      });
    });

    it("surfaces a carrier without manifests as notOffered", async () => {
      const { provider } = setup({
        "POST /v2/manifests": () => json(errorManifestCarrier, 400),
      });
      expect(await rejection(provider.createManifest(input))).toMatchObject({
        kind: "notOffered",
      });
    });

    it("refuses a manifest whose download isn't on a ShipStation host", async () => {
      const elsewhere = {
        ...manifestCreated,
        manifests: [
          {
            ...manifestCreated.manifests[0],
            manifest_download: { href: "https://evil.example.com/m.pdf" },
          },
        ],
      };
      const { provider } = setup({ "POST /v2/manifests": () => json(elsewhere) });
      expect(await rejection(provider.createManifest(input))).toMatchObject({
        kind: "unavailable",
        detail: "createManifest malformed",
      });
    });

    it("finds the day's manifests for a carrier account, and none when there are none", async () => {
      const { provider, calls } = setup();
      expect(await provider.findManifests(input)).toEqual([]);
      await provider.createManifest(input);
      const found = await provider.findManifests(input);
      const call = calls.at(-1);
      expect(call?.url.searchParams.get("carrier_id")).toBe("se-1000002");
      expect(call?.url.searchParams.get("ship_date_start")).toBe("2026-11-02T00:00:00.000Z");
      expect(call?.url.searchParams.get("ship_date_end")).toBe("2026-11-02T23:59:59.999Z");
      expect(found.map((m) => m.providerManifestId)).toEqual(["se-6000001"]);
      expect(found[0]?.providerLabelIds).toEqual(["se-5000001", "se-5000002"]);
    });
  });

  describe("errors", () => {
    it.each([
      [400, "rejected", "getRates 400 invalid_field_value"],
      [401, "unauthorized", "getRates 401 unauthorized"],
      [429, "unavailable", "getRates 429 rate_limit_exceeded"],
      [500, "unavailable", "getRates 500 unspecified"],
    ] as const)("maps %s to %s with only the error code", async (status, kind, detail) => {
      const { provider, failNext } = setup();
      failNext(status);
      const error = await rejection(provider.getRates(request));
      expect(error).toMatchObject({ kind, status, detail });
      expect(error.message).not.toContain("Evergreen");
    });

    it("maps a 2xx body it can't read to unavailable", async () => {
      const { provider } = setup({ "GET /v2/carriers": () => json({ carriers: "nope" }) });
      const error = await rejection(provider.listCarriers());
      expect(error).toMatchObject({ kind: "unavailable", detail: "listCarriers malformed" });
    });

    it("times a request out after timeoutMs", async () => {
      const provider = new ShipStationAdapter(
        { apiKey },
        {
          timeoutMs: 10,
          fetch: (_input, init) =>
            new Promise((_resolve, reject) =>
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
            ),
        },
      );
      expect(await rejection(provider.ping())).toMatchObject({ kind: "timeout" });
    });
  });
});

// Opt-in (SPEC-carriers success criterion 17), never in CI and never buys a label:
// `SHIPSTATION_LIVE_API_KEY=… pnpm --filter @woolrus/core test -- adapters/shipping/shipstation`.
describe.skipIf(!process.env.SHIPSTATION_LIVE_API_KEY)(
  "ShipStation adapter against the live API",
  () => {
    const live = new ShipStationAdapter({ apiKey: process.env.SHIPSTATION_LIVE_API_KEY ?? "" });

    it("pings, lists carriers, validates an address and quotes rates", async () => {
      await live.ping();
      const list = await live.listCarriers();
      expect(list.length).toBeGreaterThan(0);
      const check = await live.validateAddress(contractShipTo);
      expect(["verified", "corrected", "warning", "error"]).toContain(check.status);
      const quotes = await live.getRates({
        ...request,
        services: list.flatMap((c) =>
          c.services
            .filter((s) => s.domestic)
            .map((s) => ({
              carrierExternalId: c.externalId,
              code: s.code,
              providerData: s.providerData,
            })),
        ),
      });
      expect(quotes.length).toBeGreaterThan(0);
    }, 60_000);
  },
);

// Opt-in, never in CI: buys a real 2-package label, then voids it. Only with a ShipStation
// *sandbox* key, run by the user (it touches a real account, SPEC.md boundary):
// `SHIPSTATION_SANDBOX_API_KEY=… pnpm --filter @woolrus/core exec vitest run src/adapters/shipping/shipstation`.
describe.skipIf(!process.env.SHIPSTATION_SANDBOX_API_KEY)(
  "ShipStation adapter against the sandbox: multi-package shipments",
  () => {
    const sandbox = new ShipStationAdapter({
      apiKey: process.env.SHIPSTATION_SANDBOX_API_KEY ?? "",
    });

    it("rates a 2-package shipment and buys one label with a tracking number per package", async () => {
      const list = await sandbox.listCarriers();
      const quotes = await sandbox.getRates({
        ...twoBoxRequest,
        services: list.flatMap((c) =>
          c.services
            .filter((s) => s.domestic)
            .map((s) => ({
              carrierExternalId: c.externalId,
              code: s.code,
              providerData: s.providerData,
            })),
        ),
      });
      const rate = quotes.find((q) => q.providerRateId);
      if (!rate) throw new Error("the sandbox quoted no 2-package rate");
      const bought = await sandbox.purchaseLabel({
        ...multiPurchaseInput(`sandbox-multi-${Date.now()}`),
        rate: {
          providerRateId: rate.providerRateId,
          providerShipmentId: rate.providerShipmentId,
          carrierExternalId: rate.carrierExternalId,
          serviceCode: rate.serviceCode,
          providerData: {},
        },
      });
      try {
        expect(bought.packages).toHaveLength(2);
        expect(new Set(bought.packages.map((p) => p.trackingNumber)).size).toBe(2);
        expect(bought.trackingNumber).toBe(bought.packages[0]?.trackingNumber);
      } finally {
        await sandbox.voidLabel(bought.providerLabelId);
      }
    }, 120_000);
  },
);
