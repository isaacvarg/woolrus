import {
  CreateKitInput,
  type Kit as KitDto,
  type KitItem,
  type ListKitsInput,
  type SavedKit,
  SearchKitItemsInput,
  UpdateKitInput,
} from "@woolrus/contracts";
import { type Db, type DbTx, Prisma } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import { recordAudit } from "../audit";
import { AppError, notFound } from "../errors";
import { raceWinner, withIdempotency } from "../idempotency";
import { type Actor, assertCan } from "../permissions";
import { noImpact, saveImpact } from "./impact";
import { enqueueReresolve } from "./jobs";

// Kits (SPEC-kits "Model"): an Admin says what a pack is made of. The rules here are the ones
// resolution relies on (one active kit per source, no duplicates). A change that can alter what an
// order resolves to queues `kits.reresolve` in the same transaction (SPEC-kits "Re-resolution").

const itemSelect = { select: { id: true, name: true, sku: true } } as const;
const variationSelect = { select: { id: true, productId: true, name: true, sku: true } } as const;

const kitInclude = {
  sourceProduct: itemSelect,
  sourceVariation: variationSelect,
  components: {
    orderBy: { position: "asc" },
    include: { product: itemSelect, variation: variationSelect },
  },
} satisfies Prisma.KitInclude;

type KitRow = Prisma.KitGetPayload<{ include: typeof kitInclude }>;
type ItemRow = { id: string; name: string; sku: string | null };
type VariationRow = ItemRow & { productId: string };

/** The variation when there is one (it names the line), else the product. */
function toItem(product: ItemRow, variation: VariationRow | null): KitItem {
  return {
    productId: variation?.productId ?? product.id,
    variationId: variation?.id ?? null,
    name: variation?.name ?? product.name,
    sku: variation?.sku ?? product.sku,
  };
}

function sourceOf(kit: KitRow): KitItem | null {
  if (kit.sourceVariation) {
    const v = kit.sourceVariation;
    return { productId: v.productId, variationId: v.id, name: v.name, sku: v.sku };
  }
  return kit.sourceProduct ? toItem(kit.sourceProduct, null) : null;
}

export function toKitDto(kit: KitRow, openOrders: number): KitDto {
  return {
    id: kit.id,
    name: kit.name,
    source: sourceOf(kit),
    components: kit.components.map((c) => ({
      ...toItem(c.product, c.variation),
      quantity: c.quantity,
    })),
    version: kit.version,
    revision: kit.revision,
    archived: kit.archivedAt !== null,
    openOrders,
  };
}

