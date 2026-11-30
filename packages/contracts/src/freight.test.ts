import { describe, expect, it } from "vitest";
import {
  CreateFreightCarrierInput,
  FREIGHT_NOTE_PLACEHOLDERS,
  freightTrackingUrl,
  renderFreightNote,
  unknownPlaceholders,
} from "./freight";

const full = {
  customer_first_name: "Maria",
  customer_name: "Maria Lopez",
  company: "Lopez Boutique",
  order_number: "27031",
  carrier: "DDS Freight",
  bol: "BOL-104233",
  tracking_url: "https://track.example.com/BOL-104233",
  pickup_date: "Nov 30, 2026",
  pallet_count: 2,
  store_name: "Essentials by Catalina",
};

describe("renderFreightNote", () => {
  it("fills every placeholder", () => {
    const template = FREIGHT_NOTE_PLACEHOLDERS.map((name) => `${name}={${name}}`).join("\n");
    expect(renderFreightNote(template, full)).toBe(
      [
        "customer_first_name=Maria",
        "customer_name=Maria Lopez",
        "company=Lopez Boutique",
        "order_number=27031",
        "carrier=DDS Freight",
        "bol=BOL-104233",
        "tracking_url=https://track.example.com/BOL-104233",
        "pickup_date=Nov 30, 2026",
        "pallet_count=2",
        "store_name=Essentials by Catalina",
      ].join("\n"),
    );
  });

  it("fills a placeholder each time it appears", () => {
    expect(renderFreightNote("{bol} / {bol}", { bol: "B1" })).toBe("B1 / B1");
  });

  it("renders empty, null and missing values as nothing", () => {
    expect(
      renderFreightNote("Hi {customer_first_name}, {company}|{pickup_date}|{bol}", {
        customer_first_name: "",
        company: null,
        pickup_date: undefined,
      }),
    ).toBe("Hi , ||");
  });

  it("renders a zero pallet count, not nothing", () => {
    expect(renderFreightNote("{pallet_count}", { pallet_count: 0 })).toBe("0");
  });

  it("leaves text without placeholders exactly as typed, braces and line breaks included", () => {
    const text = "Good afternoon,\n{ not a token } and {}\r\nThanks!";
    expect(renderFreightNote(text, full)).toBe(text);
  });

  it("leaves unknown tokens as typed", () => {
    expect(renderFreightNote("{bol} {nope}", { bol: "B1" })).toBe("B1 {nope}");
  });
});

describe("unknownPlaceholders", () => {
  it("finds none in a template of known placeholders", () => {
    expect(unknownPlaceholders("{customer_name} {bol} {store_name}")).toEqual([]);
  });

  it("lists each unknown token once, in order, and is case-sensitive", () => {
    expect(unknownPlaceholders("{first_name} {BOL} {first_name} {bol}")).toEqual([
      "first_name",
      "BOL",
    ]);
  });
});

describe("freightTrackingUrl", () => {
  it("puts the BOL in place of {bol}, encoded", () => {
    expect(freightTrackingUrl("https://t.example.com/?pro={bol}", "A 1/2")).toBe(
      "https://t.example.com/?pro=A%201%2F2",
    );
  });
});

describe("CreateFreightCarrierInput", () => {
  const base = { idempotencyKey: "key-12345678", name: "Estes" };

  it("turns blank optional fields into null", () => {
    expect(
      CreateFreightCarrierInput.parse({
        ...base,
        trackingUrl: " ",
        astProvider: "",
        noteTemplate: "",
      }),
    ).toMatchObject({ trackingUrl: null, astProvider: null, noteTemplate: null });
  });

  it("accepts an http(s) tracking URL with {bol} and refuses anything else", () => {
    expect(
      CreateFreightCarrierInput.safeParse({ ...base, trackingUrl: "https://e.example/{bol}" })
        .success,
    ).toBe(true);
    for (const trackingUrl of ["not a url", "ftp://e.example/{bol}", "javascript:alert(1)"]) {
      expect(CreateFreightCarrierInput.safeParse({ ...base, trackingUrl }).success).toBe(false);
    }
  });
});
