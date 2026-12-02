import { describe, expect, it } from "vitest";
import { addressKey, orderAddressKey } from "./address-key";

// SPEC-combined-orders "Address key and suggestions", success criterion 1 (unit).

const base = {
  name: "Ana Pérez",
  company: "",
  address1: "123 Main St.",
  address2: "Apt 4",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

describe("addressKey", () => {
  it.each([
    ["case", { ...base, name: "ANA PÉREZ", city: "austin" }],
    ["punctuation", { ...base, address1: "123 Main St", name: "Ana Pérez," }],
    ["whitespace", { ...base, address1: "  123   Main\tSt. ", city: " Austin " }],
    ["accents", { ...base, name: "Ana Perez" }],
    ["# for Apt", { ...base, address2: "#4" }],
    ["# after Apt", { ...base, address2: "Apt #4" }],
    ["Apartment for Apt", { ...base, address2: "Apartment 4" }],
    ["ZIP+4", { ...base, postalCode: "78701-1234" }],
    ["ZIP+4 without a dash", { ...base, postalCode: "787011234" }],
    ["lower-case country", { ...base, country: "us" }],
  ])("ignores %s", (_, other) => {
    expect(addressKey(other)).toBe(addressKey(base));
  });

  it("treats Suite and Ste as the same", () => {
    const suite = addressKey({ ...base, address2: "Suite 200" });
    expect(addressKey({ ...base, address2: "Ste 200" })).toBe(suite);
    expect(addressKey({ ...base, address2: "STE. 200" })).toBe(suite);
    expect(addressKey({ ...base, address2: "Suite #200" })).toBe(suite);
  });

  it.each([
    ["recipient", { name: "Ben Pérez" }],
    ["company", { company: "Acme" }],
    ["street", { address1: "124 Main St" }],
    ["unit", { address2: "Apt 5" }],
    ["city", { city: "Dallas" }],
    ["state", { state: "OK" }],
    ["postcode", { postalCode: "78702" }],
    ["country", { country: "MX" }],
  ])("tells a different %s apart", (_, change) => {
    expect(addressKey({ ...base, ...change })).not.toBe(addressKey(base));
  });

  it("keeps the whole postcode outside the US", () => {
    const ca = { ...base, country: "CA", state: "ON", postalCode: "M5V 2T6" };
    expect(addressKey({ ...ca, postalCode: "M5V2T6" })).toBe(addressKey(ca));
    expect(addressKey({ ...ca, postalCode: "M5V 2T7" })).not.toBe(addressKey(ca));
  });

  it("keeps a field's words apart from the next field's", () => {
    expect(addressKey({ ...base, address1: "123 Main", address2: "St Apt 4" })).not.toBe(
      addressKey(base),
    );
  });

  it("has no key without a street", () => {
    expect(addressKey({ ...base, address1: "  " })).toBeNull();
    expect(addressKey({})).toBeNull();
    expect(addressKey(null)).toBeNull();
    expect(addressKey("1 Main St")).toBeNull();
  });
});

describe("orderAddressKey", () => {
  it("reads the ship-to as resolved before the carrier's check, otherwise the Woo address", () => {
    const resolved = { ...base, address1: "500 Congress Ave" };
    expect(orderAddressKey({ shipToOriginal: resolved, shippingAddress: base })).toBe(
      addressKey(resolved),
    );
    expect(orderAddressKey({ shipToOriginal: null, shippingAddress: base })).toBe(addressKey(base));
  });

  it("ignores the carrier's correction of the ship-to", () => {
    const corrected = { ...base, address1: "123 MAIN ST", postalCode: "78701-2345", city: "AUS" };
    expect(
      orderAddressKey({ shipTo: corrected, shipToOriginal: base, shippingAddress: base }),
    ).toBe(addressKey(base));
  });
});
