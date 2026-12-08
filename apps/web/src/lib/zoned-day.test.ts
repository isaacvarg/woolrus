import { describe, expect, it } from "vitest";
import { dayBoundIn, dayIn } from "./zoned-day";

const LA = "America/Los_Angeles";

describe("dayBoundIn", () => {
  it("starts the day at midnight in the zone, not the runtime's", () => {
    expect(dayBoundIn("2026-09-22", LA, false)?.toISOString()).toBe("2026-09-22T07:00:00.000Z");
  });

  it("ends the day on its last millisecond in the zone", () => {
    expect(dayBoundIn("2026-11-30", LA, true)?.toISOString()).toBe("2026-12-01T07:59:59.999Z");
  });

  it("handles the days DST starts and ends", () => {
    expect(dayBoundIn("2026-03-08", LA, false)?.toISOString()).toBe("2026-03-08T08:00:00.000Z");
    expect(dayBoundIn("2026-03-08", LA, true)?.toISOString()).toBe("2026-03-09T06:59:59.999Z");
    expect(dayBoundIn("2026-11-01", LA, false)?.toISOString()).toBe("2026-11-01T07:00:00.000Z");
    expect(dayBoundIn("2026-11-01", LA, true)?.toISOString()).toBe("2026-11-02T07:59:59.999Z");
  });

  it("is null for a half-typed day", () => {
    expect(dayBoundIn("", LA, false)).toBeNull();
    expect(dayBoundIn("2026-09", LA, true)).toBeNull();
  });
});

describe("dayIn", () => {
  it("reads the day in the zone", () => {
    expect(dayIn(new Date("2026-09-22T07:00:00Z"), LA)).toBe("2026-09-22");
    expect(dayIn(new Date("2026-12-01T07:59:59.999Z"), LA)).toBe("2026-11-30");
    expect(dayIn(new Date("2026-09-22T06:59:59Z"), "UTC")).toBe("2026-09-22");
  });

  it("is empty for no date", () => {
    expect(dayIn(null, LA)).toBe("");
  });

  it("round-trips with dayBoundIn", () => {
    for (const day of ["2026-01-01", "2026-03-08", "2026-11-01", "2026-12-31"]) {
      expect(dayIn(dayBoundIn(day, LA, false), LA)).toBe(day);
      expect(dayIn(dayBoundIn(day, LA, true), LA)).toBe(day);
    }
  });
});
