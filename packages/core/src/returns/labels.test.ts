import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { demoService, enableShipStation, purchaseCalls } from "../../test/qa-fixtures";
import { ShippingError } from "../adapters/shipping/errors";
import { FakeBridgeSourceProvider, FakeShipStationProvider } from "../adapters/shipping/fake";
import type { RateRequest } from "../adapters/shipping/provider";
import { createMemoryStorage } from "../adapters/storage/memory";
import type { Actor } from "../permissions";
import { buyReturnLabel, markReturnLabelNotBought, returnLabelPdf, returnRates } from "./labels";
import { receiveReturn } from "./receive";
import { startReturn } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let keys = 0;
const key = () => {
  keys += 1;
  return `return-label-key-${keys}`;
};

const abroad = {
  name: "Clara",
  address1: "1 Rue Main",
  city: "Toronto",
  state: "ON",
  postalCode: "M5V 2T6",
  country: "CA",
};

/**
 * A Completed order (number 10234) shipped in one 20 oz box, a return on it (prepaid unless
 * `prepaid` is false), ShipStation on with its Demo Ground service, and the fake providers.
 */
async function setup({
  prepaid = true,
  shippingAddress,
}: {
  prepaid?: boolean;
  shippingAddress?: Record<string, string>;
} = {}) {
  await enableShipStation(db);
  await demoService(db);
  const admin = await createActor(db, ["ADMIN"]);
  const built = await createOrder(db, {
    status: "COMPLETED",
    number: "10234",
    lines: [{ quantity: 2, name: "Candle" }],
    packages: [{ items: [{ line: 0, quantity: 2 }], weightOz: 20 }],
    ...(shippingAddress && { shippingAddress }),
  });
  const view = await startReturn(db, admin, {
    orderId: built.order.id,
    lines: [{ orderItemId: built.items[0]?.id as string, quantity: 1 }],
    reason: "Broken in transit",
    prepaidLabel: prepaid,
    ...(prepaid && { prepaidReason: "Our error" }),
    idempotencyKey: key(),
  });
  const shipstation = new FakeShipStationProvider();
  const bridge = new FakeBridgeSourceProvider();
  const storage = createMemoryStorage();
  const boxId = built.packages[0]?.boxId as string;
  return { admin, ...built, view, shipstation, bridge, storage, boxId };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const rates = (s: Setup, actor: Actor = s.admin) =>
  returnRates(
    db,
    actor,
    { returnId: s.view.id, boxId: s.boxId, weightOz: 20 },
    { providers: [s.shipstation, s.bridge] },
  );

const buy = (s: Setup, rateId: string, idempotencyKey = key(), actor: Actor = s.admin) =>
  buyReturnLabel(
    db,
    actor,
    { returnId: s.view.id, rateId, idempotencyKey },
    { providers: [s.shipstation, s.bridge], storage: s.storage },
  );

describe("returnRates", () => {
  it("asks only providers that can make return labels, from the customer to the warehouse", async () => {
    const s = await setup();
    const asked: RateRequest[] = [];
    const getRates = s.shipstation.getRates.bind(s.shipstation);
    s.shipstation.getRates = (request) => {
      asked.push(request);
      return getRates(request);
    };

    const result = await rates(s);

    expect(s.bridge.requests).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      orderNumber: "R10234-1",
      shipFrom: { address1: "1 Main St", city: "Austin" },
      shipTo: { name: "Warehouse", address1: "1 Dock Rd" },
      packages: [{ weightOz: 20, lengthIn: 10, widthIn: 8, heightIn: 4 }],
    });
    expect(result.errors).toEqual([]);
    expect(result.rates.map((r) => r.serviceCode)).toEqual(["demo_ground"]);
    expect(result.rates[0]).toMatchObject({ provider: "SHIPSTATION", cheapest: true });
  });

  it("logs each fetch with rate-history source RETURN", async () => {
    const s = await setup();
    const result = await rates(s);
    const fetch = await db.rateFetch.findFirstOrThrow({ include: { quotes: true } });
    expect(fetch).toMatchObject({
      source: "RETURN",
      orderId: s.order.id,
      packageId: null,
      boxId: s.boxId,
      destZip3: "787",
      international: false,
      fake: true,
    });
    expect(fetch.quotes.map((q) => q.id)).toEqual(result.rates.map((r) => r.id));
  });

  it("refuses a return the customer pays for", async () => {
    const s = await setup({ prepaid: false });
    await expect(rates(s)).rejects.toMatchObject({ messageKey: "errors.returns.customerPays" });
  });

  it("refuses an international ship-to", async () => {
    const s = await setup({ shippingAddress: abroad });
    await expect(rates(s)).rejects.toMatchObject({ messageKey: "errors.returns.international" });
  });

  it("refuses when no enabled provider can make return labels", async () => {
    const s = await setup();
    await expect(
      returnRates(
        db,
        s.admin,
        { returnId: s.view.id, boxId: s.boxId, weightOz: 20 },
        { providers: [s.bridge] },
      ),
    ).rejects.toMatchObject({ messageKey: "errors.returns.noReturnProviders" });
  });

  it.each(["PACKER", "QA", "SHIPPER", "PICKER"] as const)("is forbidden to %s", async (role) => {
    const s = await setup();
    const actor = await createActor(db, [role]);
    await expect(rates(s, actor)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(s.shipstation.requests).toEqual([]);
  });
});

