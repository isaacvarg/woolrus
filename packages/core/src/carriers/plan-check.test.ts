import { describe, expect, it } from "vitest";
import { assertPlan, coverage, planGaps } from "./plan-check";

const set = (...packageIds: string[]) => ({ packageIds });

describe("planGaps", () => {
  it("is empty for sets that partition the packages", () => {
    expect(planGaps(["a", "b", "c"], [set("a", "b"), set("c")])).toEqual({
      uncovered: [],
      repeated: [],
      outside: [],
    });
  });

  it("names a package left out, one covered twice and one outside the plan", () => {
    expect(planGaps(["a", "b", "c"], [set("a", "b"), set("b"), set("x")])).toEqual({
      uncovered: ["c"],
      repeated: ["b"],
      outside: ["x"],
    });
  });

  it("counts the sets covering each package", () => {
    expect(coverage(["a", "b"], [set("a", "b"), set("a")])).toEqual(
      new Map([
        ["a", 2],
        ["b", 1],
      ]),
    );
  });
});

describe("assertPlan", () => {
  const refused = { kind: "CONFLICT", messageKey: "errors.qa.planIncomplete" };

  it("accepts a partition, the single-box plan included", () => {
    expect(() => assertPlan(["a", "b"], [set("a"), set("b")])).not.toThrow();
    expect(() => assertPlan(["a", "b"], [set("a", "b")])).not.toThrow();
  });

  it("refuses a selection that leaves a package uncovered", () => {
    expect(() => assertPlan(["a", "b"], [set("a")])).toThrow(expect.objectContaining(refused));
  });

  it("refuses a selection that covers a package twice", () => {
    expect(() => assertPlan(["a", "b"], [set("a", "b"), set("b")])).toThrow(
      expect.objectContaining(refused),
    );
  });

  it("refuses a set reaching a package outside the plan", () => {
    expect(() => assertPlan(["a"], [set("a", "z")])).toThrow(expect.objectContaining(refused));
  });

  it("with allowUncovered, lets a package wait for its rate but still refuses overlap", () => {
    expect(() => assertPlan(["a", "b"], [set("a")], { allowUncovered: true })).not.toThrow();
    expect(() => assertPlan(["a", "b"], [set("a"), set("a")], { allowUncovered: true })).toThrow(
      expect.objectContaining(refused),
    );
  });
});
