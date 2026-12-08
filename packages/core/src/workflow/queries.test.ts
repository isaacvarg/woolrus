import type { TimeOrder } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, standardZoneId, testDb } from "../../test/db";
import { createOrder } from "../../test/factories";
import { coverBoxes, setBoxTracking } from "../../test/labels";
import { reportIssue } from "../exceptions/issues";
import { undoVoid, voidItem } from "../exceptions/voids";
import type { UserActor } from "../permissions";
import { getOrder, listOrders, listQueue, queueCounts } from "./queries";

const db: Db = testDb();
afterAll(() => db.$disconnect());

let picker: UserActor;
beforeEach(async () => {
  await resetDb(db);
  picker = await createActor(db, ["PICKER"]);
});

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const numbers = (page: { rows: { number: string }[] }) => page.rows.map((r) => r.number);

describe("listQueue", () => {
  it("needs order.read", async () => {
    const nobody = await createActor(db, []);
    await expect(
      listQueue(db, nobody, { zoneId: await standardZoneId(db), stage: "PENDING" }),
    ).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
  });

  it("lists one stage, highest priority first, then oldest", async () => {
    await createOrder(db, { number: "1001", orderedAt: minutesAgo(10) });
    await createOrder(db, { number: "1002", orderedAt: minutesAgo(30) });
    await createOrder(db, { number: "1003", orderedAt: minutesAgo(5), priority: 2 });
    await createOrder(db, { number: "1004", orderedAt: minutesAgo(1), priority: 1 });
    await createOrder(db, { number: "1005", status: "PICKING" });
    await createOrder(db, { number: "1006", status: "ON_HOLD", heldFromStatus: "PENDING" });

    expect(
      numbers(await listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "PENDING" })),
    ).toEqual(["1003", "1004", "1002", "1001"]);
  });

  it("pages with a cursor, without gaps or repeats, even on equal sort keys", async () => {
    const at = minutesAgo(10);
    for (const n of ["2001", "2002", "2003", "2004", "2005"]) {
      await createOrder(db, { number: n, orderedAt: at, priority: n === "2005" ? 1 : 0 });
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listQueue(db, picker, {
        zoneId: await standardZoneId(db),
        stage: "PENDING",
        limit: 2,
        cursor,
      });
      seen.push(...numbers(page));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen[0]).toBe("2005");
    expect([...seen].sort()).toEqual(["2001", "2002", "2003", "2004", "2005"]);
  });

  it("returns no cursor when the page isn't full", async () => {
    await createOrder(db);
    expect(
      (
        await listQueue(db, picker, {
          zoneId: await standardZoneId(db),
          stage: "PENDING",
          limit: 2,
        })
      ).nextCursor,
    ).toBeNull();
  });

  it("refuses a cursor it didn't issue", async () => {
    // Well-formed, but a priority Postgres can't hold: a 400, not a database error.
    const outOfRange = Buffer.from(
      JSON.stringify([1e300, new Date().toISOString(), crypto.randomUUID()]),
    ).toString("base64url");
    for (const cursor of ["not-a-cursor", outOfRange]) {
      await expect(
        listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "PENDING", cursor }),
      ).rejects.toMatchObject({
        kind: "BAD_REQUEST",
        fields: { cursor: "errors.field.invalid" },
      });
    }
  });

  describe("QA and Ready: by time in stage, ignoring priority (#277)", () => {
    const setOrders = (data: { qaQueueOrder?: TimeOrder; readyQueueOrder?: TimeOrder }) =>
      db.settings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    const list = async (stage: "QA" | "READY", cursor?: string, limit?: number) =>
      listQueue(db, picker, { zoneId: await standardZoneId(db), stage, cursor, limit });

    for (const [stage, setting] of [
      ["QA", "qaQueueOrder"],
      ["READY", "readyQueueOrder"],
    ] as const) {
      it(`lists ${stage} by when each order entered it, oldest first unless set to newest`, async () => {
        // Order date and priority point the other way: neither counts here.
        await createOrder(db, {
          number: "3001",
          status: stage,
          statusChangedAt: minutesAgo(5),
          orderedAt: minutesAgo(90),
          priority: 3,
        });
        await createOrder(db, {
          number: "3002",
          status: stage,
          statusChangedAt: minutesAgo(30),
          orderedAt: minutesAgo(10),
        });
        await createOrder(db, {
          number: "3003",
          status: stage,
          statusChangedAt: minutesAgo(15),
          orderedAt: minutesAgo(60),
          priority: 1,
        });

        expect(numbers(await list(stage))).toEqual(["3002", "3003", "3001"]);
        await setOrders({ [setting]: "NEWEST_FIRST" });
        expect(numbers(await list(stage))).toEqual(["3001", "3003", "3002"]);
      });
    }

    it("pages in either direction without gaps or repeats on equal times", async () => {
      const at = minutesAgo(10);
      for (const n of ["4001", "4002", "4003", "4004"]) {
        await createOrder(db, { number: n, status: "QA", statusChangedAt: at });
      }
      await createOrder(db, { number: "4000", status: "QA", statusChangedAt: minutesAgo(20) });

      for (const order of ["OLDEST_FIRST", "NEWEST_FIRST"] as const) {
        await setOrders({ qaQueueOrder: order });
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await list("QA", cursor, 2);
          seen.push(...numbers(page));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toHaveLength(5);
        expect(seen.at(order === "OLDEST_FIRST" ? 0 : -1)).toBe("4000");
        expect([...seen].sort()).toEqual(["4000", "4001", "4002", "4003", "4004"]);
      }
    });

    it("refuses a cursor issued by a queue sorted another way", async () => {
      for (const n of ["5001", "5002"]) await createOrder(db, { number: n });
      for (const n of ["5003", "5004"]) await createOrder(db, { number: n, status: "QA" });
      const pending = await listQueue(db, picker, {
        zoneId: await standardZoneId(db),
        stage: "PENDING",
        limit: 1,
      });
      const qa = await list("QA", undefined, 1);

      await expect(list("QA", pending.nextCursor ?? undefined)).rejects.toMatchObject({
        kind: "BAD_REQUEST",
      });
      await expect(
        listQueue(db, picker, {
          zoneId: await standardZoneId(db),
          stage: "PENDING",
          cursor: qa.nextCursor ?? undefined,
        }),
      ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    });
  });

  it("searches by number prefix and by part of the customer's name", async () => {
    await createOrder(db, { number: "51200", customerName: "Ana López" });
    await createOrder(db, { number: "51299", customerName: "Bruno Díaz" });
    await createOrder(db, { number: "40512", customerName: "Carla Ruiz" });

    const search = async (text: string) =>
      numbers(
        await listQueue(db, picker, {
          zoneId: await standardZoneId(db),
          stage: "PENDING",
          search: text,
        }),
      ).sort();

    expect(await search("512")).toEqual(["51200", "51299"]);
    expect(await search("#5120")).toEqual(["51200"]);
    expect(await search("lópez")).toEqual(["51200"]);
    expect(await search("RUIZ")).toEqual(["40512"]);
    expect(await search("%")).toEqual([]);
    expect(await search("  ")).toEqual(["40512", "51200", "51299"]);
  });

  it("counts active units of physical lines", async () => {
    const { order } = await createOrder(db, {
      lines: [
        { quantity: 3, voids: [{ quantity: 1 }, { quantity: 2, undone: true }] },
        { quantity: 2, noProduct: true },
        { quantity: 1, name: "Rush Order", physical: false },
        { quantity: 1, voids: [{ quantity: 1 }] },
      ],
    });

    const [row] = (
      await listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "PENDING" })
    ).rows;
    expect(row).toMatchObject({ id: order.id, itemCount: 4 });
  });

  it("flags time in stage past the stage's SLA", async () => {
    await db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, stageSlaMinutes: { PENDING: 60 } },
      update: { stageSlaMinutes: { PENDING: 60 } },
    });
    const late = await createOrder(db, { number: "3001", statusChangedAt: minutesAgo(61) });
    await createOrder(db, { number: "3002", statusChangedAt: minutesAgo(59) });
    await createOrder(db, { number: "3003", status: "PICKING", statusChangedAt: minutesAgo(600) });

    const pending = (
      await listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "PENDING" })
    ).rows;
    expect(pending.find((r) => r.slaBreached)?.id).toBe(late.order.id);
    expect(pending.filter((r) => r.slaBreached)).toHaveLength(1);
    expect(pending.find((r) => r.number === "3001")?.stageEnteredAt).toEqual(
      late.order.statusChangedAt,
    );

    const picking = (
      await listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "PICKING" })
    ).rows;
    expect(picking[0]?.slaBreached).toBe(false);
  });

  it("shows live claims only, with the holder's name", async () => {
    await db.user.update({ where: { id: picker.userId }, data: { name: "Ana" } });
    const at = minutesAgo(5);
    await createOrder(db, {
      number: "4001",
      status: "PICKING",
      claimedById: picker.userId,
      claimedAt: at,
    });
    await createOrder(db, {
      number: "4002",
      status: "PICKING",
      claimedById: picker.userId,
      claimedAt: minutesAgo(31),
    });

    const rows = (
      await listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "PICKING" })
    ).rows;
    expect(rows.find((r) => r.number === "4001")?.claim).toEqual({
      userId: picker.userId,
      userName: "Ana",
      at,
    });
    expect(rows.find((r) => r.number === "4002")?.claim).toBeNull();
  });

  it("names a holder who has no name yet by their email", async () => {
    // Magic-link sign-up creates users with an empty name.
    const user = await db.user.update({ where: { id: picker.userId }, data: { name: " " } });
    await createOrder(db, { number: "4101", status: "PICKING", claimedById: picker.userId });

    const [row] = (
      await listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "PICKING" })
    ).rows;
    expect(row?.claim?.userName).toBe(user.email);
  });

  it("carries the external-change flag, hold details and version", async () => {
    const { order } = await createOrder(db, {
      status: "ON_HOLD",
      heldFromStatus: "PACKING",
      holdReason: "Customer called",
      version: 4,
    });
    await db.order.update({
      where: { id: order.id },
      data: { externalChangeDetectedAt: new Date() },
    });

    const [row] = (
      await listQueue(db, picker, { zoneId: await standardZoneId(db), stage: "ON_HOLD" })
    ).rows;
    expect(row).toMatchObject({
      externalChange: true,
      holdReason: "Customer called",
      heldFromStatus: "PACKING",
      version: 4,
    });
  });

  it("counts open issues, their top severity and unresolved voids per row", async () => {
    const { order, items } = await createOrder(db, {
      number: "3001",
      lines: [{ name: "Wool", quantity: 3 }],
    });
    await createOrder(db, { number: "3002" });
    const base = { orderId: order.id, description: "Bent" };
    await reportIssue(db, picker, { ...base, type: "OTHER", severity: "MINOR" });
    const major = await reportIssue(db, picker, { ...base, type: "OTHER", severity: "MAJOR" });
    const closed = await reportIssue(db, picker, { ...base, type: "OTHER", severity: "CRITICAL" });
    await db.qualityIssue.update({ where: { id: closed.id }, data: { status: "DISMISSED" } });
    const orderItemId = items[0]?.id as string;
    await voidItem(db, picker, { orderId: order.id, orderItemId, quantity: 1, reason: "Gone" });
    const undone = await voidItem(db, picker, {
      orderId: order.id,
      orderItemId,
      quantity: 1,
      reason: "Oops",
    });
    await undoVoid(db, picker, { voidId: undone.void.id });

    const page = await listQueue(db, picker, {
      zoneId: await standardZoneId(db),
      stage: "PENDING",
    });
    const row = (n: string) => page.rows.find((r) => r.number === n);

    expect(row("3001")).toMatchObject({
      openIssueCount: 2,
      topOpenSeverity: "MAJOR",
      unresolvedVoidCount: 1,
    });
    expect(row("3002")).toMatchObject({
      openIssueCount: 0,
      topOpenSeverity: null,
      unresolvedVoidCount: 0,
    });
    await db.qualityIssue.update({ where: { id: major.id }, data: { status: "RESOLVED" } });
    await db.itemVoid.updateMany({
      where: { orderId: order.id },
      data: { resolvedAt: new Date() },
    });
    const after = await listQueue(db, picker, {
      zoneId: await standardZoneId(db),
      stage: "PENDING",
    });
    expect(after.rows.find((r) => r.number === "3001")).toMatchObject({
      openIssueCount: 1,
      topOpenSeverity: "MINOR",
      unresolvedVoidCount: 0,
    });
  });
});

