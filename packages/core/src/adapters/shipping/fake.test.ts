import { describe, expect, it } from "vitest";
import { contractShipFrom, contractShipTo, describeShippingProvider } from "./contract";
import {
  FAKE_SHIPMENT_SURCHARGE_CENTS,
  FakeBridgeSourceProvider,
  FakeShipStationProvider,
  fakeLabelPdf,
} from "./fake";
import type { CustomsDeclaration, RateRequest, ShippingProvider } from "./provider";

describeShippingProvider("FakeShipStationProvider", () => {
  const provider = new FakeShipStationProvider({ credentials: { apiKey: "fake-ss-key-123" } });
  return { provider, failNext: (f) => provider.failNext(f), secrets: ["fake-ss-key-123"] };
});

describeShippingProvider("FakeBridgeSourceProvider", () => {
  const provider = new FakeBridgeSourceProvider({
    credentials: { apiKey: "fake-bs-key-456", customerId: "C-98765" },
  });
  return {
    provider,
    failNext: (f) => provider.failNext(f),
    secrets: ["fake-bs-key-456", "C-98765"],
  };
});

async function request(provider: ShippingProvider, country = "US"): Promise<RateRequest> {
  const carriers = await provider.listCarriers();
  return {
    orderNumber: "1001",
    shipFrom: contractShipFrom,
    shipTo: { ...contractShipTo, country },
    residential: true,
    packages: [{ lengthIn: 10, widthIn: 8, heightIn: 4, weightOz: 16.2 }],
    items: [{ sku: "SKU-1", name: "Item", quantity: 1 }],
    services: carriers.flatMap((c) =>
      c.services.map((s) => ({
        carrierExternalId: c.externalId,
        code: s.code,
        providerData: s.providerData,
      })),
    ),
  };
}