/** Open orders with a store line on each kit's source (Settings → Kits "open orders affected"). */
async function openOrderCounts(tx: DbTx, kitIds: string[]): Promise<Map<string, number>> {
  if (kitIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<{ id: string; n: number }[]>`
    SELECT k.id, count(DISTINCT o.id)::int AS n
    FROM kits k
    JOIN order_items oi
      ON oi.woo_line_item_id IS NOT NULL
     AND (oi.product_id = k.source_product_id OR oi.variation_id = k.source_variation_id)
    JOIN orders o ON o.id = oi.order_id AND o.status NOT IN ('COMPLETED', 'CANCELLED')
    WHERE k.id = ANY(${kitIds}::uuid[])
    GROUP BY k.id`;
  return new Map(rows.map((row) => [row.id, row.n]));
}

async function withCounts(tx: DbTx, kits: KitRow[]): Promise<KitDto[]> {
  const counts = await openOrderCounts(
    tx,
    kits.map((k) => k.id),
  );
  return kits.map((kit) => toKitDto(kit, counts.get(kit.id) ?? 0));
}

async function loadKit(tx: DbTx, id: string): Promise<KitDto> {
  const kit = await tx.kit.findUnique({ where: { id }, include: kitInclude });
  if (!kit) throw notFound();
  const [dto] = await withCounts(tx, [kit]);
  return dto as KitDto;
}

/** Locks the kit's row, so two saves of one kit run one after the other. */
async function lockKit(tx: DbTx, id: string) {
  const [row] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM kits WHERE id = ${id}::uuid FOR UPDATE`;
  if (!row) throw notFound();
  return tx.kit.findUniqueOrThrow({ where: { id }, include: kitInclude });
}

const refused = (
  kind: "BAD_REQUEST" | "CONFLICT",
  key: ErrorCode,
  field: string,
  params?: Record<string, string | number>,
) => new AppError(kind, key, { [field]: key }, params ? { params } : {});

const nameTaken = () => refused("CONFLICT", "errors.kits.nameTaken", "name");
const sourceTaken = () => refused("CONFLICT", "errors.kits.sourceTaken", "source");

type Ref = { productId: string; variationId: string | null };
const keyOf = (ref: Ref) => `${ref.productId}:${ref.variationId ?? ""}`;

/** Each product exists, and each variation is one of its product's. */
async function checkItemsExist(tx: DbTx, refs: { ref: Ref; field: string }[]) {
  const productIds = [...new Set(refs.map(({ ref }) => ref.productId))];
  const variationIds = refs.flatMap(({ ref }) => (ref.variationId ? [ref.variationId] : []));
  const [products, variations] = await Promise.all([
    tx.product.findMany({ where: { id: { in: productIds } }, select: { id: true } }),
    tx.productVariation.findMany({
      where: { id: { in: variationIds } },
      select: { id: true, productId: true },
    }),
  ]);
  const known = new Set(products.map((p) => p.id));
  const parent = new Map(variations.map((v) => [v.id, v.productId]));
  for (const { ref, field } of refs) {
    const ok = ref.variationId
      ? parent.get(ref.variationId) === ref.productId
      : known.has(ref.productId);
    if (!ok) throw refused("BAD_REQUEST", "errors.kits.itemNotFound", field);
  }
}

export type KitFields = {
  name: string;
  source: Ref | null;
  components: (Ref & { quantity: number })[];
};

/**
 * The kit rules (SPEC-kits "Model", success criterion 12) the contract can't check on its own: no
 * component twice, no component that is the kit's own source, a unique active name and source.
 * `kitId` is the kit being saved, which may keep its own name and source.
 */
async function checkKit(tx: DbTx, fields: KitFields, kitId?: string) {
  const seen = new Set<string>();
  for (const [i, component] of fields.components.entries()) {
    const key = keyOf(component);
    if (fields.source && key === keyOf(fields.source)) {
      throw refused("BAD_REQUEST", "errors.kits.componentIsSource", `components.${i}`);
    }
    if (seen.has(key)) {
      throw refused("BAD_REQUEST", "errors.kits.duplicateComponent", `components.${i}`);
    }
    seen.add(key);
  }
  await checkItemsExist(tx, [
    ...(fields.source ? [{ ref: fields.source, field: "source" }] : []),
    ...fields.components.map((ref, i) => ({ ref, field: `components.${i}` })),
  ]);
  await checkActiveUnique(tx, fields, kitId);
}

/** Active kits own their name (ignoring case) and their source; the partial unique indexes agree. */
async function checkActiveUnique(
  tx: DbTx,
  { name, source }: Pick<KitFields, "name" | "source">,
  kitId?: string,
) {
  const others = { archivedAt: null, ...(kitId ? { id: { not: kitId } } : {}) };
  const sameName = await tx.kit.findFirst({
    where: { ...others, name: { equals: name, mode: "insensitive" } },
    select: { id: true },
  });
  if (sameName) throw nameTaken();
  if (!source) return;
  const sameSource = await tx.kit.findFirst({
    where: { ...others, ...sourceColumns(source) },
    select: { id: true },
  });
  if (sameSource) throw sourceTaken();
}

/** A variation source is stored as the variation alone (the CHECK allows one of the two). */
function sourceColumns(source: Ref | null) {
  return {
    sourceProductId: source && !source.variationId ? source.productId : null,
    sourceVariationId: source?.variationId ?? null,
  };
}

function componentRows(components: KitFields["components"]) {
  return components.map((c, position) => ({
    productId: c.productId,
    variationId: c.variationId,
    quantity: c.quantity,
    position,
  }));
}

/**
 * A race the checks lost lands on a unique index: the source's, a component's or the name's.
 * Returns that refusal, or `error` itself for anything else (another index, such as a duplicate
 * idempotency key, isn't a kit rule).
 */
export function uniqueRefusal(error: unknown): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    const meta = JSON.stringify(error.meta ?? {});
    if (meta.includes("kits_active_source")) return sourceTaken();
    if (meta.includes("kit_components_kit_item")) {
      return refused("BAD_REQUEST", "errors.kits.duplicateComponent", "components");
    }
    if (meta.includes("kits_active_name")) return nameTaken();
  }
  return error;
}

function uniqueTaken(error: unknown): never {
  throw uniqueRefusal(error);
}

export async function listKits(db: Db, actor: Actor, input: ListKitsInput): Promise<KitDto[]> {
  assertCan(actor, "kit.manage");
  const kits = await db.kit.findMany({
    where: input.includeArchived ? {} : { archivedAt: null },
    include: kitInclude,
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  return withCounts(db, kits);
}

export async function getKit(db: Db, actor: Actor, { id }: { id: string }): Promise<KitDto> {
  assertCan(actor, "kit.manage");
  return loadKit(db, id);
}

export async function createKit(db: Db, actor: Actor, input: CreateKitInput): Promise<SavedKit> {
  assertCan(actor, "kit.manage");
  const { idempotencyKey, ...fields } = CreateKitInput.parse(input);
  try {
    return await db.$transaction((tx) =>
      withIdempotency(tx, idempotencyKey, "kits.create", actor, async () => {
        const kit = await insertKit(tx, actor, fields);
        return { ...kit, impact: await saveImpact(tx, kit.id, new Date()) };
      }),
    );
  } catch (error) {
    const winner = await raceWinner<SavedKit>(db, idempotencyKey, "kits.create", actor);
    if (winner) return winner;
    uniqueTaken(error);
  }
}

/**
 * Checks, creates and audits one kit on `tx`, and queues its re-resolution: `kits.create` and
 * Create all suggested kits (`bulk`, recorded on the audit row) go through here.
 */
export async function insertKit(
  tx: DbTx,
  actor: Actor,
  fields: KitFields,
  { bulk = false }: { bulk?: boolean } = {},
): Promise<KitDto> {
  await checkKit(tx, fields);
  const row = await tx.kit.create({
    data: {
      name: fields.name,
      ...sourceColumns(fields.source),
      components: { create: componentRows(fields.components) },
    },
  });
  const kit = await loadKit(tx, row.id);
  await recordAudit(tx, actor, {
    entityType: "Kit",
    entityId: kit.id,
    action: "create",
    after: bulk ? { ...kit, bulk: true } : kit,
  });
  await enqueueReresolve(tx, kit.id);
  return kit;
}

const sameComponents = (a: KitFields["components"], b: KitRow["components"]) =>
  a.length === b.length &&
  a.every(
    (c, i) =>
      c.productId === b[i]?.productId &&
      c.variationId === b[i]?.variationId &&
      c.quantity === b[i]?.quantity,
  );

/**
 * Saves the name, source and components of an active kit last loaded at `expectedRevision`. Every
 * save bumps the revision, so a stale editor can't undo another Admin's rename or source. A change
 * to the components (which, how many, their order) also bumps the version, which is what lines
 * record as having built their components; a rename or a new source doesn't. New components or a
 * new source re-resolve orders; a rename alone doesn't.
 */
export async function updateKit(db: Db, actor: Actor, input: UpdateKitInput): Promise<SavedKit> {
  assertCan(actor, "kit.manage");
  const { id, expectedRevision, ...fields } = UpdateKitInput.parse(input);
  try {
    return await db.$transaction(async (tx) => {
      const existing = await lockKit(tx, id);
      if (existing.archivedAt) throw new AppError("CONFLICT", "errors.kits.archived");
      if (existing.revision !== expectedRevision)
        throw new AppError("CONFLICT", "errors.kits.stale");
      await checkKit(tx, fields, id);

      const before = await loadKit(tx, id);
      const componentsChanged = !sameComponents(fields.components, existing.components);
      const source = sourceColumns(fields.source);
      const sourceChanged =
        source.sourceProductId !== existing.sourceProductId ||
        source.sourceVariationId !== existing.sourceVariationId;
      if (componentsChanged) await tx.kitComponent.deleteMany({ where: { kitId: id } });
      await tx.kit.update({
        where: { id },
        data: {
          name: fields.name,
          ...source,
          revision: { increment: 1 },
          ...(componentsChanged && {
            version: { increment: 1 },
            components: { create: componentRows(fields.components) },
          }),
        },
      });
      const after = await loadKit(tx, id);
      await recordAudit(tx, actor, {
        entityType: "Kit",
        entityId: id,
        action: "update",
        before,
        after,
      });
      if (!componentsChanged && !sourceChanged) return { ...after, impact: noImpact };
      await enqueueReresolve(tx, id);
      return { ...after, impact: await saveImpact(tx, id, new Date()) };
    });
  } catch (error) {
    uniqueTaken(error);
  }
}

/** Never deleted: an archived kit stops resolving and frees its name and source. */
export async function archiveKit(db: Db, actor: Actor, { id }: { id: string }): Promise<SavedKit> {
  assertCan(actor, "kit.manage");
  return db.$transaction(async (tx) => {
    const existing = await lockKit(tx, id);
    if (existing.archivedAt) return { ...(await loadKit(tx, id)), impact: noImpact };
    await tx.kit.update({
      where: { id },
      data: { archivedAt: new Date(), revision: { increment: 1 } },
    });
    const kit = await loadKit(tx, id);
    await recordAudit(tx, actor, { entityType: "Kit", entityId: id, action: "archive" });
    await enqueueReresolve(tx, id);
    return { ...kit, impact: await saveImpact(tx, id, new Date()) };
  });
}

/** Refused while another active kit has taken the name or the source. */
export async function restoreKit(db: Db, actor: Actor, { id }: { id: string }): Promise<SavedKit> {
  assertCan(actor, "kit.manage");
  try {
    return await db.$transaction(async (tx) => {
      const existing = await lockKit(tx, id);
      if (!existing.archivedAt) return { ...(await loadKit(tx, id)), impact: noImpact };
      const source = sourceOf(existing);
      await checkActiveUnique(tx, { name: existing.name, source }, id);
      await tx.kit.update({
        where: { id },
        data: { archivedAt: null, revision: { increment: 1 } },
      });
      const kit = await loadKit(tx, id);
      await recordAudit(tx, actor, { entityType: "Kit", entityId: id, action: "restore" });
      await enqueueReresolve(tx, id);
      return { ...kit, impact: await saveImpact(tx, id, new Date()) };
    });
  } catch (error) {
    uniqueTaken(error);
  }
}

const ITEM_PICKS = 20;

/** Products and variations whose name or SKU contains the text, for the editor's pickers. */
export async function searchKitItems(
  db: Db,
  actor: Actor,
  input: SearchKitItemsInput,
): Promise<KitItem[]> {
  assertCan(actor, "kit.manage");
  const { search } = SearchKitItemsInput.parse(input);
  if (!search) return [];
  const matches = {
    OR: [
      { name: { contains: search, mode: "insensitive" as const } },
      { sku: { contains: search, mode: "insensitive" as const } },
    ],
  };
  const [products, variations] = await Promise.all([
    db.product.findMany({
      where: matches,
      select: { id: true, name: true, sku: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: ITEM_PICKS,
    }),
    db.productVariation.findMany({
      where: matches,
      select: { id: true, productId: true, name: true, sku: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: ITEM_PICKS,
    }),
  ]);
  return [
    ...products.map((p) => toItem(p, null)),
    ...variations.map((v) => toItem({ id: v.productId, name: v.name, sku: v.sku }, v)),
  ]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, ITEM_PICKS);
}
