// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { PackageMeasures } from "@woolrus/contracts";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it } from "vitest";
import { PackageSummaryView } from "./package-summary";

// Issue #296: a package's box, size and weight, the same on the order's Overview and Shipping tabs
// and on the QA screen.

const boxed: PackageMeasures = {
  kind: "BOX",
  boxName: "Medium",
  weightOz: 36,
  dimensions: { lengthIn: 10, widthIn: 8, heightIn: 6 },
  outerDimensions: { lengthIn: 11, widthIn: 9, heightIn: 7 },
};

function show(pkg: PackageMeasures, dimensionsShown: "INSIDE" | "OUTSIDE" = "INSIDE") {
  render(
    <NextIntlClientProvider locale="en" messages={messages.en}>
      <PackageSummaryView pkg={pkg} weightDisplay="LB_OZ" dimensionsShown={dimensionsShown} />
    </NextIntlClientProvider>,
  );
}

afterEach(cleanup);

describe("PackageSummaryView", () => {
  it("shows the box's name, its size by the setting, and the weight", () => {
    show(boxed);
    expect(screen.getByTestId("package-box").textContent).toContain("Medium");
    expect(screen.getByTestId("package-dimensions").textContent).toContain("10 × 8 × 6 in");
    expect(screen.getByTestId("package-weight").textContent).toContain("2 lb 4 oz");
  });

  it("shows the outside size when the store shows outside dimensions", () => {
    show(boxed, "OUTSIDE");
    expect(screen.getByTestId("package-dimensions").textContent).toContain("11 × 9 × 7 in");
  });

  it("names a custom size and a pallet", () => {
    show({ ...boxed, boxName: null });
    expect(screen.getByTestId("package-box").textContent).toContain("Custom size");
    cleanup();
    show({ ...boxed, kind: "PALLET", boxName: null });
    expect(screen.getByTestId("package-box").textContent).toContain("Pallet");
  });

  it("shows a muted dash, read as not recorded, for a missing size or weight", () => {
    show({ ...boxed, boxName: null, weightOz: null, dimensions: null, outerDimensions: null });
    expect(screen.getByTestId("package-box").textContent).toContain("No box yet");
    for (const id of ["package-dimensions", "package-weight"]) {
      const el = screen.getByTestId(id);
      expect(el.textContent).toContain("—");
      expect(el.textContent).toContain("Not recorded");
    }
  });
});