describe("FakeShipStationProvider", () => {
  it("lists Demo Ground and Demo Express", async () => {
    const carriers = await new FakeShipStationProvider().listCarriers();
    expect(carriers.map((c) => c.name)).toEqual(["Demo Ground", "Demo Express"]);
  });

  it("quotes every service in one request, each with a rate id and an estimate", async () => {
    const provider = new FakeShipStationProvider();
    const req = await request(provider);
    provider.requests.length = 0;
    const rates = await provider.getRates(req);
    expect(provider.requests).toEqual([{ operation: "getRates", parcelCount: 1 }]);
    expect(rates.map((r) => r.serviceCode)).toEqual([
      "demo_ground",
      "demo_ground_saver",
      "demo_express",
    ]);
    for (const rate of rates) {
      expect(rate.providerRateId).toBeTruthy();
      expect(rate.deliveryDays).toBeGreaterThan(0);
    }
    // 17 oz rounded up: 450 + 12 × 17.
    expect(rates[0]?.amountCents).toBe(654);
  });

  it("quotes only international services abroad, and drops services it doesn't know", async () => {
    const provider = new FakeShipStationProvider();
    const req = await request(provider, "CA");
    req.services.push({ carrierExternalId: "se-unknown", code: "x", providerData: {} });
    const rates = await provider.getRates(req);
    expect(rates.map((r) => r.serviceCode)).toEqual(["demo_express_intl"]);
  });

  it("buys from the rate id alone, even in another instance", async () => {
    const quoting = new FakeShipStationProvider();
    const req = await request(quoting);
    const [rate] = await quoting.getRates(req);
    const buying = new FakeShipStationProvider();
    const label = await buying.purchaseLabel({
      rate: {
        providerRateId: rate?.providerRateId,
        carrierExternalId: "ignored",
        serviceCode: "x",
        providerData: {},
      },
      shipment: req,
      packageNumbers: [1],
      idempotencyKey: "key-1",
      reference: "1001",
      format: "pdf",
      size: "4x6",
    });
    expect(label.costCents).toBe(rate?.amountCents);
    expect("url" in label.document && label.document.url.startsWith("data:application/pdf")).toBe(
      true,
    );
    await expect(
      buying.purchaseLabel({
        rate: { carrierExternalId: "se-demo-ground", serviceCode: "demo_ground", providerData: {} },
        shipment: req,
        packageNumbers: [1],
        idempotencyKey: "key-2",
        reference: "1001",
        format: "pdf",
        size: "4x6",
      }),
    ).rejects.toMatchObject({ kind: "rejected", detail: "purchaseLabel 400 rate_not_found" });
  });

  it("returns the label already bought for the same key, and shares labels it is given", async () => {
    const labels = new Map();
    const provider = new FakeShipStationProvider({ labels });
    const req = await request(provider);
    const [rate] = await provider.getRates(req);
    const input = {
      rate: {
        providerRateId: rate?.providerRateId,
        carrierExternalId: "",
        serviceCode: "",
        providerData: {},
      },
      shipment: req,
      packageNumbers: [1],
      idempotencyKey: "same-key",
      reference: "1001",
      format: "pdf" as const,
      size: "4x6" as const,
    };
    const first = await provider.purchaseLabel(input);
    expect((await provider.purchaseLabel(input)).providerLabelId).toBe(first.providerLabelId);
    const other = new FakeShipStationProvider({ labels });
    expect((await other.findLabel("same-key"))?.providerLabelId).toBe(first.providerLabelId);
  });

  it("declines to void a label twice", async () => {
    const provider = new FakeShipStationProvider();
    const req = await request(provider);
    const [rate] = await provider.getRates(req);
    const label = await provider.purchaseLabel({
      rate: {
        providerRateId: rate?.providerRateId,
        carrierExternalId: "",
        serviceCode: "",
        providerData: {},
      },
      shipment: req,
      packageNumbers: [1],
      idempotencyKey: "void-key",
      reference: "1001",
      format: "pdf",
      size: "4x6",
    });
    expect(await provider.voidLabel(label.providerLabelId)).toEqual({ approved: true });
    expect(await provider.voidLabel(label.providerLabelId)).toMatchObject({ approved: false });
  });

  it("rejects the void of package n when the ship-to line 2 says VOID-REJECT-n", async () => {
    const provider = new FakeShipStationProvider();
    const req = await request(provider);
    req.shipTo.address2 = "Unit 4 VOID-REJECT-2";
    const [rate] = await provider.getRates(req);
    const buy = (packageNumber: number) =>
      provider.purchaseLabel({
        rate: {
          providerRateId: rate?.providerRateId,
          carrierExternalId: "",
          serviceCode: "",
          providerData: {},
        },
        shipment: req,
        idempotencyKey: `reject-key-${packageNumber}`,
        packageNumbers: [packageNumber],
        reference: "1001",
        format: "pdf",
        size: "4x6",
      });
    const one = await buy(1);
    const two = await buy(2);
    expect(await provider.voidLabel(two.providerLabelId)).toMatchObject({ approved: false });
    expect(await provider.voidLabel(two.providerLabelId)).toMatchObject({ approved: false });
    expect(await provider.voidLabel(one.providerLabelId)).toEqual({ approved: true });
  });

  it("corrects an address line containing Street, verifies others, and fails 00000", async () => {
    const provider = new FakeShipStationProvider();
    const corrected = await provider.validateAddress({
      ...contractShipTo,
      address1: "12 Elm Street",
    });
    expect(corrected).toMatchObject({
      status: "corrected",
      residential: true,
      address: { address1: "12 Elm St" },
    });
    expect(await provider.validateAddress({ ...contractShipTo, company: "Acme" })).toMatchObject({
      status: "verified",
      residential: false,
    });
    expect(
      await provider.validateAddress({ ...contractShipTo, postalCode: "00000" }),
    ).toMatchObject({
      status: "error",
    });
  });

  it("refuses credentials set to 'invalid'", async () => {
    const provider = new FakeShipStationProvider({ credentials: { apiKey: "invalid" } });
    await expect(provider.ping()).rejects.toMatchObject({ kind: "unauthorized" });
  });

  it("waits its latency on each request", async () => {
    const provider = new FakeShipStationProvider({ latencyMs: 50 });
    const started = performance.now();
    await provider.ping();
    expect(performance.now() - started).toBeGreaterThanOrEqual(45);
  });
});

