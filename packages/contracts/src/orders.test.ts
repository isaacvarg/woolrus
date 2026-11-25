import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { toFieldErrors } from "./base";
import {
  ClaimManyInput,
  DailyActivityInput,
  ForceStatusInput,
  OrderListInput,
  OrderReasonInput,
  OrderVersionInput,
  QueueInput,
  TakeOverInput,
} from "./orders";

const id = "0199e6a0-0000-7000-8000-000000000001";
const id2 = "0199e6a0-0000-7000-8000-000000000002";

function fieldsOf(schema: z.ZodType, input: unknown) {
  const result = schema.safeParse(input);
  if (result.success) throw new Error("expected a validation failure");
  return toFieldErrors(result.error.issues);
}

describe("OrderVersionInput", () => {
  it("needs a uuid and a positive integer version", () => {
    expect(OrderVersionInput.parse({ id, expectedVersion: 3 })).toEqual({ id, expectedVersion: 3 });
    expect(fieldsOf(OrderVersionInput, { id: "x", expectedVersion: 0 })).toEqual({
      id: "errors.field.invalid",
      expectedVersion: "errors.field.tooSmall",
    });
    expect(fieldsOf(OrderVersionInput, { id, expectedVersion: 1.5 })).toEqual({
      expectedVersion: "errors.field.invalid",
    });
  });
});

describe("OrderReasonInput", () => {
  it("trims the reason and requires it", () => {
    expect(
      OrderReasonInput.parse({ id, expectedVersion: 1, reason: "  address change " }),
    ).toMatchObject({
      reason: "address change",
    });
    expect(fieldsOf(OrderReasonInput, { id, expectedVersion: 1, reason: "   " })).toEqual({
      reason: "errors.field.required",
    });
    expect(fieldsOf(OrderReasonInput, { id, expectedVersion: 1 })).toEqual({
      reason: "errors.field.invalid",
    });
  });

  it("caps the reason at 500 characters", () => {
    expect(fieldsOf(OrderReasonInput, { id, expectedVersion: 1, reason: "a".repeat(501) })).toEqual(
      {
        reason: "errors.field.tooBig",
      },
    );
  });
});

describe("ForceStatusInput", () => {
  it("takes a workflow status and a reason", () => {
    expect(
      ForceStatusInput.parse({ id, expectedVersion: 1, to: "READY", reason: "fix" }),
    ).toMatchObject({ to: "READY" });
    expect(
      fieldsOf(ForceStatusInput, { id, expectedVersion: 1, to: "SHIPPED", reason: "fix" }),
    ).toEqual({
      to: "errors.field.invalid",
    });
  });
});

describe("TakeOverInput", () => {
  it("refuses anything but confirm: true", () => {
    expect(TakeOverInput.parse({ id, expectedVersion: 1, confirm: true })).toMatchObject({
      confirm: true,
    });
    expect(fieldsOf(TakeOverInput, { id, expectedVersion: 1, confirm: false })).toEqual({
      confirm: "errors.workflow.takeOverConfirm",
    });
  });
});

describe("ClaimManyInput", () => {
  const order = (orderId: string) => ({ id: orderId, expectedVersion: 1 });

  it("takes 1 to 50 distinct orders", () => {
    expect(ClaimManyInput.parse({ orders: [order(id), order(id2)] }).orders).toHaveLength(2);
    expect(fieldsOf(ClaimManyInput, { orders: [] })).toEqual({ orders: "errors.field.tooSmall" });
    const many = Array.from({ length: 51 }, (_, i) =>
      order(`0199e6a0-0000-7000-8000-${String(i).padStart(12, "0")}`),
    );
    expect(fieldsOf(ClaimManyInput, { orders: many })).toEqual({ orders: "errors.field.tooBig" });
  });

  it("refuses the same order twice", () => {
    expect(fieldsOf(ClaimManyInput, { orders: [order(id), order(id)] })).toEqual({
      orders: "errors.field.invalid",
    });
  });
});

describe("QueueInput", () => {
  const zoneId = "0196f2a4-7c1e-7000-8000-000000000001";

  it("defaults the page size and coerces it from a query string", () => {
    expect(QueueInput.parse({ stage: "PENDING", zoneId })).toEqual({
      stage: "PENDING",
      zoneId,
      limit: 50,
    });
    expect(QueueInput.parse({ stage: "ON_HOLD", zoneId, limit: "20" })).toMatchObject({
      limit: 20,
    });
  });

  it("only takes queue stages and pages up to 100", () => {
    expect(fieldsOf(QueueInput, { stage: "COMPLETED", zoneId, limit: 101 })).toEqual({
      stage: "errors.field.invalid",
      limit: "errors.field.tooBig",
    });
  });

  it("needs the zone whose queue it is (SPEC-zones)", () => {
    expect(fieldsOf(QueueInput, { stage: "PENDING" })).toEqual({
      zoneId: "errors.field.invalid",
    });
  });
});

describe("OrderListInput", () => {
  it("defaults to newest first, page 1 of 50", () => {
    expect(OrderListInput.parse({})).toEqual({
      sort: "orderedAt",
      dir: "desc",
      page: 1,
      pageSize: 50,
    });
  });

  it("coerces query-string numbers and a single status", () => {
    expect(
      OrderListInput.parse({ page: "3", pageSize: "20", statuses: "QA", sort: "customer" }),
    ).toMatchObject({ page: 3, pageSize: 20, statuses: ["QA"], sort: "customer" });
    expect(OrderListInput.parse({ statuses: ["QA", "READY"] }).statuses).toEqual(["QA", "READY"]);
  });

  it("refuses unknown statuses and sorts, and pages past the cap", () => {
    expect(
      Object.keys(
        fieldsOf(OrderListInput, { statuses: ["SHIPPED"], sort: "total", pageSize: 101 }),
      ),
    ).toEqual(expect.arrayContaining(["statuses.0", "sort", "pageSize"]));
  });
});

describe("DailyActivityInput", () => {
  it("defaults to 14 days in UTC and coerces query strings", () => {
    expect(DailyActivityInput.parse({})).toEqual({ days: 14, timeZone: "UTC" });
    expect(DailyActivityInput.parse({ days: "30", timeZone: "America/Chicago" })).toEqual({
      days: 30,
      timeZone: "America/Chicago",
    });
  });

  it("refuses a range outside 7–90 days and an unknown time zone", () => {
    expect(fieldsOf(DailyActivityInput, { days: 3, timeZone: "Mars/Olympus" })).toEqual({
      days: "errors.field.tooSmall",
      timeZone: "errors.field.invalid",
    });
    expect(fieldsOf(DailyActivityInput, { days: 91 })).toEqual({ days: "errors.field.tooBig" });
  });
});