describe("queueCounts", () => {
  it("counts every queue, zeros included, and nothing finished", async () => {
    await createOrder(db);
    await createOrder(db);
    await createOrder(db, { status: "QA" });
    await createOrder(db, { status: "ON_HOLD", heldFromStatus: "QA" });
    await createOrder(db, { status: "COMPLETED" });
    await createOrder(db, { status: "CANCELLED" });

    expect(await queueCounts(db, picker, { zoneId: await standardZoneId(db) })).toEqual({
      PENDING: 2,
      PICKING: 0,
      PACKING: 0,
      QA: 1,
      READY: 0,
      ON_HOLD: 1,
      late: { PENDING: 0, PICKING: 0, PACKING: 0, QA: 0, READY: 0 },
    });
  });

  it("counts late orders per stage with the same rule as listQueue's slaBreached", async () => {
    const slas = { PENDING: 60, PICKING: 30, PACKING: 45, QA: 20, READY: 120 } as const;
    await db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, stageSlaMinutes: slas },
      update: { stageSlaMinutes: slas },
    });
    const now = new Date();
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const stages = Object.keys(slas) as (keyof typeof slas)[];
    for (const [i, stage] of stages.entries()) {
      const sla = slas[stage] * 60_000;
      // Exactly at the SLA is on time; past it is late. Stage i gets i + 1 late orders.
      await createOrder(db, { status: stage, statusChangedAt: ago(sla) });
      await createOrder(db, { status: stage, statusChangedAt: ago(sla - 60_000) });
      for (let n = 0; n <= i; n++) {
        await createOrder(db, { status: stage, statusChangedAt: ago(sla + 1 + n * 1000) });
      }
    }
    await createOrder(db, { status: "ON_HOLD", heldFromStatus: "QA", statusChangedAt: ago(1e9) });

    const { late } = await queueCounts(db, picker, { zoneId: await standardZoneId(db) }, { now });
    for (const stage of stages) {
      const rows = (
        await listQueue(db, picker, { zoneId: await standardZoneId(db), stage }, { now })
      ).rows;
      expect(late[stage], stage).toBe(rows.filter((r) => r.slaBreached).length);
    }
    expect(late).toEqual({ PENDING: 1, PICKING: 2, PACKING: 3, QA: 4, READY: 5 });

    // The SLA alert links to each queue's late orders: `late` lists exactly the ones it counts.
    for (const stage of stages) {
      const lateRows = (
        await listQueue(
          db,
          picker,
          { zoneId: await standardZoneId(db), stage, late: true },
          { now },
        )
      ).rows;
      expect(lateRows, stage).toHaveLength(late[stage]);
      expect(
        lateRows.every((r) => r.slaBreached),
        stage,
      ).toBe(true);
    }
    // On hold has no SLA, so nothing in it is late.
    expect(
      (
        await listQueue(
          db,
          picker,
          { zoneId: await standardZoneId(db), stage: "ON_HOLD", late: true },
          { now },
        )
      ).rows,
    ).toEqual([]);
  });

  it("counts no late orders in a stage without an SLA", async () => {
    await db.settings.upsert({
      where: { id: 1 },
      create: { id: 1, stageSlaMinutes: { QA: 10 } },
      update: { stageSlaMinutes: { QA: 10 } },
    });
    await createOrder(db, { statusChangedAt: minutesAgo(10_000) });
    await createOrder(db, { status: "QA", statusChangedAt: minutesAgo(11) });

    expect((await queueCounts(db, picker, { zoneId: await standardZoneId(db) })).late).toEqual({
      PENDING: 0,
      PICKING: 0,
      PACKING: 0,
      QA: 1,
      READY: 0,
    });
  });

  it("needs order.read", async () => {
    const nobody = await createActor(db, []);
    await expect(
      queueCounts(db, nobody, { zoneId: await standardZoneId(db) }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });
});