describe("FakeBridgeSourceProvider", () => {
  it("has no address validation or label lookup", () => {
    const provider: ShippingProvider = new FakeBridgeSourceProvider();
    expect(provider.validateAddress).toBeUndefined();
    expect(provider.findLabel).toBeUndefined();
    expect(provider.capabilities).toEqual({
      addressValidation: false,
      labelLookup: false,
      void: true,
      manifests: false,
      purchase: true,
      returnLabels: false,
    });
  });

  it("can be quote-only: purchase is false and buying is refused", async () => {
    const provider = new FakeBridgeSourceProvider({ quoteOnly: true });
    expect(provider.capabilities.purchase).toBe(false);
    await expect(provider.purchaseLabel({} as never)).rejects.toMatchObject({
      kind: "rejected",
      detail: "bookingDisabled",
    });
    expect(provider.requests).toEqual([]);
  });

  it("keeps its custom package type in each service's providerData", async () => {
    const carriers = await new FakeBridgeSourceProvider().listCarriers();
    expect(carriers.map((c) => c.name)).toEqual(["Demo Ground", "Demo Express"]);
    for (const s of carriers.flatMap((c) => c.services)) {
      expect(s.providerData).toEqual({ packageTypeCode: "CUSTOM" });
    }
  });

  it("quotes one service per request, with no rate id, estimate or expiry", async () => {
    const provider = new FakeBridgeSourceProvider();
    const req = await request(provider);
    provider.requests.length = 0;
    const rates = await provider.getRates(req);
    expect(provider.requests).toHaveLength(4);
    expect(provider.requests.map((r) => r.serviceCode).sort()).toEqual([
      "EXP",
      "EXPINTL",
      "GND",
      "GNDECO",
    ]);
    expect(rates.map((r) => r.serviceCode).sort()).toEqual(["EXP", "GND", "GNDECO"]);
    for (const rate of rates) {
      expect(rate.providerRateId).toBeUndefined();
      expect(rate.deliveryDays).toBeUndefined();
      expect(rate.expiresAt).toBeUndefined();
    }
  });

  it("quotes at most four services at once", async () => {
    const provider = new FakeBridgeSourceProvider({ latencyMs: 40 });
    const req = await request(provider);
    req.services = [...req.services, ...req.services]; // 8 quotes → two rounds
    const started = performance.now();
    await provider.getRates(req);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(75);
    expect(elapsed).toBeLessThan(160);
  });

  it("refuses a quote without its package type", async () => {
    const provider = new FakeBridgeSourceProvider();
    const req = await request(provider);
    req.services = req.services.map((s) => ({ ...s, providerData: {} }));
    await expect(provider.getRates(req)).rejects.toMatchObject({
      kind: "rejected",
      detail: "getRates 422 PACKAGE_TYPE_REQUIRED",
    });
  });

  it("books from the shipment without a rate id and returns the PDF bytes", async () => {
    const provider = new FakeBridgeSourceProvider();
    const req = await request(provider);
    const label = await provider.purchaseLabel({
      rate: {
        carrierExternalId: "DEMOGND",
        serviceCode: "GND",
        providerData: { packageTypeCode: "CUSTOM" },
      },
      shipment: req,
      packageNumbers: [1],
      idempotencyKey: "bs-key",
      reference: "1001",
      format: "pdf",
      size: "4x6",
    });
    expect(label.providerLabelId).toMatch(/^BS\d{10}$/);
    expect(label.costCents).toBe(430 + 13 * 17);
    expect("pdf" in label.document && new TextDecoder().decode(label.document.pdf)).toMatch(
      /^%PDF-1\.4/,
    );
  });
});

