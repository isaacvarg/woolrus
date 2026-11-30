import type { CreateFreightCarrierInput } from "@woolrus/contracts";
import { renderFreightNote } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import { DDS_FREIGHT, seedFreightCarriers } from "@woolrus/db/seed-freight";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import type { UserActor } from "../permissions";
import {
  archiveFreightCarrier,
  bookableFreightCarrier,
  createFreightCarrier,
  listFreightCarriers,
  updateFreightCarrier,
} from "./carriers";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(() => resetDb(db));

let keys = 0;
const estes = (overrides: Partial<CreateFreightCarrierInput> = {}): CreateFreightCarrierInput => {
  keys += 1;
  return {
    idempotencyKey: `carrier-key-${String(keys).padStart(4, "0")}`,
    name: "Estes",
    trackingUrl: "https://www.estes-express.com/track?pro={bol}",
    astProvider: "estes",
    noteTemplate: "Hi {customer_first_name}, {carrier} BOL {bol}.",
    ...overrides,
  };
};

const audits = async (entityId: string) =>
  db.auditEvent.findMany({
    where: { entityType: "FreightCarrier", entityId },
    orderBy: { at: "asc" },
  });

describe("freight carriers", () => {
  let admin: UserActor;
  beforeEach(async () => {
    admin = await createActor(db, ["ADMIN"]);
  });

  it("creates a carrier, audited", async () => {
    const carrier = await createFreightCarrier(db, admin, estes());
    expect(carrier).toEqual({
      id: expect.any(String),
      name: "Estes",
      trackingUrl: "https://www.estes-express.com/track?pro={bol}",
      astProvider: "estes",
      noteTemplate: "Hi {customer_first_name}, {carrier} BOL {bol}.",
      archived: false,
    });
    const [audit] = await audits(carrier.id);
    expect(audit).toMatchObject({ action: "create", actorId: admin.userId, after: carrier });
  });

  it("replays a create with the same idempotency key", async () => {
    const input = estes();
    const first = await createFreightCarrier(db, admin, input);
    expect(await createFreightCarrier(db, admin, input)).toEqual(first);
    expect(await db.freightCarrier.count()).toBe(1);
  });

  it("keeps optional fields empty", async () => {
    const carrier = await createFreightCarrier(db, admin, {
      idempotencyKey: "carrier-key-bare",
      name: "Local pickup",
    });
    expect(carrier).toMatchObject({ trackingUrl: null, astProvider: null, noteTemplate: null });
  });

  it("refuses a template with an unknown placeholder on create and on edit", async () => {
    await expect(
      createFreightCarrier(db, admin, estes({ noteTemplate: "Hi {first_name}" })),
    ).rejects.toMatchObject({
      kind: "BAD_REQUEST",
      messageKey: "errors.freight.unknownPlaceholder",
      fields: { noteTemplate: "errors.freight.unknownPlaceholder" },
      params: { placeholder: "{first_name}" },
    });
    expect(await db.freightCarrier.count()).toBe(0);

    const carrier = await createFreightCarrier(db, admin, estes());
    await expect(
      updateFreightCarrier(db, admin, { id: carrier.id, noteTemplate: "{bol} {BOL}" }),
    ).rejects.toMatchObject({ messageKey: "errors.freight.unknownPlaceholder" });
    expect(
      (await db.freightCarrier.findUniqueOrThrow({ where: { id: carrier.id } })).noteTemplate,
    ).toBe(carrier.noteTemplate);
  });

  it("keeps names unique among unarchived carriers, ignoring case", async () => {
    const first = await createFreightCarrier(db, admin, estes());
    await expect(createFreightCarrier(db, admin, estes({ name: "ESTES" }))).rejects.toMatchObject({
      kind: "CONFLICT",
      messageKey: "errors.freight.carrierNameTaken",
    });
    const other = await createFreightCarrier(db, admin, estes({ name: "Saia" }));
    await expect(
      updateFreightCarrier(db, admin, { id: other.id, name: "estes" }),
    ).rejects.toMatchObject({ messageKey: "errors.freight.carrierNameTaken" });
    // Archiving frees the name.
    await archiveFreightCarrier(db, admin, { id: first.id });
    expect((await createFreightCarrier(db, admin, estes())).name).toBe("Estes");
  });

  it("backs the name rule with the partial unique index", async () => {
    await createFreightCarrier(db, admin, estes());
    await expect(db.freightCarrier.create({ data: { name: "estes" } })).rejects.toThrow();
  });

  it("edits a carrier, clearing fields with null, audited with before and after", async () => {
    const carrier = await createFreightCarrier(db, admin, estes());
    const updated = await updateFreightCarrier(db, admin, {
      id: carrier.id,
      name: "Estes Express",
      trackingUrl: null,
      noteTemplate: "{customer_name}: {bol}",
    });
    expect(updated).toEqual({
      ...carrier,
      name: "Estes Express",
      trackingUrl: null,
      noteTemplate: "{customer_name}: {bol}",
    });
    const audit = (await audits(carrier.id)).at(-1);
    expect(audit).toMatchObject({ action: "update", before: carrier, after: updated });
  });

  it("doesn't audit an edit that changes nothing", async () => {
    const carrier = await createFreightCarrier(db, admin, estes());
    await updateFreightCarrier(db, admin, { id: carrier.id, name: "Estes" });
    expect((await audits(carrier.id)).map((a) => a.action)).toEqual(["create"]);
  });

  it("archives a carrier once, audited, and refuses edits to it", async () => {
    const carrier = await createFreightCarrier(db, admin, estes());
    const archived = await archiveFreightCarrier(db, admin, { id: carrier.id });
    expect(archived.archived).toBe(true);
    expect((await archiveFreightCarrier(db, admin, { id: carrier.id })).archived).toBe(true);
    expect((await audits(carrier.id)).map((a) => a.action)).toEqual(["create", "archive"]);
    await expect(
      updateFreightCarrier(db, admin, { id: carrier.id, name: "X" }),
    ).rejects.toMatchObject({ kind: "CONFLICT", messageKey: "errors.freight.carrierArchived" });
  });

  it("can't choose an archived carrier for a new booking", async () => {
    const carrier = await createFreightCarrier(db, admin, estes());
    expect((await bookableFreightCarrier(db, carrier.id)).id).toBe(carrier.id);
    await archiveFreightCarrier(db, admin, { id: carrier.id });
    await expect(bookableFreightCarrier(db, carrier.id)).rejects.toMatchObject({
      kind: "BAD_REQUEST",
      messageKey: "errors.freight.carrierArchived",
    });
    await expect(bookableFreightCarrier(db, crypto.randomUUID())).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it("lists unarchived carriers by name, and archived ones last on request", async () => {
    const saia = await createFreightCarrier(db, admin, estes({ name: "Saia" }));
    await createFreightCarrier(db, admin, estes({ name: "ABF" }));
    const old = await createFreightCarrier(db, admin, estes({ name: "Aaa Old" }));
    await archiveFreightCarrier(db, admin, { id: old.id });

    expect(
      (await listFreightCarriers(db, admin, { includeArchived: false })).map((c) => c.name),
    ).toEqual(["ABF", "Saia"]);
    expect(
      (await listFreightCarriers(db, admin, { includeArchived: true })).map((c) => c.name),
    ).toEqual(["ABF", "Saia", "Aaa Old"]);
    expect(saia.archived).toBe(false);
  });

  it("lets a Scheduler list unarchived carriers, and nothing else", async () => {
    const scheduler = await createActor(db, ["SCHEDULER"]);
    const carrier = await createFreightCarrier(db, admin, estes());
    expect(await listFreightCarriers(db, scheduler, { includeArchived: false })).toHaveLength(1);

    const forbidden = { kind: "FORBIDDEN" };
    await expect(
      listFreightCarriers(db, scheduler, { includeArchived: true }),
    ).rejects.toMatchObject(forbidden);
    await expect(createFreightCarrier(db, scheduler, estes({ name: "X" }))).rejects.toMatchObject(
      forbidden,
    );
    await expect(
      updateFreightCarrier(db, scheduler, { id: carrier.id, name: "X" }),
    ).rejects.toMatchObject(forbidden);
    await expect(archiveFreightCarrier(db, scheduler, { id: carrier.id })).rejects.toMatchObject(
      forbidden,
    );
  });

  it("forbids every carrier procedure to roles without freight permissions", async () => {
    const carrier = await createFreightCarrier(db, admin, estes());
    for (const roles of [["QA"], ["PACKER"], ["SHIPPER"], ["REPORTS"]] as const) {
      const other = await createActor(db, roles);
      const forbidden = { kind: "FORBIDDEN" };
      await expect(
        listFreightCarriers(db, other, { includeArchived: false }),
      ).rejects.toMatchObject(forbidden);
      await expect(createFreightCarrier(db, other, estes({ name: "X" }))).rejects.toMatchObject(
        forbidden,
      );
      await expect(
        updateFreightCarrier(db, other, { id: carrier.id, name: "X" }),
      ).rejects.toMatchObject(forbidden);
      await expect(archiveFreightCarrier(db, other, { id: carrier.id })).rejects.toMatchObject(
        forbidden,
      );
    }
  });
});

describe("the DDS Freight seed", () => {
  // The message the warehouse sends today, as it must reach the customer.
  const ddsMessage = `Good afternoon,
IMPORTANT – PLEASE READ ENTIRELY PRIOR TO RECEIVING
Your order has shipped via DDS Freight – you must be present to accept the delivery. Please call 562-698-3162 for detailed tracking.
A Bill of Lading (BOL) is a legal binding document. Do not sign until you have inspected your delivery for damage/missing items/compromised security tape. Be sure to note any discrepancies on BOL before signing. Take pictures, keep damaged product for inspection and notify us immediately at hello@essentialsbycatalina.com.
Should you discover damage/missing items after signing the BOL, there is no recourse, and Essentials by Catalina / MAKI Creations shall not be held responsible.
Thank you for your business!`;

  it("seeds DDS Freight whose template renders the DDS message exactly", async () => {
    expect(await seedFreightCarriers(db, { production: false })).toBe(true);
    const admin = await createActor(db, ["ADMIN"]);
    const [dds] = await listFreightCarriers(db, admin, { includeArchived: false });
    expect(dds?.name).toBe("DDS Freight");
    const rendered = renderFreightNote(dds?.noteTemplate ?? "", {
      customer_first_name: "Maria",
      bol: "BOL-1",
      carrier: "DDS Freight",
    });
    expect(rendered).toBe(ddsMessage);
  });

  it("dev: always makes sure an unarchived DDS exists, once", async () => {
    await seedFreightCarriers(db, { production: false });
    expect(await seedFreightCarriers(db, { production: false })).toBe(false);
    await db.freightCarrier.updateMany({ data: { archivedAt: new Date() } });
    expect(await seedFreightCarriers(db, { production: false })).toBe(true);
    expect(await db.freightCarrier.count({ where: { archivedAt: null } })).toBe(1);
  });

  it("production: adds DDS only when no carrier exists", async () => {
    await db.freightCarrier.create({ data: { name: "Estes" } });
    expect(await seedFreightCarriers(db, { production: true })).toBe(false);
    expect(await db.freightCarrier.count({ where: { name: DDS_FREIGHT.name } })).toBe(0);

    await db.freightCarrier.deleteMany();
    expect(await seedFreightCarriers(db, { production: true })).toBe(true);
    expect(await seedFreightCarriers(db, { production: true })).toBe(false);
    expect(await db.freightCarrier.count()).toBe(1);
  });
});
