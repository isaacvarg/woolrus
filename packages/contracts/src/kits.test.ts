import { describe, expect, it } from "vitest";
import { toFieldErrors } from "./base";
import { CreateKitInput, UpdateKitInput } from "./kits";

// SPEC-kits "Model": what the contract refuses before the service sees it.

const PRODUCT = "0190a000-0000-7000-8000-0000000000a1";
const OTHER = "0190a000-0000-7000-8000-0000000000a2";
const component = { productId: OTHER, quantity: 4 };
const valid = {
  idempotencyKey: "key-00000001",
  name: " 4 Pack 8lb Gallons ",
  source: { productId: PRODUCT },
  components: [component],
};

function errors(input: unknown) {
  const result = CreateKitInput.safeParse(input);
  return result.success ? {} : toFieldErrors(result.error.issues);
}

describe("CreateKitInput", () => {
  it("trims the name and defaults variations to none", () => {
    expect(CreateKitInput.parse(valid)).toEqual({
      ...valid,
      name: "4 Pack 8lb Gallons",
      source: { productId: PRODUCT, variationId: null },
      components: [{ ...component, variationId: null }],
    });
  });

  it("allows a kit with no source", () => {
    expect(CreateKitInput.parse({ ...valid, source: null }).source).toBeNull();
  });

  it("needs 1 to 20 components", () => {
    expect(errors({ ...valid, components: [] })).toHaveProperty("components");
    const many = Array.from({ length: 21 }, () => component);
    expect(errors({ ...valid, components: many })).toHaveProperty("components");
  });

  it.each([0, 100, 1.5])("refuses a quantity of %s", (quantity) => {
    expect(errors({ ...valid, components: [{ ...component, quantity }] })).toHaveProperty(
      "components.0.quantity",
    );
  });

  it("refuses a blank name", () => {
    expect(errors({ ...valid, name: "   " })).toHaveProperty("name");
  });
});

describe("UpdateKitInput", () => {
  it("needs the revision the editor loaded", () => {
    const { idempotencyKey: _, ...fields } = valid;
    const result = UpdateKitInput.safeParse({ ...fields, id: PRODUCT });
    expect(result.success).toBe(false);
    expect(
      UpdateKitInput.parse({ ...fields, id: PRODUCT, expectedRevision: 3 }).expectedRevision,
    ).toBe(3);
  });
});