describe("fake purchase triggers", () => {
  async function buy(
    provider: FakeShipStationProvider,
    address2: string,
    key: string,
    packageNumber = 1,
  ) {
    const req = { ...(await request(provider)) };
    req.shipTo = { ...req.shipTo, address2 };
    const [rate] = await provider.getRates(req);
    return provider.purchaseLabel({
      rate: {
        providerRateId: rate?.providerRateId,
        carrierExternalId: "",
        serviceCode: "",
        providerData: {},
      },
      shipment: req,
      packageNumbers: [packageNumber],
      idempotencyKey: key,
      reference: "1001",
      format: "pdf",
      size: "4x6",
    });
  }

  it("refuses only the package a FAIL-BUY-<n> line names, with notOffered", async () => {
    const provider = new FakeShipStationProvider();
    await expect(buy(provider, "Apt FAIL-BUY-2", "k-fail", 2)).rejects.toMatchObject({
      kind: "notOffered",
    });
    expect((await buy(provider, "Apt FAIL-BUY-2", "k-ok", 1)).providerLabelId).toBeTruthy();
  });

  it("loses the first SLOW-BUY response after buying, then answers from the label it bought", async () => {
    const provider = new FakeShipStationProvider();
    await expect(buy(provider, "SLOW-BUY", "k-slow")).rejects.toMatchObject({ kind: "timeout" });
    expect(await provider.findLabel("k-slow")).not.toBeNull();
    expect((await buy(provider, "SLOW-BUY", "k-slow")).providerLabelId).toBeTruthy();
    expect(provider.requests.filter((r) => r.operation === "purchaseLabel")).toHaveLength(2);
  });
});

const declaration: CustomsDeclaration = {
  contents: "merchandise",
  nonDelivery: "return_to_sender",
  items: [
    {
      sku: "SKU-1",
      description: "Soap",
      quantity: 1,
      valueCents: 1000,
      currency: "USD",
      hsCode: "340111",
      countryOfOrigin: "US",
    },
  ],
};

describe.each([
  ["FakeShipStationProvider", () => new FakeShipStationProvider()],
  ["FakeBridgeSourceProvider", () => new FakeBridgeSourceProvider()],
])("%s customs", (_, make) => {
  const buy = async (provider: ShippingProvider, shipment: RateRequest) => {
    const [rate] = await provider.getRates(shipment);
    const service = shipment.services.find((s) => s.code === rate?.serviceCode);
    return provider.purchaseLabel({
      rate: {
        providerRateId: rate?.providerRateId,
        carrierExternalId: rate?.carrierExternalId ?? "",
        serviceCode: rate?.serviceCode ?? "",
        providerData: service?.providerData ?? {},
      },
      shipment,
      packageNumbers: [1],
      idempotencyKey: crypto.randomUUID(),
      reference: "1001",
      format: "pdf",
      size: "4x6",
    });
  };

  it("echoes the declaration it was sent with a rate request", async () => {
    const provider = make();
    await provider.getRates({ ...(await request(provider, "CA")), customs: declaration });
    expect(provider.requests.find((r) => r.operation === "getRates")?.customs).toEqual(declaration);
  });

  it("refuses an international purchase without customs, and buys with it", async () => {
    const provider = make();
    const abroad = await request(provider, "CA");
    await expect(buy(provider, abroad)).rejects.toMatchObject({ kind: "rejected" });
    await expect(buy(provider, { ...abroad, customs: declaration })).resolves.toBeDefined();
  });

  it("buys a domestic shipment without customs", async () => {
    const provider = make();
    await expect(buy(provider, await request(provider, "US"))).resolves.toBeDefined();
  });
});

