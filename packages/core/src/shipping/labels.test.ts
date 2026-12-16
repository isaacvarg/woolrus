import type { Db, LabelStatus, WorkflowStatus } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { coverBoxes, createLinkedLabel, onBox } from "../../test/labels";
import { fakeProvider, verifiedQaOrder } from "../../test/qa-fixtures";
import { ShippingError } from "../adapters/shipping/errors";
import { voidLabel } from "../qa/labels";
import { lockOrder } from "../workflow/lock";
import { getOrder, listOrders } from "../workflow/queries";
import { forceStatus } from "../workflow/service";
import {
  checkableLabels,
  checkLabelAtProvider,
  retryVoid,
  shippedLabels,
  stuckLabels,
  writeOffLabel,
} from "./labels";
import { reopenShippedOrder } from "./reopen";
import { repackOrders } from "./repack";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

/** An order (Ready unless told) with one label in `status`. */
async function stuck(status: LabelStatus = "VOID_REJECTED", orderStatus: WorkflowStatus = "READY") {
  const built = await verifiedQaOrder(db, 1);
  await db.order.update({
    where: { id: built.order.id },
    data: { status: orderStatus, claimedById: null },
  });
  const pkg = built.packages[0];
  await db.package.update({ where: { id: pkg?.id }, data: { ratesStatus: "READY" } });
  const label = await db.shippingLabel.create({
    data: {
      ...(await onBox(db, pkg?.id)),
      status,
      provider: "SHIPSTATION",
      idempotencyKey: "stuck-key",
      providerLabelId: "se-label-stuck",
      carrierCode: "demo_ground",
      serviceCode: "demo_ground",
      currency: "USD",
      voidReason: "Wrong scent",
      error: "errors.qa.voidRejected",
    },
  });
  const provider = fakeProvider();
  return { ...built, label, provider };
}