describe("getOrder", () => {
  it("needs order.read and an existing order", async () => {
    const { order } = await createOrder(db);
    const nobody = await createActor(db, []);
    await expect(getOrder(db, nobody, { id: order.id })).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });
    await expect(
      getOrder(db, picker, { id: "0199e6a0-0000-7000-8000-000000000000" }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("shows the order's zone and how it got there (SPEC-zones)", async () => {
    const freight = await db.zone.create({
      data: { name: "Freight", position: 1, stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" },
    });
    const { order } = await createOrder(db);
    const moved = await createOrder(db, { zoneId: freight.id });
    await db.order.update({ where: { id: moved.order.id }, data: { zoneSource: "MANUAL" } });

    expect((await getOrder(db, picker, { id: order.id })).zone).toMatchObject({
      name: "Standard",
      source: "DEFAULT",
    });
    expect((await getOrder(db, picker, { id: moved.order.id })).zone).toEqual({
      id: freight.id,
      name: "Freight",
      source: "MANUAL",
    });
  });

  it("shows who picked each line and when (FR-WF-04)", async () => {
    const pickedAt = minutesAgo(5);
    const { order, items } = await createOrder(db, {
      status: "PICKING",
      lines: [{ name: "Wool", pickStatus: "PICKED" }, { name: "Clay" }],
    });
    await db.orderItem.update({
      where: { id: items[0]?.id },
      data: { pickedById: picker.userId, pickedAt },
    });

    const view = await getOrder(db, picker, { id: order.id });

    expect(view.lines.map((l) => [l.name, l.pickedBy, l.pickedAt])).toEqual([
      ["Wool", { id: picker.userId, name: "Test User", avatarUrl: null }, pickedAt],
      ["Clay", null, null],
    ]);

    // With a profile picture, the view carries its URL (#315).
    const fileId = "0193c0de-0000-7000-8000-000000000001";
    await db.user.update({
      where: { id: picker.userId },
      data: { avatarKey: `avatars/${picker.userId}/${fileId}.webp` },
    });
    const withPicture = await getOrder(db, picker, { id: order.id });
    expect(withPicture.lines[0]?.pickedBy).toEqual({
      id: picker.userId,
      name: "Test User",
      avatarUrl: `/api/users/${picker.userId}/avatar/${fileId}`,
    });
  });

  it("shows who packed and QA'd each line, from its live packages and line checks (#316)", async () => {
    const [m40, m30, m20, m10] = [40, 30, 20, 10].map(minutesAgo);
    const packer = await createActor(db, ["PACKER"]);
    const qa = await createActor(db, ["QA"]);
    await db.user.update({ where: { id: qa.userId }, data: { name: "Quinn" } });
    const { order, items } = await createOrder(db, {
      status: "QA",
      lines: [
        { name: "Wool", quantity: 3, pickStatus: "PICKED" },
        { name: "Clay", pickStatus: "PICKED" },
        { name: "Yarn", pickStatus: "PICKED" },
      ],
      packages: [
        { items: [{ line: 0, quantity: 2 }] },
        { items: [{ line: 0, quantity: 1 }] },
        { items: [{ line: 2, quantity: 1 }] },
      ],
    });
    const [first, second, discarded] = await db.package.findMany({
      where: { orderId: order.id },
      orderBy: { number: "asc" },
    });
    // Box 1 by the packer, box 2 by the QA person; box 3 was discarded, so Yarn isn't packed.
    await db.packageItem.updateMany({
      where: { packageId: first?.id },
      data: { packedById: packer.userId, packedAt: m30 },
    });
    await db.packageItem.updateMany({
      where: { packageId: second?.id },
      data: { packedById: qa.userId, packedAt: m20 },
    });
    await db.packageItem.updateMany({
      where: { packageId: discarded?.id },
      data: { packedById: packer.userId },
    });
    await db.package.update({ where: { id: discarded?.id }, data: { discardedAt: new Date() } });
    // QA verified box 1 only; Clay was verified on the line, before packing.
    await db.packageItem.updateMany({
      where: { packageId: first?.id },
      data: { qaVerifiedById: qa.userId, qaVerifiedAt: m10, qaVerifiedQuantity: 2 },
    });
    await db.orderItem.update({
      where: { id: items[1]?.id },
      data: { qaVerifiedById: qa.userId, qaVerifiedAt: m40, qaVerifiedQuantity: 1 },
    });

    const view = await getOrder(db, picker, { id: order.id });

    const ref = (actor: UserActor, name: string) => ({ id: actor.userId, name, avatarUrl: null });
    expect(view.lines.map((l) => [l.name, l.packedBy, l.qaBy])).toEqual([
      [
        "Wool",
        [
          { user: ref(packer, "Test User"), at: m30, quantity: 2 },
          { user: ref(qa, "Quinn"), at: m20, quantity: 1 },
        ],
        [{ user: ref(qa, "Quinn"), at: m10, quantity: 2 }],
      ],
      ["Clay", [], [{ user: ref(qa, "Quinn"), at: m40, quantity: 1 }]],
      ["Yarn", [], []],
    ]);
  });

  it("lists every void on the order, newest first, with its undone state", async () => {
    const { order, items } = await createOrder(db, {
      status: "PICKING",
      lines: [{ name: "Wool", quantity: 3 }],
    });
    const orderItemId = items[0]?.id as string;
    const first = await voidItem(db, picker, {
      orderId: order.id,
      orderItemId,
      quantity: 1,
      reason: "Damaged",
    });
    await voidItem(db, picker, {
      orderId: order.id,
      orderItemId,
      quantity: 1,
      reason: "Out of stock",
    });
    await undoVoid(db, picker, { voidId: first.void.id });

    const view = await getOrder(db, picker, { id: order.id });

    expect(view.lines[0]?.activeQuantity).toBe(2);
    expect(view.voids.map((v) => [v.reason, v.stage, v.undoneAt !== null])).toEqual([
      ["Out of stock", "PICKING", false],
      ["Damaged", "PICKING", true],
    ]);
    expect(view.voids[0]).toMatchObject({
      lineName: "Wool",
      quantity: 1,
      voidedBy: { name: "Test User" },
      resolvedAt: null,
    });
  });

  it("returns the header, addresses, lines with active quantity and packages", async () => {
    const { order, items } = await createOrder(db, {
      status: "PACKING",
      number: "7001",
      lines: [
        { name: "Wool", quantity: 3, pickStatus: "PICKED", voids: [{ quantity: 1 }] },
        { name: "Rush Order", physical: false },
      ],
      packages: [{ items: [{ line: 0, quantity: 2 }], weightOz: 12.5, label: "ACTIVE" }],
    });

    const view = await getOrder(db, picker, { id: order.id });

    expect(view).toMatchObject({
      id: order.id,
      number: "7001",
      status: "PACKING",
      customerEmail: "customer@example.test",
      shippingAddress: { name: "Test Customer", city: "Austin", postalCode: "78701" },
      version: 1,
    });
    expect(view.lines).toEqual([
      expect.objectContaining({
        id: items[0]?.id,
        name: "Wool",
        quantity: 3,
        activeQuantity: 2,
        physical: true,
        pickStatus: "PICKED",
        pickedQuantity: 3,
      }),
      expect.objectContaining({ name: "Rush Order", activeQuantity: 1, physical: false }),
    ]);
    expect(view.packages).toEqual([
      expect.objectContaining({ number: 1, weightOz: 12.5, units: 2, liveLabel: true }),
    ]);
    expect(view.packages[0]?.boxName).toMatch(/^Box /);
    // The box's size; its outer one falls back to the inner one when the box has none (#296).
    expect(view.packages[0]).toMatchObject({
      kind: "BOX",
      dimensions: { lengthIn: 10, widthIn: 8, heightIn: 4 },
      outerDimensions: { lengthIn: 10, widthIn: 8, heightIn: 4 },
      items: [{ orderItemId: items[0]?.id, name: "Wool", quantity: 2 }],
    });
  });

  it("gives each package item its line's image and a live label's quoted price (#317)", async () => {
    const { order, items } = await createOrder(db, {
      lines: [{ name: "Wool", quantity: 2 }, { name: "Yarn" }],
      packages: [
        { items: [{ line: 0, quantity: 2 }], label: "ACTIVE" },
        { items: [{ line: 1, quantity: 1 }], label: "VOIDED" },
      ],
    });
    await db.orderItem.update({
      where: { id: items[0]?.id },
      data: { imageUrl: "https://shop.example.test/wool.jpg" },
    });
    await db.shippingLabel.updateMany({
      where: { orderId: order.id, status: "ACTIVE" },
      data: { quotedAmountCents: 845, costCents: 900, currency: "CAD" },
    });

    const view = await getOrder(db, picker, { id: order.id });

    expect(view.packages.map((p) => [p.items[0]?.imageUrl, p.labelCost])).toEqual([
      ["https://shop.example.test/wool.jpg", { amountCents: 845, currency: "CAD" }],
      [null, null],
    ]);
  });

  it("shows a label covering two boxes as live on both, priced once on its first box", async () => {
    const { order, packages } = await createOrder(db, {
      packages: [{ label: "ACTIVE" }, {}, {}],
    });
    const label = await db.shippingLabel.findFirstOrThrow({ where: { orderId: order.id } });
    await db.shippingLabel.update({
      where: { id: label.id },
      data: { quotedAmountCents: 1840, currency: "USD" },
    });
    await setBoxTracking(db, packages[0]?.id as string, "1Z1");
    await coverBoxes(db, label.id, [packages[1]?.id as string], ["1Z2"]);

    const view = await getOrder(db, picker, { id: order.id });

    expect(view.packages.map((p) => [p.number, p.liveLabel, p.labelCost])).toEqual([
      [1, true, { amountCents: 1840, currency: "USD" }],
      [2, true, null],
      [3, false, null],
    ]);
    // Each box names the label's boxes and its own tracking number.
    expect(view.packages.map((p) => [p.labelBoxes, p.trackingNumber])).toEqual([
      [[1, 2], "1Z1"],
      [[1, 2], "1Z2"],
      [[], null],
    ]);
  });

  it("returns each line's size and options, and none for stored JSON that isn't a list of them", async () => {
    const { order } = await createOrder(db, {
      lines: [
        {
          name: "Avocado Body Butter Base | 450lb Drum",
          attributes: [
            { name: "No Liftgate Confirmation", option: "Agree." },
            { name: "Add Batch Priority Pass", option: "Current Lead Time: 1 - 2 Weeks" },
          ],
        },
        { name: "Old shape", attributes: { size: "8oz" } },
        { name: "Plain" },
      ],
    });

    const lines = (await getOrder(db, picker, { id: order.id })).lines;

    expect(lines.map((l) => l.attributes)).toEqual([
      [
        { name: "No Liftgate Confirmation", option: "Agree." },
        { name: "Add Batch Priority Pass", option: "Current Lead Time: 1 - 2 Weeks" },
      ],
      [],
      [],
    ]);
  });

  it("treats a line without a product row as physical", async () => {
    const { order } = await createOrder(db, { lines: [{ noProduct: true }] });
    expect((await getOrder(db, picker, { id: order.id })).lines[0]?.physical).toBe(true);
  });

  it("computes allowed actions from the caller's roles and the live claim", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const { order } = await createOrder(db, {
      status: "PACKING",
      claimedById: packer.userId,
      claimedAt: minutesAgo(5),
    });

    expect((await getOrder(db, packer, { id: order.id })).allowedActions.sort()).toEqual(
      ["completePacking", "hold", "release"].sort(),
    );
    const otherPacker = await createActor(db, ["PACKER"]);
    expect((await getOrder(db, otherPacker, { id: order.id })).allowedActions.sort()).toEqual(
      ["hold", "takeOver"].sort(),
    );
  });

  it("names a holder who has no name yet by their email", async () => {
    const user = await db.user.update({ where: { id: picker.userId }, data: { name: "" } });
    const { order } = await createOrder(db, { claimedById: picker.userId });

    expect((await getOrder(db, picker, { id: order.id })).claim?.userName).toBe(user.email);
  });

  it("treats an expired claim as free", async () => {
    const packer = await createActor(db, ["PACKER"]);
    const { order } = await createOrder(db, {
      status: "PACKING",
      claimedById: picker.userId,
      claimedAt: minutesAgo(31),
    });

    const view = await getOrder(db, packer, { id: order.id });
    expect(view.claim).toBeNull();
    expect(view.allowedActions.sort()).toEqual(["claim", "hold"]);
  });
});

describe("listOrders", () => {
  const list = (input: Parameters<typeof listOrders>[2] = {}) => listOrders(db, picker, input);

  it("needs order.read", async () => {
    const nobody = await createActor(db, []);
    await expect(listOrders(db, nobody, {})).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("lists every status, newest first by default, with a total", async () => {
    await createOrder(db, { number: "100", orderedAt: minutesAgo(30), status: "COMPLETED" });
    await createOrder(db, { number: "101", orderedAt: minutesAgo(20), status: "CANCELLED" });
    await createOrder(db, { number: "102", orderedAt: minutesAgo(10) });

    const page = await list();
    expect(numbers(page)).toEqual(["102", "101", "100"]);
    expect(page).toMatchObject({ total: 3, page: 1, pageSize: 50 });
    expect(page.rows[1]).toMatchObject({ status: "CANCELLED", externalChange: false });
  });

  it("shows each order's zone, in every zone (SPEC-zones)", async () => {
    const freight = await db.zone.create({
      data: { name: "Freight", position: 1, stageOrder: "PICK_QA_PACK", shippingMode: "FREIGHT" },
    });
    await createOrder(db, { number: "200", orderedAt: minutesAgo(20) });
    await createOrder(db, { number: "201", orderedAt: minutesAgo(10), zoneId: freight.id });

    const page = await list();
    expect(page.rows.map((r) => [r.number, r.zone.name])).toEqual([
      ["201", "Freight"],
      ["200", "Standard"],
    ]);
    expect(page.rows[0]?.zone.id).toBe(freight.id);
  });

  it("filters by status and searches like the queues", async () => {
    await createOrder(db, { number: "51200", customerName: "Ana López", status: "QA" });
    await createOrder(db, { number: "51299", customerName: "Bruno Díaz", status: "READY" });
    await createOrder(db, { number: "40512", customerName: "Carla Ruiz", status: "QA" });

    expect(numbers(await list({ statuses: ["QA"], sort: "number", dir: "asc" }))).toEqual([
      "40512",
      "51200",
    ]);
    expect(numbers(await list({ search: "#512", sort: "number", dir: "asc" }))).toEqual([
      "51200",
      "51299",
    ]);
    const filtered = await list({ search: "lópez", statuses: ["QA", "READY"] });
    expect(numbers(filtered)).toEqual(["51200"]);
    expect(filtered.total).toBe(1);
    expect((await list({ search: "%" })).total).toBe(0);
  });

  it("sorts order numbers numerically, and by each column in either direction", async () => {
    await createOrder(db, { number: "999", customerName: "Carla", priority: 0, status: "QA" });
    await createOrder(db, { number: "1000", customerName: "ana", priority: 2 });
    await createOrder(db, { number: "1001", customerName: "Bruno", priority: 1, status: "READY" });

    expect(numbers(await list({ sort: "number", dir: "asc" }))).toEqual(["999", "1000", "1001"]);
    expect(numbers(await list({ sort: "number", dir: "desc" }))).toEqual(["1001", "1000", "999"]);
    expect(numbers(await list({ sort: "customer", dir: "asc" }))).toEqual(["1000", "1001", "999"]);
    expect(numbers(await list({ sort: "priority", dir: "desc" }))).toEqual(["1000", "1001", "999"]);
    // Workflow order, not alphabetical.
    expect(numbers(await list({ sort: "status", dir: "asc" }))).toEqual(["1000", "999", "1001"]);
  });

  it("pages by offset, keeping the total", async () => {
    for (let i = 0; i < 5; i++) {
      await createOrder(db, { number: String(200 + i), orderedAt: minutesAgo(10 - i) });
    }

    const second = await list({ sort: "number", dir: "asc", page: 2, pageSize: 2 });
    expect(numbers(second)).toEqual(["202", "203"]);
    expect(second.total).toBe(5);
    const beyond = await list({ page: 9, pageSize: 2 });
    expect(beyond.rows).toEqual([]);
    expect(beyond.total).toBe(5);
  });
});
