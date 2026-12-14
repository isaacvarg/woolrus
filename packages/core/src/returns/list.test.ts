import type { ReturnStatus } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import type { Actor } from "../permissions";
import { listReturns } from "./list";
import { startReturn } from "./service";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

const DAY = 24 * 60 * 60 * 1000;
let keys = 0;

/** A return on its own Completed order, moved straight to `status` (the list only reads). */
async function aReturn(
  admin: Actor,
  status: ReturnStatus,
  {
    number,
    customerName = "Ada Lovelace",
    closedDaysAgo,
    prepaidLabel = false,
  }: { number: string; customerName?: string; closedDaysAgo?: number; prepaidLabel?: boolean },
) {
  const { order, items } = await createOrder(db, {
    status: "COMPLETED",
    number,
    customerName,
    lines: [
      { quantity: 2, name: "Candle" },
      { quantity: 1, name: "Diffuser" },
    ],
  });
  keys += 1;
  const view = await startReturn(db, admin, {
    orderId: order.id,
    lines: items.map((item) => ({ orderItemId: item.id, quantity: item.quantity })),
    reason: "Wrong scent",
    prepaidLabel,
    prepaidReason: prepaidLabel ? "Our error" : undefined,
    idempotencyKey: `list-key-${keys}`,
  });
  await db.returnRequest.update({
    where: { id: view.id },
    data: {
      status,
      closedAt: closedDaysAgo === undefined ? null : new Date(Date.now() - closedDaysAgo * DAY),
    },
  });
  return view;
}

const rmas = (page: { rows: { rmaNumber: string }[] }) => page.rows.map((row) => row.rmaNumber);

describe("listReturns", () => {
  it("lists exactly each tab's statuses", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await aReturn(admin, "APPROVED", { number: "1001" });
    await aReturn(admin, "LABEL_SENT", { number: "1002" });
    await aReturn(admin, "RECEIVED", { number: "1003" });
    await aReturn(admin, "INSPECTED", { number: "1004" });
    await aReturn(admin, "UNANNOUNCED", { number: "1005" });
    await aReturn(admin, "CLOSED", { number: "1006", closedDaysAgo: 1 });
    await aReturn(admin, "REJECTED", { number: "1007", closedDaysAgo: 2 });

    const tab = async (name: "expected" | "inspect" | "refund" | "closed") =>
      rmas(await listReturns(db, admin, { tab: name })).sort();
    expect(await tab("expected")).toEqual(["R1001-1", "R1002-1"]);
    expect(await tab("inspect")).toEqual(["R1003-1"]);
    expect(await tab("refund")).toEqual(["R1004-1", "R1005-1"]);
    expect(await tab("closed")).toEqual(["R1006-1", "R1007-1"]);
  });

  it("shows each row's order, customer, lines, shipping payer, label state and age", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const ret = await aReturn(admin, "LABEL_SENT", {
      number: "2001",
      customerName: "Grace Hopper",
      prepaidLabel: true,
    });
    await db.shippingLabel.create({
      data: {
        returnId: ret.id,
        status: "ACTIVE",
        provider: "SHIPSTATION",
        idempotencyKey: "return-label-1",
        carrierCode: "usps",
        serviceCode: "usps_ground_advantage",
        currency: "USD",
      },
    });

    const { rows } = await listReturns(db, admin, { tab: "expected" });
    expect(rows).toEqual([
      {
        id: ret.id,
        rmaNumber: "R2001-1",
        status: "LABEL_SENT",
        orderId: ret.orderId,
        orderNumber: "2001",
        customerName: "Grace Hopper",
        lines: [
          { name: "Candle", quantity: 2 },
          { name: "Diffuser", quantity: 1 },
        ],
        prepaidLabel: true,
        createdAt: ret.createdAt,
        closedAt: null,
        labelState: "ACTIVE",
        refundFailed: false,
      },
    ]);
  });

  it("puts a return whose refund failed under Ready to refund", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const ret = await aReturn(admin, "CLOSED", { number: "3001", closedDaysAgo: 0 });
    await db.returnRefund.create({
      data: {
        returnId: ret.id,
        seq: 1,
        restockItems: true,
        amountCents: 1000,
        shippingCents: 0,
        reason: "Wrong scent",
        lines: [],
        status: "FAILED",
        error: "errors.returns.refundFailed",
      },
    });

    const { rows } = await listReturns(db, admin, { tab: "refund" });
    expect(rows).toMatchObject([{ rmaNumber: "R3001-1", refundFailed: true }]);
  });

  it("limits Closed to the last 90 days, newest first, searchable", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    await aReturn(admin, "CLOSED", {
      number: "4001",
      closedDaysAgo: 89,
      customerName: "Ada Byron",
    });
    await aReturn(admin, "REJECTED", {
      number: "4002",
      closedDaysAgo: 3,
      customerName: "Alan Turing",
    });
    await aReturn(admin, "CLOSED", { number: "5003", closedDaysAgo: 91 });

    expect(rmas(await listReturns(db, admin, { tab: "closed" }))).toEqual(["R4002-1", "R4001-1"]);

    const search = async (text: string) =>
      rmas(await listReturns(db, admin, { tab: "closed", search: text }));
    expect(await search("R4001-1")).toEqual(["R4001-1"]);
    expect(await search("r4002")).toEqual(["R4002-1"]);
    expect(await search("#4001")).toEqual(["R4001-1"]);
    expect(await search("turing")).toEqual(["R4002-1"]);
    expect(await search("5003")).toEqual([]);
    expect(await search("100%")).toEqual([]);
  });

  it("pages by cursor, oldest first on the working tabs", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    for (const number of ["6001", "6002", "6003"]) await aReturn(admin, "APPROVED", { number });

    const first = await listReturns(db, admin, { tab: "expected", limit: 2 });
    expect(rmas(first)).toEqual(["R6001-1", "R6002-1"]);
    expect(first.nextCursor).not.toBeNull();
    const second = await listReturns(db, admin, {
      tab: "expected",
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(rmas(second)).toEqual(["R6003-1"]);
    expect(second.nextCursor).toBeNull();

    await expect(listReturns(db, admin, { tab: "expected", cursor: "nonsense" })).rejects.toThrow(
      "errors.validation",
    );
  });

  it("lets a packer read Expected and To inspect, and nothing else", async () => {
    const packer = await createActor(db, ["PACKER"]);
    await expect(listReturns(db, packer, { tab: "expected" })).resolves.toEqual({
      rows: [],
      nextCursor: null,
    });
    await expect(listReturns(db, packer, { tab: "inspect" })).resolves.toMatchObject({ rows: [] });
    await expect(listReturns(db, packer, { tab: "refund" })).rejects.toThrow("errors.forbidden");
    await expect(listReturns(db, packer, { tab: "closed" })).rejects.toThrow("errors.forbidden");
  });

  it("refuses someone without return.receive", async () => {
    const picker = await createActor(db, ["PICKER"]);
    await expect(listReturns(db, picker, { tab: "expected" })).rejects.toThrow("errors.forbidden");
  });
});
