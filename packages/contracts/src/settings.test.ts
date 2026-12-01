import { describe, expect, it } from "vitest";
import { toFieldErrors } from "./base";
import { SetSecretInput, UpdateSettingsInput } from "./settings";

const address = {
  name: "Shipping Dept",
  phone: "555-123-4567",
  address1: "1 Warehouse Way",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

function fieldErrors(input: unknown) {
  const result = UpdateSettingsInput.safeParse(input);
  return result.success ? {} : toFieldErrors(result.error.issues);
}

describe("UpdateSettingsInput", () => {
  it("accepts a full, valid patch", () => {
    const patch = {
      shipFromAddress: { ...address, company: "Woolrus", email: "ship@example.com" },
      wooStoreUrl: "https://shop.example.com",
      lumexiaBaseUrl: "https://lumexia.example.com",
      syncIntervalMinutes: 5,
      stationIdleLockMinutes: 10,
      claimExpiryMinutes: 30,
      pickBatchMaxOrders: 10,
      pickBatchSuggestionCount: 3,
      pickBatchMaxWeightOz: 3200,
      stageSlaMinutes: { PENDING: 240, QA: 60 },
      weightDisplay: "LB_DECIMAL",
      piiRetentionDays: 365,
      qaMustDifferFromPacker: true,
    };
    expect(UpdateSettingsInput.parse(patch)).toEqual(patch);
  });

  it("accepts an empty patch and clearing nullable fields", () => {
    expect(fieldErrors({})).toEqual({});
    expect(
      fieldErrors({ wooStoreUrl: null, lumexiaBaseUrl: null, piiRetentionDays: null }),
    ).toEqual({});
  });

  it("takes a cart weight limit of 16–8000 oz, or null for off (SPEC-picking A1)", () => {
    for (const limit of [16, 8000, null]) {
      expect(fieldErrors({ pickBatchMaxWeightOz: limit })).toEqual({});
    }
  });

  it("takes a pick groups catch-all name of 1–60 characters, trimmed, or null (SPEC-picking A2)", () => {
    expect(UpdateSettingsInput.parse({ pickGroupCatchAllName: " Other " })).toEqual({
      pickGroupCatchAllName: "Other",
    });
    for (const name of ["x".repeat(60), null]) {
      expect(fieldErrors({ pickGroupCatchAllName: name })).toEqual({});
    }
  });

  it("takes a Rate Lab combination cap of 1–2000", () => {
    expect(fieldErrors({ rateLabMaxCombinations: 1 })).toEqual({});
    expect(fieldErrors({ rateLabMaxCombinations: 2000 })).toEqual({});
    for (const cap of [0, 2001, 2.5, null]) {
      expect(Object.keys(fieldErrors({ rateLabMaxCombinations: cap }))).toEqual([
        "rateLabMaxCombinations",
      ]);
    }
  });

  it("takes packing check modes off or warn, and a 5–100 estimate threshold (SPEC-packing A1)", () => {
    expect(
      fieldErrors({
        packCheckOverMax: "WARN",
        packCheckUnderMin: "WARN",
        packCheckWeightOff: "OFF",
        packCheckWeightStale: "WARN",
        packCheckNoFit: "OFF",
        packCheckBoxNotScanned: "WARN",
        packCheckCustomDimensions: "WARN",
        packCheckWeightOffPercent: 5,
      }),
    ).toEqual({});
    expect(fieldErrors({ packCheckWeightOffPercent: 100 })).toEqual({});
    for (const percent of [4, 101, 12.5, null]) {
      expect(Object.keys(fieldErrors({ packCheckWeightOffPercent: percent }))).toEqual([
        "packCheckWeightOffPercent",
      ]);
    }
    // Block is selectable for every check (SPEC-packing A1, over max included).
    expect(fieldErrors({ packCheckNoFit: "BLOCK", packCheckOverMax: "BLOCK" })).toEqual({});
  });

  it("refuses switching the over max check off", () => {
    expect(fieldErrors({ packCheckOverMax: "OFF" })).toEqual({
      packCheckOverMax: "errors.settings.checkCannotBeOff",
    });
  });

  it("normalizes the state code to upper case", () => {
    const result = UpdateSettingsInput.parse({ shipFromAddress: { ...address, state: " tx " } });
    expect(result.shipFromAddress?.state).toBe("TX");
  });

  it("refuses a username or password in an integration URL", () => {
    // It would be stored and shown in plain text, outside the encrypted secrets.
    expect(fieldErrors({ wooStoreUrl: "https://ck_x:cs_y@shop.example.com" })).toEqual({
      wooStoreUrl: "errors.field.urlCredentials",
    });
    expect(fieldErrors({ lumexiaBaseUrl: "https://key@lumexia.example.com" })).toEqual({
      lumexiaBaseUrl: "errors.field.urlCredentials",
    });
  });

  it("caps integration URLs at 2048 characters and trims them", () => {
    const long = `https://shop.example.com/${"a".repeat(2049 - 25)}`;
    expect(long).toHaveLength(2049);
    expect(fieldErrors({ wooStoreUrl: long })).toEqual({ wooStoreUrl: "errors.field.tooBig" });
    expect(fieldErrors({ wooStoreUrl: long.slice(0, 2048) })).toEqual({});
    expect(
      UpdateSettingsInput.parse({ wooStoreUrl: " https://shop.example.com " }).wooStoreUrl,
    ).toBe("https://shop.example.com");
  });

  it("allows http only for localhost hosts", () => {
    expect(fieldErrors({ wooStoreUrl: "http://localhost:8090" })).toEqual({});
    expect(fieldErrors({ wooStoreUrl: "http://shop.localhost" })).toEqual({});
    expect(fieldErrors({ wooStoreUrl: "http://shop.example.com" })).toEqual({
      wooStoreUrl: "errors.field.urlHttps",
    });
    expect(fieldErrors({ wooStoreUrl: "not a url" })).toEqual({
      wooStoreUrl: "errors.field.urlHttps",
    });
  });

  it("allows http for Lumexia on the local network, and only there", () => {
    for (const url of [
      "http://192.168.1.20:3000",
      "http://10.0.0.5",
      "http://172.16.4.2/api/v1",
      "http://172.31.255.1",
      "http://127.0.0.1:3100",
      "http://[::1]:3000",
      "http://[fd12:3456::7]",
      "http://lumexia",
      "http://lumexia.local:3000",
      "http://lumexia.lan",
      "http://lumexia.internal",
      "http://lumexia.home.arpa",
      "http://localhost:3100",
      "https://lumexia.example.com",
    ]) {
      expect(fieldErrors({ lumexiaBaseUrl: url }), url).toEqual({});
    }
    for (const url of [
      "http://lumexia.example.com",
      "http://172.32.0.1",
      "http://8.8.8.8",
      "http://[2001:db8::1]",
      "ftp://192.168.1.20",
      "not a url",
    ]) {
      expect(fieldErrors({ lumexiaBaseUrl: url }), url).toEqual({
        lumexiaBaseUrl: "errors.field.urlHttpsOrLocal",
      });
    }
    // WooCommerce keeps the stricter rule: a store is on the internet.
    expect(fieldErrors({ wooStoreUrl: "http://192.168.1.20" })).toEqual({
      wooStoreUrl: "errors.field.urlHttps",
    });
  });

  it.each([
    ["missing phone", { phone: undefined }, "shipFromAddress.phone"],
    ["missing name", { name: "" }, "shipFromAddress.name"],
    ["3-letter state", { state: "TEX" }, "shipFromAddress.state"],
    ["bad ZIP", { postalCode: "7870" }, "shipFromAddress.postalCode"],
    ["non-US country", { country: "CA" }, "shipFromAddress.country"],
    ["bad email", { email: "nope" }, "shipFromAddress.email"],
  ])("rejects a ship-from address with %s", (_, change, field) => {
    expect(Object.keys(fieldErrors({ shipFromAddress: { ...address, ...change } }))).toEqual([
      field,
    ]);
  });

  it.each([
    ["syncIntervalMinutes", 0],
    ["syncIntervalMinutes", 61],
    ["syncIntervalMinutes", 1.5],
    ["stationIdleLockMinutes", 0],
    ["stationIdleLockMinutes", 121],
    ["claimExpiryMinutes", 4],
    ["claimExpiryMinutes", 481],
    ["claimExpiryMinutes", 7.5],
    ["pickBatchMaxOrders", 1],
    ["pickBatchMaxOrders", 51],
    ["pickBatchMaxOrders", 2.5],
    ["pickBatchSuggestionCount", 0],
    ["pickBatchSuggestionCount", 11],
    ["pickBatchSuggestionCount", 1.5],
    ["pickBatchMaxWeightOz", 15],
    ["pickBatchMaxWeightOz", 8001],
    ["pickBatchMaxWeightOz", 100.5],
    ["pickGroupCatchAllName", ""],
    ["pickGroupCatchAllName", "   "],
    ["pickGroupCatchAllName", "x".repeat(61)],
    ["pickGroupsAllowMultiple", "yes"],
    ["piiRetentionDays", 29],
    ["piiRetentionDays", 3651],
    ["weightDisplay", "KG"],
    ["qaMustDifferFromPacker", "yes"],
  ])("rejects %s = %j", (field, value) => {
    expect(Object.keys(fieldErrors({ [field]: value }))).toEqual([field]);
  });

  it.each([
    [{ PENDING: 0 }, "stageSlaMinutes.PENDING"],
    [{ READY: 10_081 }, "stageSlaMinutes.READY"],
    [{ COMPLETED: 60 }, "stageSlaMinutes"],
  ])("rejects SLA thresholds %j", (sla, field) => {
    expect(Object.keys(fieldErrors({ stageSlaMinutes: sla }))).toEqual([field]);
  });
});

describe("SetSecretInput", () => {
  function secretErrors(input: unknown) {
    const result = SetSecretInput.safeParse(input);
    return result.success ? {} : toFieldErrors(result.error.issues);
  }

  it.each([
    ["an empty value", "", "errors.field.required"],
    ["a value of only spaces", "   ", "errors.field.required"],
    ["a value over 500 characters", "x".repeat(501), "errors.field.tooBig"],
  ])("rejects %s", (_, value, key) => {
    expect(secretErrors({ name: "wooConsumerKey", value })).toEqual({ value: key });
  });

  it("accepts 500 characters and trims the value", () => {
    expect(
      SetSecretInput.parse({ name: "wooConsumerKey", value: "x".repeat(500) }).value,
    ).toHaveLength(500);
    expect(SetSecretInput.parse({ name: "wooConsumerKey", value: "  abc  " }).value).toBe("abc");
  });

  it("rejects an unknown secret name", () => {
    expect(Object.keys(secretErrors({ name: "nope", value: "abc" }))).toEqual(["name"]);
  });
});

describe("emailFrom", () => {
  it.each([
    "no-reply@example.com",
    "Woolrus <no-reply@example.com>",
    "  Woolrus Warehouse <ops@mail.example.com>  ",
  ])("accepts %j", (value) => {
    expect(fieldErrors({ emailFrom: value })).toEqual({});
  });

  it("trims the value and clears with null", () => {
    expect(UpdateSettingsInput.parse({ emailFrom: " a@example.com " }).emailFrom).toBe(
      "a@example.com",
    );
    expect(fieldErrors({ emailFrom: null })).toEqual({});
  });

  it.each([
    "",
    "not an address",
    "Woolrus no-reply@example.com",
    "Woolrus <no-reply@example.com",
    "<no-reply@example.com>",
    "Woolrus <a@example.com>, b@example.com",
    `${"x".repeat(250)}@example.com`,
  ])("rejects %j", (value) => {
    expect(Object.keys(fieldErrors({ emailFrom: value }))).toEqual(["emailFrom"]);
  });
});

describe("resendApiKey", () => {
  it("is a secret name", () => {
    expect(SetSecretInput.parse({ name: "resendApiKey", value: "re_123" }).name).toBe(
      "resendApiKey",
    );
  });
});