describe("buyReturnLabel", () => {
  it("commits the PURCHASING label before the paid call, as a return with the RMA reference", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    const before: unknown[] = [];
    const purchase = s.shipstation.purchaseLabel.bind(s.shipstation);
    s.shipstation.purchaseLabel = async (input) => {
      before.push(
        await db.shippingLabel.findFirst({
          where: { idempotencyKey: input.idempotencyKey },
          select: { status: true, returnId: true, orderId: true, purchaseAttemptedAt: true },
        }),
      );
      return purchase(input);
    };

    const view = await buy(s, rate?.id as string);

    expect(before).toMatchObject([
      {
        status: "PURCHASING",
        returnId: s.view.id,
        orderId: null,
        purchaseAttemptedAt: expect.any(Date),
      },
    ]);
    const label = await db.shippingLabel.findFirstOrThrow({ where: { returnId: s.view.id } });
    expect(s.shipstation.bought(label.idempotencyKey)).toMatchObject({
      isReturn: true,
      reference: "R10234-1",
    });
    expect(label).toMatchObject({
      status: "ACTIVE",
      storageKey: `labels/${label.id}.pdf`,
      quotedAmountCents: rate?.amountCents,
      rateQuoteId: rate?.id,
    });
    expect(s.storage.keys()).toEqual([`labels/${label.id}.pdf`]);
    expect(view.status).toBe("LABEL_SENT");
    expect(view.labels).toMatchObject([{ id: label.id, status: "ACTIVE", downloadable: true }]);
    const audit = await db.auditEvent.findFirst({ where: { action: "return.label" } });
    expect(audit).toMatchObject({
      entityType: "ReturnRequest",
      entityId: s.view.id,
      orderId: s.order.id,
      after: { rmaNumber: "R10234-1", labelId: label.id },
    });
  });

  it("recovers a lost response through findLabel instead of buying twice", async () => {
    const s = await setup();
    // The fake loses the first answer for a ship-to (here the warehouse) marked SLOW-BUY.
    await db.settings.update({
      where: { id: 1 },
      data: {
        shipFromAddress: {
          name: "Warehouse",
          phone: "5125550100",
          address1: "1 Dock Rd",
          address2: "SLOW-BUY",
          city: "Austin",
          state: "TX",
          postalCode: "78701",
          country: "US",
        },
      },
    });
    const [rate] = (await rates(s)).rates;
    const view = await buy(s, rate?.id as string);
    expect(purchaseCalls(s.shipstation)).toBe(1);
    expect(s.shipstation.requests.some((r) => r.operation === "findLabel")).toBe(true);
    expect(view).toMatchObject({ status: "LABEL_SENT", labels: [{ status: "ACTIVE" }] });
  });

  it("replays the same request without buying again, and refuses a second label", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    const first = await buy(s, rate?.id as string, "same-key");
    const again = await buy(s, rate?.id as string, "same-key");
    expect(again.labels).toEqual(first.labels);
    expect(purchaseCalls(s.shipstation)).toBe(1);
    await expect(buy(s, rate?.id as string)).rejects.toMatchObject({
      messageKey: "errors.returns.labelExists",
    });
  });

  it("refuses a second Buy while the first is still inside the paid call, and buys once", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    const purchase = s.shipstation.purchaseLabel.bind(s.shipstation);
    let inside!: () => void;
    const entered = new Promise<void>((resolve) => {
      inside = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    s.shipstation.purchaseLabel = async (input) => {
      calls += 1;
      if (calls === 1) {
        inside();
        await held;
      }
      return purchase(input);
    };

    const first = buy(s, rate?.id as string, "same-key");
    await entered;
    // A retry of the same request (or a second click) while the provider hasn't answered.
    await expect(buy(s, rate?.id as string, "same-key")).rejects.toMatchObject({
      messageKey: "errors.returns.labelInProgress",
    });
    release();
    expect(await first).toMatchObject({ status: "LABEL_SENT", labels: [{ status: "ACTIVE" }] });
    expect(purchaseCalls(s.shipstation)).toBe(1);
  });

  it("records a label bought while the parcel was being received, and leaves the return received", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    const purchase = s.shipstation.purchaseLabel.bind(s.shipstation);
    let inside!: () => void;
    const entered = new Promise<void>((resolve) => {
      inside = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.shipstation.purchaseLabel = async (input) => {
      inside();
      await held;
      return purchase(input);
    };

    const bought = buy(s, rate?.id as string);
    await entered;
    const packer = await createActor(db, ["PACKER"]);
    await receiveReturn(db, packer, {
      returnId: s.view.id,
      lines: [{ orderItemId: s.items[0]?.id as string, quantity: 1, condition: "UNOPENED" }],
      done: false,
      idempotencyKey: key(),
    });
    release();

    expect(await bought).toMatchObject({
      status: "RECEIVED",
      labels: [{ status: "ACTIVE", downloadable: true }],
    });
    expect(purchaseCalls(s.shipstation)).toBe(1);
  });

  it("lets return.manage release a label nobody could confirm, so a new one can be bought", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    // The paid call times out and the lookup fails too: the outcome is unknown.
    s.shipstation.purchaseLabel = async () => {
      throw new ShippingError("timeout", "purchaseLabel timed out");
    };
    s.shipstation.findLabel = async () => {
      throw new ShippingError("unavailable", "findLabel 503", 503);
    };
    await expect(buy(s, rate?.id as string)).rejects.toMatchObject({
      messageKey: "errors.qa.purchaseUnknown",
    });
    const label = await db.shippingLabel.findFirstOrThrow({ where: { returnId: s.view.id } });

    const packer = await createActor(db, ["PACKER"]);
    const release = (actor: Actor, returnId = s.view.id) =>
      markReturnLabelNotBought(db, actor, {
        returnId,
        labelId: label.id,
        reason: "No such label at ShipStation",
      });
    await expect(release(packer)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    // Another return's id: the label isn't one of its labels.
    await expect(release(s.admin, "01900000-0000-7000-8000-000000000000")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });

    const view = await release(s.admin);
    expect(view.labels).toMatchObject([{ id: label.id, status: "PURCHASE_FAILED" }]);
    const audit = await db.auditEvent.findFirst({ where: { action: "label.markNotBought" } });
    expect(audit).toMatchObject({ entityId: label.id, orderId: s.order.id });
  });

  it("marks the label failed with the provider's refusal, and a replay gets the same refusal", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    s.shipstation.purchaseLabel = async () => {
      throw new ShippingError("rejected", "purchaseLabel 400", 400, "Invalid phone number");
    };
    await expect(buy(s, rate?.id as string, "refused-key")).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.shipping.rejected",
    });
    // A retry of the same request isn't a quiet success that bought nothing.
    await expect(buy(s, rate?.id as string, "refused-key")).rejects.toMatchObject({
      messageKey: "errors.shipping.rejected",
    });
    const label = await db.shippingLabel.findFirstOrThrow({ where: { returnId: s.view.id } });
    expect(label).toMatchObject({
      status: "PURCHASE_FAILED",
      error: "errors.shipping.rejected",
      errorReason: "Invalid phone number",
    });
    expect((await db.returnRequest.findUniqueOrThrow({ where: { id: s.view.id } })).status).toBe(
      "APPROVED",
    );
  });

  it("refuses a customer-pays return", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    await db.returnRequest.update({
      where: { id: s.view.id },
      data: { prepaidLabel: false, prepaidReason: null },
    });
    await expect(buy(s, rate?.id as string)).rejects.toMatchObject({
      messageKey: "errors.returns.customerPays",
    });
    expect(purchaseCalls(s.shipstation)).toBe(0);
  });

  it("refuses a quote that isn't one of the order's return quotes", async () => {
    const s = await setup();
    await expect(buy(s, "01900000-0000-7000-8000-000000000000")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it.each(["PACKER", "QA", "SHIPPER", "PICKER"] as const)("is forbidden to %s", async (role) => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    const actor = await createActor(db, [role]);
    await expect(buy(s, rate?.id as string, key(), actor)).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    expect(await db.shippingLabel.count()).toBe(0);
  });
});

describe("returnLabelPdf", () => {
  it("serves a return label to return.manage and refuses others", async () => {
    const s = await setup();
    const [rate] = (await rates(s)).rates;
    const view = await buy(s, rate?.id as string);
    const labelId = view.labels[0]?.id as string;

    const pdf = await returnLabelPdf(db, s.admin, s.storage, labelId);
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");

    const packer = await createActor(db, ["PACKER"]);
    await expect(returnLabelPdf(db, packer, s.storage, labelId)).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });

  it("doesn't serve an order's label", async () => {
    const s = await setup();
    const label = await db.shippingLabel.create({
      data: {
        orderId: s.order.id,
        status: "ACTIVE",
        provider: "SHIPSTATION",
        idempotencyKey: "order-label",
        carrierCode: "demo_ground",
        serviceCode: "demo_ground",
        currency: "USD",
        storageKey: "labels/order-label.pdf",
      },
    });
    await expect(returnLabelPdf(db, s.admin, s.storage, label.id)).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });
});
