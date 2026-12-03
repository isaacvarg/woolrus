import { describe, expect, it } from "vitest";
import { toFieldErrors } from "./base";
import { CreatePickGroupInput, PickGroupFilter, UpdatePickGroupInput } from "./pick-groups";

// SPEC-picking A2 "Pick groups" and success criterion 25: what the contract refuses.

const TYPE = "0190a000-0000-7000-8000-0000000000a1";
const sample = { type: "nameContains", value: "Sample" } as const;

function errors(schema: typeof CreatePickGroupInput | typeof UpdatePickGroupInput, input: unknown) {
  const result = schema.safeParse(input);
  return result.success ? {} : toFieldErrors(result.error.issues);
}

describe("PickGroupFilter", () => {
  it("accepts each filter type and trims text", () => {
    expect(PickGroupFilter.parse({ type: "nameContains", value: " Sample " })).toEqual(sample);
    expect(PickGroupFilter.parse({ type: "skuContains", value: "-SMP" })).toEqual({
      type: "skuContains",
      value: "-SMP",
    });
    expect(PickGroupFilter.parse({ type: "itemType", lumexiaItemTypeId: TYPE })).toEqual({
      type: "itemType",
      lumexiaItemTypeId: TYPE,
    });
  });

  it.each([
    { type: "nameContains", value: "   " },
    { type: "skuContains", value: "" },
    { type: "skuContains", value: "x".repeat(201) },
    { type: "itemType", lumexiaItemTypeId: "fragrance-oil" },
    { type: "itemType", lumexiaItemTypeId: "" },
    { type: "lineItem", match: "sku", value: "A" },
  ])("refuses %j", (filter) => {
    expect(PickGroupFilter.safeParse(filter).success).toBe(false);
  });
});

describe("CreatePickGroupInput / UpdatePickGroupInput", () => {
  const create = {
    idempotencyKey: "key-00000001",
    name: " Samples ",
    filters: [sample],
    match: "any",
  };

  it("trims the name and takes 1–10 filters", () => {
    expect(CreatePickGroupInput.parse(create)).toEqual({ ...create, name: "Samples" });
    expect(errors(CreatePickGroupInput, { ...create, filters: Array(10).fill(sample) })).toEqual(
      {},
    );
  });

  it("refuses 0 or 11 filters, and an empty or long name", () => {
    expect(Object.keys(errors(CreatePickGroupInput, { ...create, filters: [] }))).toEqual([
      "filters",
    ]);
    expect(
      Object.keys(errors(CreatePickGroupInput, { ...create, filters: Array(11).fill(sample) })),
    ).toEqual(["filters"]);
    expect(Object.keys(errors(CreatePickGroupInput, { ...create, name: "  " }))).toEqual(["name"]);
    expect(Object.keys(errors(CreatePickGroupInput, { ...create, name: "x".repeat(61) }))).toEqual([
      "name",
    ]);
  });

  it("update needs the id, the name, the filters and the match", () => {
    const id = "0190a000-0000-7000-8000-000000000001";
    const update = { id, name: "Pails", filters: [sample], match: "all" };
    expect(errors(UpdatePickGroupInput, update)).toEqual({});
    expect(Object.keys(errors(UpdatePickGroupInput, { ...update, filters: [] }))).toEqual([
      "filters",
    ]);
  });

  // SPEC-picking A3, success criterion 30: `match` is required and only "any" or "all".
  it.each([undefined, "", "ANY", "only"])("refuses match %j", (match) => {
    const id = "0190a000-0000-7000-8000-000000000001";
    expect(Object.keys(errors(CreatePickGroupInput, { ...create, match }))).toEqual(["match"]);
    expect(
      Object.keys(errors(UpdatePickGroupInput, { id, name: "Pails", filters: [sample], match })),
    ).toEqual(["match"]);
  });
});
