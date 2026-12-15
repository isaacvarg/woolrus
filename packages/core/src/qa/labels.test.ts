import type { Db, LabelStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { boxRates, createRateSet } from "../../test/factories";
import { createLinkedLabel, onBox } from "../../test/labels";
import { demoRate, fakeProvider, verifiedQaOrder } from "../../test/qa-fixtures";
import { ShippingError } from "../adapters/shipping/errors";
import { checkLabelAtProvider } from "../shipping/labels";
import { voidLabel } from "./labels";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

/** A QA order whose package 1 holds a label in `status`. */
async function labelled(status: LabelStatus = "ACTIVE") {
  const built = await verifiedQaOrder(db, 2);
  const [p1] = built.packages;
  if (!p1) throw new Error("packages");
  const label = await db.shippingLabel.create({
    data: {
      ...(await onBox(db, p1.id)),
      status,
      provider: "SHIPSTATION",
      idempotencyKey: `k-${status}`,
      providerLabelId: "se-label-1",
      carrierCode: "demo_ground",
      serviceCode: "demo_ground",
      currency: "USD",
    },
  });
  const provider = fakeProvider();
  const run = (
    actor = built.qa,
    input: { reason?: string } = {},
    providers = [provider as ReturnType<typeof fakeProvider>],
  ) =>
    voidLabel(
      db,
      actor,
      { labelId: label.id, reason: input.reason ?? "Wrong address" },
      { providers },
    );
  return { ...built, p1, label, provider, run };
}

const row = (id: string) => db.shippingLabel.findUniqueOrThrow({ where: { id } });

describe("voidLabel", () => {
  it("voids an approved label, records who and why, and frees the package", async () => {
    const { run, label, qa, p1 } = await labelled();

    const result = await run();

    const after = await row(label.id);
    expect(after).toMatchObject({
      status: "VOIDED",
      voidedById: qa.userId,
      voidReason: "Wrong address",
      error: null,
    });
    expect(after.voidRequestedAt).not.toBeNull();
    expect(after.voidedAt).not.toBeNull();
    expect(result.packages.find((p) => p.id === p1.id)?.label?.status).toBe("VOIDED");
    expect(await db.auditEvent.count({ where: { action: "label.void", entityId: label.id } })).toBe(
      1,
    );
    // The package can take a new label: the live-label unique index no longer holds it.
    await db.shippingLabel.create({
      data: {
        ...(await onBox(db, p1.id)),
        status: "PURCHASING",
        provider: "SHIPSTATION",
        idempotencyKey: "again",
        carrierCode: "demo_ground",
        serviceCode: "demo_ground",
        currency: "USD",
      },
    });
  });

  it("writes VOID_REQUESTED before it calls the provider", async () => {
    const { run, label, provider } = await labelled();
    let during: LabelStatus | undefined;
    vi.spyOn(provider, "voidLabel").mockImplementation(async () => {
      during = (await row(label.id)).status;
      return { approved: true };
    });

    await run();

    expect(during).toBe("VOID_REQUESTED");
  });

  it("keeps a declined label live as VOID_REJECTED", async () => {
    const { run, label, provider } = await labelled();
    vi.spyOn(provider, "voidLabel").mockResolvedValue({ approved: false, message: "Too late" });

    await run();

    expect(await row(label.id)).toMatchObject({
      status: "VOID_REJECTED",
      error: "errors.qa.voidRejected",
      voidedAt: null,
    });
    // Still live: the row is kept and blocks its package.
    await expect(run()).rejects.toMatchObject({ messageKey: "errors.qa.labelNotVoidable" });
  });

  it("leaves VOID_REQUESTED after a transient failure, and the void can be repeated", async () => {
    const { run, label, provider } = await labelled();
    const spy = vi
      .spyOn(provider, "voidLabel")
      .mockRejectedValueOnce(new ShippingError("unavailable", "voidLabel 503"));

    await expect(run()).rejects.toMatchObject({ messageKey: "errors.shipping.unavailable" });
    expect((await row(label.id)).status).toBe("VOID_REQUESTED");

    spy.mockResolvedValue({ approved: true });
    await run();
    expect((await row(label.id)).status).toBe("VOIDED");
  });

  it("refuses a provider without void", async () => {
    const { run, label, provider } = await labelled();
    Object.assign(provider, { capabilities: { ...provider.capabilities, void: false } });

    await expect(run()).rejects.toMatchObject({ messageKey: "errors.qa.voidUnsupported" });
    expect((await row(label.id)).status).toBe("ACTIVE");
  });

  it.each(["PURCHASING", "PURCHASE_FAILED", "VOIDED", "VOID_REJECTED"] as const)(
    "refuses a %s label",
    async (status) => {
      const { run } = await labelled(status);
      await expect(run()).rejects.toMatchObject({ messageKey: "errors.qa.labelNotVoidable" });
    },
  );

  it("refuses an order that isn't in QA, Ready or Completed", async () => {
    const { run, order, label } = await labelled();
    await db.order.update({ where: { id: order.id }, data: { status: "PACKING" } });
    await expect(run()).rejects.toMatchObject({
      messageKey: "errors.shipping.labelNotVoidableHere",
    });
    expect((await row(label.id)).status).toBe("ACTIVE");
  });

  it("lets Admin void without holding the claim", async () => {
    const { run, label } = await labelled();
    await run(await createActor(db, ["ADMIN"]));
    expect((await row(label.id)).status).toBe("VOIDED");
  });

  it.each(["SHIPPER", "PACKER"] as const)("forbids a %s", async (role) => {
    const { run, label } = await labelled();
    await expect(run(await createActor(db, [role]))).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect((await row(label.id)).status).toBe("ACTIVE");
  });

  it("requires a reason", async () => {
    const { run } = await labelled();
    await expect(run(undefined, { reason: "  " })).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });
});

describe("voidLabel for a label covering several boxes (SPEC-shipment-plans)", () => {
  /** A QA order shipping as 1+2 · 3: one label covers boxes 1 and 2, box 3 has its own. */
  async function sharedOrder() {
    const built = await verifiedQaOrder(db, 3);
    const [p1, p2, p3] = built.packages;
    if (!p1 || !p2 || !p3) throw new Error("packages");
    const group = await createRateSet(db, built.order.id, [p1, p2]);
    await demoRate(db, p1.id, { amountCents: 700, rateSetId: group.id });
    const shared = await createLinkedLabel(db, {
      orderId: built.order.id,
      packageIds: [p1.id, p2.id],
      trackingNumbers: ["1Z1", "1Z2"],
    });
    const own = await createLinkedLabel(db, {
      orderId: built.order.id,
      packageIds: [p3.id],
      trackingNumbers: ["1Z3"],
    });
    for (const label of [shared, own]) {
      await db.shippingLabel.update({
        where: { id: label.id },
        data: { providerLabelId: `se-${label.id}` },
      });
    }
    return { ...built, p1, p2, p3, shared, own, group };
  }

  it("voids it for every box, re-rates those boxes and keeps the other label live", async () => {
    const { qa, order, p1, p2, shared, own } = await sharedOrder();
    const { rateGeneration } = await db.order.findUniqueOrThrow({ where: { id: order.id } });

    const result = await voidLabel(
      db,
      qa,
      { labelId: shared.id, reason: "Box 2 repacked" },
      { providers: [fakeProvider()] },
    );

    expect((await row(shared.id)).status).toBe("VOIDED");
    expect((await row(own.id)).status).toBe("ACTIVE");
    const packages = await db.package.findMany({
      where: { orderId: order.id },
      orderBy: { number: "asc" },
      select: { id: true, ratesStatus: true },
    });
    expect(packages.map((p) => p.ratesStatus)).toEqual(["FETCHING", "FETCHING", "NONE"]);
    // The boxes' old rates are gone (their singles and the 1+2 group); box 3's stays.
    const rates = await db.shippingRate.findMany({
      where: { rateSet: { orderId: order.id } },
      select: { rateSet: { select: { key: true } } },
    });
    expect(rates.map((r) => r.rateSet.key)).toEqual(["3"]);
    const after = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.rateGeneration).toBe(rateGeneration + 1);
    // QA's cards show the label's boxes with their own tracking numbers.
    expect(result.packages.find((p) => p.id === p2.id)?.label?.packages).toEqual([
      { number: 1, trackingNumber: "1Z1" },
      { number: 2, trackingNumber: "1Z2" },
    ]);
    expect(result.packages.find((p) => p.id === p1.id)?.label?.id).toBe(shared.id);
  });

  it("re-rates nothing when the provider declines", async () => {
    const { qa, order, shared } = await sharedOrder();
    const provider = fakeProvider();
    vi.spyOn(provider, "voidLabel").mockResolvedValue({ approved: false });

    await voidLabel(
      db,
      qa,
      { labelId: shared.id, reason: "Box 2 repacked" },
      { providers: [provider] },
    );

    expect((await row(shared.id)).status).toBe("VOID_REJECTED");
    expect(await db.shippingRate.count({ where: { rateSet: { orderId: order.id } } })).toBe(4);
  });

  it("leaves a one-box label's rates as they were", async () => {
    const { run, p1 } = await labelled();
    await run();
    expect((await db.package.findUniqueOrThrow({ where: { id: p1.id } })).ratesStatus).not.toBe(
      "FETCHING",
    );
    expect(await db.shippingRate.count({ where: boxRates(p1.id) })).toBe(1);
  });

  it("re-rates them too when a check finds it voided at the provider", async () => {
    const { qa, order, shared } = await sharedOrder();
    const provider = fakeProvider();
    provider.voidOutside(`se-${shared.id}`);
    await checkLabelAtProvider(db, qa, { labelId: shared.id }, { providers: [provider] });
    const packages = await db.package.findMany({
      where: { orderId: order.id },
      orderBy: { number: "asc" },
    });
    expect(packages.map((p) => p.ratesStatus)).toEqual(["FETCHING", "FETCHING", "NONE"]);
  });
});
