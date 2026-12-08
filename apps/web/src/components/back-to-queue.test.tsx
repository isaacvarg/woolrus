// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { messages } from "@woolrus/i18n";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackToQueue } from "./back-to-queue";

// #311: the pick, pack and QA screens link back to their own queue in the current zone.

vi.mock("next/navigation", () => ({ useParams: () => ({ zone: "zone-1" }) }));

afterEach(cleanup);

const renderFor = (stage: "PICKING" | "PACKING" | "QA") =>
  render(
    <NextIntlClientProvider locale="en" messages={messages.en} timeZone="UTC">
      <BackToQueue stage={stage} />
    </NextIntlClientProvider>,
  );

describe("BackToQueue", () => {
  it.each([
    ["PICKING", "Back to Picking", "/z/zone-1/queue/picking"],
    ["PACKING", "Back to Packing", "/z/zone-1/queue/packing"],
    ["QA", "Back to QA", "/z/zone-1/queue/qa"],
  ] as const)("links %s to its queue in the current zone", (stage, name, href) => {
    renderFor(stage);
    expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(href);
  });
});
