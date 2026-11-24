import {
  type CreateFreightCarrierInput,
  type FreightCarrier as FreightCarrierDto,
  type UpdateFreightCarrierInput,
  unknownPlaceholders,
} from "@woolrus/contracts";
import { type Db, type DbTx, type FreightCarrier, Prisma } from "@woolrus/db";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";

export function toFreightCarrierDto(carrier: FreightCarrier): FreightCarrierDto {
  return {
    id: carrier.id,
    name: carrier.name,
    trackingUrl: carrier.trackingUrl,
    astProvider: carrier.astProvider,
    noteTemplate: carrier.noteTemplate,
    archived: carrier.archivedAt !== null,
  };
}

const nameTaken = () =>
  new AppError("CONFLICT", "errors.freight.carrierNameTaken", {
    name: "errors.freight.carrierNameTaken",
  });

const archived = () => new AppError("CONFLICT", "errors.freight.carrierArchived");

/** Names are unique among unarchived carriers ignoring case; the partial unique index backs it. */
async function checkName(tx: DbTx, name: string, carrierId?: string) {
  const other = await tx.freightCarrier.findFirst({
    where: {
      name: { equals: name, mode: "insensitive" },
      archivedAt: null,
      ...(carrierId ? { id: { not: carrierId } } : {}),
    },
    select: { id: true },
  });
  if (other) throw nameTaken();
}

/** A template may only use the known placeholders: a typo would otherwise reach the customer. */
function checkTemplate(template: string | null | undefined) {
  const [unknown] = template ? unknownPlaceholders(template) : [];
  if (unknown === undefined) return;
  throw new AppError(
    "BAD_REQUEST",
    "errors.freight.unknownPlaceholder",
    { noteTemplate: "errors.freight.unknownPlaceholder" },
    { params: { placeholder: `{${unknown}}` } },
  );
}

/** A race the name check lost lands on the partial unique index. */
function uniqueTaken(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    throw nameTaken();
  }
  throw error;
}

/**
 * Unarchived carriers serve booking (`freight.book`); the archived ones are only for the Admin's
 * list (`freight.manage`).
 */
export async function listFreightCarriers(
  db: DbTx,
  actor: Actor,
  { includeArchived }: { includeArchived: boolean },
): Promise<FreightCarrierDto[]> {
  assertCan(actor, includeArchived ? "freight.manage" : "freight.book");
  const carriers = await db.freightCarrier.findMany({
    where: includeArchived ? {} : { archivedAt: null },
    orderBy: [{ archivedAt: { sort: "desc", nulls: "first" } }, { name: "asc" }, { id: "asc" }],
  });
  return carriers.map(toFreightCarrierDto);
}

/**
 * The carrier a new booking may use: it exists and isn't archived. Archived carriers stay on the
 * bookings that already have them.
 */
export async function bookableFreightCarrier(tx: DbTx, id: string): Promise<FreightCarrier> {
  const carrier = await tx.freightCarrier.findUnique({ where: { id } });
  if (!carrier) throw notFound();
  if (carrier.archivedAt) {
    throw new AppError("BAD_REQUEST", "errors.freight.carrierArchived", {
      carrierId: "errors.freight.carrierArchived",
    });
  }
  return carrier;
}

export async function createFreightCarrier(
  db: Db,
  actor: Actor,
  input: CreateFreightCarrierInput,
): Promise<FreightCarrierDto> {
  assertCan(actor, "freight.manage");
  const { idempotencyKey, name, trackingUrl, astProvider, noteTemplate } = input;
  checkTemplate(noteTemplate);
  try {
    return await db.$transaction((tx) =>
      withIdempotency(tx, idempotencyKey, "freightCarriers.create", actor, async () => {
        await checkName(tx, name);
        const carrier = toFreightCarrierDto(
          await tx.freightCarrier.create({
            data: {
              name,
              trackingUrl: trackingUrl ?? null,
              astProvider: astProvider ?? null,
              noteTemplate: noteTemplate ?? null,
            },
          }),
        );
        await recordAudit(tx, actor, {
          entityType: "FreightCarrier",
          entityId: carrier.id,
          action: "create",
          after: carrier,
        });
        return carrier;
      }),
    );
  } catch (error) {
    uniqueTaken(error);
  }
}

export async function updateFreightCarrier(
  db: Db,
  actor: Actor,
  { id, ...changes }: UpdateFreightCarrierInput,
): Promise<FreightCarrierDto> {
  assertCan(actor, "freight.manage");
  checkTemplate(changes.noteTemplate);
  try {
    return await db.$transaction(async (tx) => {
      const carrier = await tx.freightCarrier.findUnique({ where: { id } });
      if (!carrier) throw notFound();
      if (carrier.archivedAt) throw archived();
      if (changes.name !== undefined) await checkName(tx, changes.name, id);

      const data = Object.fromEntries(
        Object.entries(changes).filter(([, value]) => value !== undefined),
      ) as Prisma.FreightCarrierUpdateInput;
      const before = toFreightCarrierDto(carrier);
      const after = toFreightCarrierDto(await tx.freightCarrier.update({ where: { id }, data }));
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await recordAudit(tx, actor, {
          entityType: "FreightCarrier",
          entityId: id,
          action: "update",
          before,
          after,
        });
      }
      return after;
    });
  } catch (error) {
    uniqueTaken(error);
  }
}

/** Carriers are never deleted. An archived one stays on its bookings and frees its name. */
export async function archiveFreightCarrier(
  db: Db,
  actor: Actor,
  { id }: { id: string },
): Promise<FreightCarrierDto> {
  assertCan(actor, "freight.manage");
  return db.$transaction(async (tx) => {
    const carrier = await tx.freightCarrier.findUnique({ where: { id } });
    if (!carrier) throw notFound();
    if (carrier.archivedAt) return toFreightCarrierDto(carrier);
    const after = toFreightCarrierDto(
      await tx.freightCarrier.update({ where: { id }, data: { archivedAt: new Date() } }),
    );
    await recordAudit(tx, actor, {
      entityType: "FreightCarrier",
      entityId: id,
      action: "archive",
      before: toFreightCarrierDto(carrier),
      after,
    });
    return after;
  });
}