describe.each([
  ["FakeShipStationProvider", () => new FakeShipStationProvider()],
  ["FakeBridgeSourceProvider", () => new FakeBridgeSourceProvider()],
])("%s multi-box shipments", (_, make) => {
  const second = { lengthIn: 12, widthIn: 10, heightIn: 6, weightOz: 31.5 };
  const price = (rates: { serviceCode: string; amountCents: number }[], code: string) =>
    rates.find((r) => r.serviceCode === code)?.amountCents;

  it("charges the per-shipment surcharge once, so a group costs less than its boxes alone", async () => {
    const provider = make();
    const one = await request(provider);
    const [code] = one.services
      .filter((s) => s.code !== "demo_express_intl" && s.code !== "EXPINTL")
      .map((s) => s.code);
    if (!code) throw new Error("no domestic service");
    const first = price(await provider.getRates(one), code) ?? 0;
    const alone = price(await provider.getRates({ ...one, packages: [second] }), code) ?? 0;
    const together = price(
      await provider.getRates({ ...one, packages: [...one.packages, second] }),
      code,
    );
    expect(together).toBe(first + alone - FAKE_SHIPMENT_SURCHARGE_CENTS);
    expect(provider.requests.filter((r) => r.operation === "getRates").at(-1)?.parcelCount).toBe(2);
  });

  it("quotes no multi-box rate for a service a NO-MULTI-<code> line names, singles unchanged", async () => {
    const provider = make();
    const req = await request(provider);
    const [named, other] = req.services.map((s) => s.code);
    req.shipTo = { ...req.shipTo, address2: `Apt NO-MULTI-${named}` };
    const singles = await provider.getRates(req);
    expect(singles.map((r) => r.serviceCode)).toContain(named);
    const group = await provider.getRates({ ...req, packages: [...req.packages, second] });
    expect(group.map((r) => r.serviceCode)).not.toContain(named);
    expect(group.map((r) => r.serviceCode)).toContain(other);
  });

  it("quotes nothing for more boxes than a MAX-BOXES-<n> line allows, n boxes as usual", async () => {
    const provider = make();
    const req = await request(provider);
    req.shipTo = { ...req.shipTo, address2: "Unit 4 MAX-BOXES-2" };
    const two = await provider.getRates({ ...req, packages: [...req.packages, second] });
    expect(two.length).toBeGreaterThan(0);
    const three = await provider.getRates({ ...req, packages: [...req.packages, second, second] });
    expect(three).toEqual([]);
  });
});

describe("fake multi-box labels", () => {
  it("returns a tracking number per box, the first as the master, and a PDF page per box", async () => {
    const provider = new FakeShipStationProvider();
    const one = await request(provider);
    const req = {
      ...one,
      packages: [...one.packages, { lengthIn: 6, widthIn: 6, heightIn: 6, weightOz: 8 }],
    };
    const [rate] = await provider.getRates(req);
    const label = await provider.purchaseLabel({
      rate: {
        providerRateId: rate?.providerRateId,
        carrierExternalId: "",
        serviceCode: "",
        providerData: {},
      },
      shipment: req,
      packageNumbers: [2, 3],
      idempotencyKey: "multi-key",
      reference: "1001",
      format: "pdf",
      size: "4x6",
    });
    expect(label.packages).toHaveLength(2);
    expect(label.trackingNumber).toBe(label.packages[0]?.trackingNumber);
    expect(label.packages[0]?.trackingNumber).not.toBe(label.packages[1]?.trackingNumber);
    expect("url" in label.document && atob(label.document.url.split(",")[1] ?? "")).toContain(
      "/Count 2",
    );
  });

  it("refuses a label covering the package a FAIL-BUY-<n> line names", async () => {
    const provider = new FakeShipStationProvider();
    const req = await request(provider);
    req.shipTo = { ...req.shipTo, address2: "FAIL-BUY-3" };
    const [rate] = await provider.getRates(req);
    await expect(
      provider.purchaseLabel({
        rate: {
          providerRateId: rate?.providerRateId,
          carrierExternalId: "",
          serviceCode: "",
          providerData: {},
        },
        shipment: { ...req, packages: [...req.packages, ...req.packages] },
        packageNumbers: [2, 3],
        idempotencyKey: "fail-multi",
        reference: "1001",
        format: "pdf",
        size: "4x6",
      }),
    ).rejects.toMatchObject({ kind: "notOffered" });
  });

  it("builds a valid PDF with one page per box", () => {
    const pdf = fakeLabelPdf("X", 3);
    expect(pdf).toContain("/Count 3");
    expect(pdf.match(/\/Type \/Page /g)).toHaveLength(3);
    expect(fakeLabelPdf("X")).toContain("/Count 1");
  });
});