describe("retryVoid", () => {
  it("voids a rejected label once the provider approves, so the repack goes through", async () => {
    const { order, label, provider } = await stuck();
    vi.spyOn(provider, "voidLabel").mockResolvedValue({ approved: true });
    const shipper = await createActor(db, ["SHIPPER"]);

    const result = await retryVoid(db, shipper, { labelId: label.id }, { providers: [provider] });

    expect(result).toEqual({ orderId: order.id, status: "VOIDED" });
    const repacked = await repackOrders(
      db,
      shipper,
      { orderIds: [order.id], reason: "Wrong scent", idempotencyKey: "r1" },
      { providers: [provider] },
    );
    expect(repacked.orders[0]?.repacked).toBe(true);
  });

  it("keeps the label rejected when the provider declines again", async () => {
    const { label, provider } = await stuck();
    vi.spyOn(provider, "voidLabel").mockResolvedValue({ approved: false });
    const shipper = await createActor(db, ["SHIPPER"]);
    const result = await retryVoid(db, shipper, { labelId: label.id }, { providers: [provider] });
    expect(result.status).toBe("VOID_REJECTED");
  });

  it("refuses an active label and a Picker", async () => {
    const { label, provider } = await stuck("ACTIVE");
    const shipper = await createActor(db, ["SHIPPER"]);
    await expect(
      retryVoid(db, shipper, { labelId: label.id }, { providers: [provider] }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    const picker = await createActor(db, ["PICKER"]);
    await expect(
      retryVoid(db, picker, { labelId: label.id }, { providers: [provider] }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });
});

describe("writeOffLabel", () => {
  it.each(["VOID_REJECTED", "VOID_REQUESTED"] as const)(
    "writes off a %s label, audited with the reason, and the repack goes through",
    async (status) => {
      const { order, label, provider } = await stuck(status);
      const admin = await createActor(db, ["ADMIN"]);

      const result = await writeOffLabel(db, admin, { labelId: label.id, reason: "  Shipped  " });

      expect(result).toEqual({ orderId: order.id, status: "WRITTEN_OFF" });
      const after = await db.shippingLabel.findUniqueOrThrow({ where: { id: label.id } });
      expect(after.status).toBe("WRITTEN_OFF");
      expect(after.costCents).toBe(label.costCents);
      const audit = await db.auditEvent.findFirstOrThrow({
        where: { action: "label.writeOff", entityId: label.id },
      });
      expect(audit.after).toMatchObject({ status: "WRITTEN_OFF", reason: "Shipped" });
      const repacked = await repackOrders(
        db,
        admin,
        { orderIds: [order.id], reason: "Wrong scent", idempotencyKey: "r2" },
        { providers: [provider] },
      );
      expect(repacked.orders[0]?.repacked).toBe(true);
    },
  );

  it("forbids a Shipper and leaves the label alone", async () => {
    const { label } = await stuck();
    const shipper = await createActor(db, ["SHIPPER"]);
    await expect(
      writeOffLabel(db, shipper, { labelId: label.id, reason: "x" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect((await db.shippingLabel.findUniqueOrThrow({ where: { id: label.id } })).status).toBe(
      "VOID_REJECTED",
    );
  });

  it("refuses an active label and a blank reason", async () => {
    const active = await stuck("ACTIVE");
    const admin = await createActor(db, ["ADMIN"]);
    await expect(
      writeOffLabel(db, admin, { labelId: active.label.id, reason: "x" }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    await expect(
      writeOffLabel(db, admin, { labelId: active.label.id, reason: "  " }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });
});

describe("stuckLabels", () => {
  it("lists the labels waiting for a retry or write-off", async () => {
    const { order, label } = await stuck();
    const shipper = await createActor(db, ["SHIPPER"]);
    expect(await stuckLabels(db, shipper, { orderId: order.id })).toMatchObject({
      labels: [
        {
          id: label.id,
          packageNumber: 1,
          status: "VOID_REJECTED",
          error: "errors.qa.voidRejected",
        },
      ],
      canWriteOff: false,
    });
    const admin = await createActor(db, ["ADMIN"]);
    expect((await stuckLabels(db, admin, { orderId: order.id })).canWriteOff).toBe(true);
    const picker = await createActor(db, ["PICKER"]);
    await expect(stuckLabels(db, picker, { orderId: order.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });
});

describe("a Completed order's labels (SPEC-shipping A1)", () => {
  const row = (id: string) => db.shippingLabel.findUniqueOrThrow({ where: { id } });

  it("voids an active label: the order stays Completed and reads as Labels voided", async () => {
    const { order, label, provider } = await stuck("ACTIVE", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    expect((await getOrder(db, admin, { id: order.id })).labelsVoided).toBe(false);
    vi.spyOn(provider, "voidLabel").mockResolvedValue({ approved: true });

    await voidLabel(
      db,
      admin,
      { labelId: label.id, reason: "Faster service" },
      { providers: [provider] },
    );

    expect(await row(label.id)).toMatchObject({ status: "VOIDED", voidReason: "Faster service" });
    expect(await getOrder(db, admin, { id: order.id })).toMatchObject({
      status: "COMPLETED",
      labelsVoided: true,
    });
    expect((await listOrders(db, admin, {})).rows[0]?.labelsVoided).toBe(true);
    expect(await shippedLabels(db, admin, { orderId: order.id })).toEqual([]);
  });

  it("keeps a refused void live with the provider's words, and retries an unanswered one", async () => {
    const { order, label, provider } = await stuck("ACTIVE", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    const options = { providers: [provider] };
    const spy = vi
      .spyOn(provider, "voidLabel")
      .mockResolvedValueOnce({ approved: false, message: "Already in transit" })
      .mockRejectedValueOnce(new ShippingError("unavailable", "voidLabel 503"))
      .mockResolvedValueOnce({ approved: true });

    await voidLabel(db, admin, { labelId: label.id, reason: "Wrong box" }, options);
    expect(await shippedLabels(db, admin, { orderId: order.id })).toMatchObject([
      {
        id: label.id,
        packageNumbers: [1],
        status: "VOID_REJECTED",
        error: "errors.qa.voidRejected",
        errorReason: "Already in transit",
        manifest: null,
      },
    ]);

    await expect(retryVoid(db, admin, { labelId: label.id }, options)).rejects.toMatchObject({
      messageKey: "errors.shipping.unavailable",
    });
    expect(await row(label.id)).toMatchObject({ status: "VOID_REQUESTED", errorReason: null });

    expect((await retryVoid(db, admin, { labelId: label.id }, options)).status).toBe("VOIDED");
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("keeps a refusal's words to one clean line", async () => {
    const { order, label, provider } = await stuck("ACTIVE", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    vi.spyOn(provider, "voidLabel").mockResolvedValue({
      approved: false,
      message: `In\u0000 transit\n${"x".repeat(2000)}`,
    });
    await voidLabel(db, admin, { labelId: label.id, reason: "x" }, { providers: [provider] });
    const [shown] = await shippedLabels(db, admin, { orderId: order.id });
    expect(shown).toMatchObject({ status: "VOID_REJECTED" });
    expect(shown?.errorReason).toMatch(/^In transit x+/);
    expect(shown?.errorReason?.length).toBeLessThanOrEqual(500);
  });

  it("lists a label whose purchase was never confirmed, which still holds the order", async () => {
    const { order, label } = await stuck("PURCHASING", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    expect(await shippedLabels(db, admin, { orderId: order.id })).toMatchObject([
      { id: label.id, status: "PURCHASING" },
    ]);
  });

  it("writes off an active label, keeping its cost; QA and Ready still refuse one", async () => {
    const { order, label } = await stuck("ACTIVE", "COMPLETED");
    await db.shippingLabel.update({ where: { id: label.id }, data: { costCents: 450 } });
    const admin = await createActor(db, ["ADMIN"]);
    const run = () => writeOffLabel(db, admin, { labelId: label.id, reason: "No lookup" });
    for (const status of ["QA", "READY"] as const) {
      await db.order.update({ where: { id: order.id }, data: { status } });
      await expect(run()).rejects.toMatchObject({ messageKey: "errors.shipping.labelNotStuck" });
    }
    await db.order.update({ where: { id: order.id }, data: { status: "COMPLETED" } });

    await run();

    expect(await row(label.id)).toMatchObject({ status: "WRITTEN_OFF", costCents: 450 });
    expect((await getOrder(db, admin, { id: order.id })).labelsVoided).toBe(true);
  });

  it.each(["QA", "SHIPPER", "PACKER", "PICKER"] as const)("forbids a %s", async (role) => {
    const { label, provider } = await stuck("VOID_REJECTED", "COMPLETED");
    const actor = await createActor(db, [role]);
    const options = { providers: [provider] };
    const input = { labelId: label.id, reason: "x" };
    for (const run of [
      () => voidLabel(db, actor, input, options),
      () => retryVoid(db, actor, input, options),
      () => writeOffLabel(db, actor, input),
    ]) {
      await expect(run()).rejects.toMatchObject({ kind: "FORBIDDEN" });
    }
    expect((await row(label.id)).status).toBe("VOID_REJECTED");
  });

  it("names the manifest an active label is on", async () => {
    const { order, label } = await stuck("ACTIVE", "COMPLETED");
    const carrier = await db.shippingCarrier.create({
      data: { provider: "SHIPSTATION", externalId: "se-usps", code: "usps", name: "USPS" },
    });
    const manifest = await db.manifest.create({
      data: {
        carrierId: carrier.id,
        provider: "SHIPSTATION",
        providerManifestId: "m-1",
        shipDate: new Date("2026-12-12"),
      },
    });
    await db.shippingLabel.update({
      where: { id: label.id },
      data: { manifestId: manifest.id },
    });
    const admin = await createActor(db, ["ADMIN"]);
    expect((await shippedLabels(db, admin, { orderId: order.id }))[0]?.manifest).toEqual({
      carrier: "USPS",
      shipDate: "2026-12-12",
    });
  });
});

describe("checkLabelAtProvider (SPEC-shipping A1-2, A1-8)", () => {
  const row = (id: string) => db.shippingLabel.findUniqueOrThrow({ where: { id } });
  const audits = (entityId: string) => db.auditEvent.findMany({ where: { entityId } });

  it("marks a label voided outside as VOIDED, and a second check makes no call", async () => {
    const { order, label, provider } = await stuck("ACTIVE", "COMPLETED");
    await db.shippingLabel.update({ where: { id: label.id }, data: { voidReason: null } });
    const admin = await createActor(db, ["ADMIN"]);
    provider.voidOutside("se-label-stuck");
    const run = () =>
      checkLabelAtProvider(db, admin, { labelId: label.id }, { providers: [provider] });

    const expected = { labelId: label.id, status: "VOIDED", providerStatus: "voided" };
    expect(await run()).toEqual(expected);
    expect(await row(label.id)).toMatchObject({
      status: "VOIDED",
      voidReason: "Voided at provider",
      voidedById: admin.userId,
      voidedAt: expect.any(Date),
      error: null,
    });
    expect(await audits(label.id)).toMatchObject([
      { action: "label.voidedAtProvider", orderId: order.id, after: { providerStatus: "voided" } },
    ]);

    expect(await run()).toEqual(expected);
    expect(provider.requests).toHaveLength(1);
    expect(await audits(label.id)).toHaveLength(1);
  });

  it("keeps our reason when we had asked for the void", async () => {
    const { label, provider } = await stuck("VOID_REQUESTED");
    provider.voidOutside("se-label-stuck");
    const shipper = await createActor(db, ["SHIPPER"]);
    await checkLabelAtProvider(db, shipper, { labelId: label.id }, { providers: [provider] });
    expect(await row(label.id)).toMatchObject({ status: "VOIDED", voidReason: "Wrong scent" });
  });

  it("leaves an active label as it is, audited", async () => {
    const { label, provider } = await stuck("VOID_REQUESTED", "COMPLETED");
    const before = await row(label.id);
    const admin = await createActor(db, ["ADMIN"]);
    expect(
      await checkLabelAtProvider(db, admin, { labelId: label.id }, { providers: [provider] }),
    ).toEqual({ labelId: label.id, status: "VOID_REQUESTED", providerStatus: "active" });
    expect(await row(label.id)).toEqual(before);
    expect(await audits(label.id)).toMatchObject([{ action: "label.checked" }]);
  });

  it("writes nothing when the label isn't found or the provider can't answer", async () => {
    const { label, provider } = await stuck("ACTIVE", "COMPLETED");
    const before = await row(label.id);
    const admin = await createActor(db, ["ADMIN"]);
    const run = () =>
      checkLabelAtProvider(db, admin, { labelId: label.id }, { providers: [provider] });
    vi.spyOn(provider, "getLabelStatus").mockResolvedValueOnce("notFound");
    await expect(run()).rejects.toMatchObject({ messageKey: "errors.shipping.labelNotAtProvider" });
    provider.failNext("network");
    await expect(run()).rejects.toMatchObject({ messageKey: "errors.shipping.unavailable" });
    expect(await row(label.id)).toEqual(before);
    expect(await audits(label.id)).toEqual([]);
  });

  it.each(["capability", "method"])("makes no call without the lookup %s", async (missing) => {
    const { order, label, provider } = await stuck("ACTIVE", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    const options = { providers: [provider] };
    expect(await checkableLabels(db, admin, { orderId: order.id }, options)).toEqual([
      { labelId: label.id, provider: "SHIPSTATION" },
    ]);
    if (missing === "capability") provider.capabilities.labelLookup = false;
    else Object.assign(provider, { getLabelStatus: undefined });
    await expect(
      checkLabelAtProvider(db, admin, { labelId: label.id }, options),
    ).rejects.toMatchObject({ messageKey: "errors.shipping.labelLookupUnsupported" });
    expect(await checkableLabels(db, admin, { orderId: order.id }, options)).toEqual([]);
    expect(provider.requests).toEqual([]);
  });

  it.each([
    ["QA", ["ADMIN", "QA"]],
    ["READY", ["ADMIN", "QA", "SHIPPER"]],
    ["COMPLETED", ["ADMIN"]],
  ] as const)("in %s is for %s only", async (status, allowed) => {
    const { order, label, provider } = await stuck("ACTIVE", status);
    const options = { providers: [provider] };
    for (const role of ["ADMIN", "QA", "SHIPPER", "PACKER", "PICKER"] as const) {
      const actor = await createActor(db, [role]);
      const check = checkLabelAtProvider(db, actor, { labelId: label.id }, options);
      const listed = checkableLabels(db, actor, { orderId: order.id }, options).catch((error) => {
        expect(error).toMatchObject({ kind: "FORBIDDEN" });
        return [];
      });
      if ((allowed as readonly string[]).includes(role)) {
        await expect(check).resolves.toMatchObject({ providerStatus: "active" });
        expect(await listed).toHaveLength(1);
      } else {
        await expect(check).rejects.toMatchObject({ kind: "FORBIDDEN" });
        expect(await listed).toEqual([]);
      }
    }
  });
});

describe("force status refused for a live label (SPEC-shipping A1-6)", () => {
  it("goes through once the label voided outside is checked, also from a combined member", async () => {
    const { order: lead, label, provider } = await stuck("ACTIVE", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    const { order: member } = await createOrder(db, { status: "COMPLETED" });
    const group = await db.orderGroup.create({
      data: { leadOrderId: lead.id, createdById: admin.userId as string },
    });
    await db.order.updateMany({
      where: { id: { in: [lead.id, member.id] } },
      data: { groupId: group.id },
    });
    const options = { providers: [provider] };
    const { version } = await db.order.findUniqueOrThrow({ where: { id: member.id } });
    const toQa = () =>
      forceStatus(db, admin, {
        orderId: member.id,
        expectedVersion: version,
        to: "QA",
        reason: "Voided at ShipStation",
      });

    await expect(toQa()).rejects.toMatchObject({
      unmet: [{ messageKey: "errors.workflow.gate.packageLiveLabel", params: { package: 1 } }],
    });
    // The labels are the lead's, whichever member the dialog was opened from.
    expect(await shippedLabels(db, admin, { orderId: member.id })).toMatchObject([
      { id: label.id, packageNumbers: [1], provider: "SHIPSTATION" },
    ]);
    expect(await checkableLabels(db, admin, { orderId: member.id }, options)).toEqual([
      { labelId: label.id, provider: "SHIPSTATION" },
    ]);

    provider.voidOutside("se-label-stuck");
    await checkLabelAtProvider(db, admin, { labelId: label.id }, options);

    expect(await shippedLabels(db, admin, { orderId: member.id })).toEqual([]);
    expect(await toQa()).toMatchObject({ status: "QA" });
  });
});

/** A promise the test settles itself. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("a label settled while its void waits for the provider (SPEC-shipping A1)", () => {
  type Answer = { approved: boolean; message?: string };
  const refusal: Answer = { approved: false, message: "Label already voided." };
  const status = async (id: string) =>
    (await db.shippingLabel.findUniqueOrThrow({ where: { id } })).status;

  /** A shipped label whose first void is waiting for the provider until `answer` is called. */
  async function voiding() {
    const { order, label, provider } = await stuck("ACTIVE", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    const options = { providers: [provider] };
    const asked = deferred<void>();
    const reply = deferred<Answer>();
    vi.spyOn(provider, "voidLabel")
      .mockImplementationOnce(() => {
        asked.resolve();
        return reply.promise;
      })
      .mockResolvedValue({ approved: true });
    const { version } = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    const sendBack = () =>
      reopenShippedOrder(
        db,
        admin,
        {
          orderId: order.id,
          expectedVersion: version,
          to: "QA",
          reason: "Faster service",
          idempotencyKey: crypto.randomUUID(),
        },
        options,
      );
    const voidIt = () => voidLabel(db, admin, { labelId: label.id, reason: "x" }, options);
    return { order, label, provider, admin, options, asked, reply, sendBack, voidIt };
  }

  it("stays VOIDED when a second send-back voided it first", async () => {
    const { order, label, asked, reply, sendBack } = await voiding();
    const slow = sendBack();
    await asked.promise;
    expect((await sendBack()).reopened).toBe(true);
    reply.resolve(refusal);
    await expect(slow).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await status(label.id)).toBe("VOIDED");
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("QA");
  });

  it("stays VOIDED when a check found it voided first", async () => {
    const { label, provider, admin, options, asked, reply, voidIt } = await voiding();
    const slow = voidIt();
    await asked.promise;
    provider.voidOutside("se-label-stuck");
    await checkLabelAtProvider(db, admin, { labelId: label.id }, options);
    reply.resolve(refusal);
    await slow;
    expect(await status(label.id)).toBe("VOIDED");
  });

  it.each([
    ["stays WRITTEN_OFF when the void is refused", refusal, "WRITTEN_OFF"],
    ["becomes VOIDED when the void is approved", { approved: true }, "VOIDED"],
  ] as const)("written off first, %s", async (_, answer, expected) => {
    const { label, admin, asked, reply, voidIt } = await voiding();
    const slow = voidIt();
    await asked.promise;
    await writeOffLabel(db, admin, { labelId: label.id, reason: "In transit" });
    reply.resolve(answer);
    await slow;
    expect(await status(label.id)).toBe(expected);
  });

  it("waits for the order before touching the label, so it can't deadlock", async () => {
    const { order, label, asked, reply, voidIt } = await voiding();
    const slow = voidIt();
    await asked.promise;
    await db.$transaction(async (tx) => {
      await lockOrder(tx, order.id);
      reply.resolve({ approved: true });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.shippingLabel.update({ where: { id: label.id }, data: { error: null } });
    });
    await slow;
    expect(await status(label.id)).toBe("VOIDED");
  });

  it("keeps a write-off made while a check waited", async () => {
    const { label, provider, admin, options } = await voiding();
    const asked = deferred<void>();
    const reply = deferred<"voided">();
    vi.spyOn(provider, "getLabelStatus").mockImplementationOnce(() => {
      asked.resolve();
      return reply.promise;
    });
    const check = checkLabelAtProvider(db, admin, { labelId: label.id }, options);
    await asked.promise;
    await writeOffLabel(db, admin, { labelId: label.id, reason: "In transit" });
    reply.resolve("voided");
    expect(await check).toMatchObject({ status: "WRITTEN_OFF" });
    expect(await status(label.id)).toBe("WRITTEN_OFF");
  });
});

describe("rates and the badge after a label is gone (SPEC-shipping A1)", () => {
  it("quotes the boxes again when a check in QA finds their shared label voided", async () => {
    const { order, packages, label, provider } = await stuck("ACTIVE", "QA");
    const second = await db.package.create({ data: { orderId: order.id, number: 2 } });
    await coverBoxes(db, label.id, [second.id]);
    expect(await db.shippingRate.count()).toBeGreaterThan(0);
    provider.voidOutside("se-label-stuck");
    const admin = await createActor(db, ["ADMIN"]);
    await checkLabelAtProvider(db, admin, { labelId: label.id }, { providers: [provider] });
    expect(
      await db.shippingRate.count({
        where: { rateSet: { packages: { some: { packageId: packages[0]?.id } } } },
      }),
    ).toBe(0);
  });

  it("badges only once no label is live, for a combined member by its lead's labels", async () => {
    const { order, packages } = await stuck("VOIDED", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    const again = await createLinkedLabel(db, {
      orderId: order.id,
      packageIds: [packages[0]?.id as string],
    });
    const { order: member } = await createOrder(db, { status: "COMPLETED" });
    const group = await db.orderGroup.create({
      data: { leadOrderId: order.id, createdById: admin.userId as string },
    });
    await db.order.updateMany({
      where: { id: { in: [order.id, member.id] } },
      data: { groupId: group.id },
    });
    const badges = async () => [
      (await getOrder(db, admin, { id: order.id })).labelsVoided,
      (await getOrder(db, admin, { id: member.id })).labelsVoided,
      ...(await listOrders(db, admin, {})).rows.map((r) => r.labelsVoided),
    ];
    expect(await badges()).toEqual([false, false, false, false]);
    await db.shippingLabel.update({ where: { id: again.id }, data: { status: "VOIDED" } });
    expect(await badges()).toEqual([true, true, true, true]);
  });

  it("doesn't badge a freight order for a leftover voided label", async () => {
    const { order } = await stuck("VOIDED", "COMPLETED");
    const admin = await createActor(db, ["ADMIN"]);
    expect((await getOrder(db, admin, { id: order.id })).labelsVoided).toBe(true);
    const zone = await db.zone.create({
      data: { name: "Freight", position: 1, stageOrder: "PICK_PACK_QA", shippingMode: "FREIGHT" },
    });
    await db.order.update({ where: { id: order.id }, data: { zoneId: zone.id } });
    expect((await getOrder(db, admin, { id: order.id })).labelsVoided).toBe(false);
  });
});
