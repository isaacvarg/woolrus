import {
  type AddPackageBoxInput,
  type AddPackageInput,
  type AddPalletInput,
  MAX_PACKAGE_WEIGHT_OZ,
  MAX_PACKAGES_PER_ORDER,
  type PackageIdInput,
  type PackResult,
  type PackUnitsInput,
  type ScanIntoPackageInput,
  type SetPackageBoxInput,
  type SetWeightInput,
} from "@woolrus/contracts";
import type { Db, DbTx, PackageKind, Prisma } from "@woolrus/db";
import { scanMisses } from "../activity/record-scan-miss";
import { type ActionVerb, recordAudit } from "../audit";
import { dropRateSetsOf } from "../carriers/rate-sets";
import { AppError, notFound } from "../errors";
import { requoteFreight } from "../freight/booking";
import { palletsChanged } from "../freight/paperwork";
import { storedResult, withIdempotency } from "../idempotency";
import { lotsAfterPacking, lotsAfterUnpacking } from "../lumexia/lot-store";
import { type Actor, assertCan, can } from "../permissions";
import { normalizeCode } from "../picking/codes";
import { matchingLines, notOnOrder } from "../picking/scan";
import { activeQuantity, isWorkLine, type LineRow, lineInclude } from "../picking/service";
import { toNumber } from "../units";
import { claimExpiryMinutes, holdsClaim, isClaimLive, touchClaim } from "../workflow/claims";
import { isFloorLine } from "../workflow/floor-lines";
import { isFreight, orderFlow } from "../workflow/flow";
import { type LockedOrder, lockUnit } from "../workflow/lock";
import { notifyOrdersChanged } from "../workflow/notify";
import { loadCheckSettings } from "./check-inputs";
import {
  type PackageRow,
  type PackOptions,
  packageInclude,
  packResult,
  productKey,
} from "./queries";

// Package operations (SPEC-packing "Package rules"). Only the claim holder writes an order's
// packages, and the order row lock orders those writes against transitions. So, like pick writes,
// they don't bump Order.version: a burst of optimistic taps would otherwise make the packer's own
// completePack fail as stale.

/**
 * The order whose packages are written, locked: the order alone, or the lead of its combined order,
 * which owns the group's packages (SPEC-combined-orders "Packing"). `orderIds` are the orders whose
 * items may go into them, the lead first, then by order date.
 */
export type PackingOrder = LockedOrder & { orderIds: string[] };

/**
 * Locks the order (with every member of its combined order) and checks it is in Packing under the
 * actor's live claim. Answers the order that owns the packages. Run inside a transaction.
 */
export async function lockForPacking(
  tx: DbTx,
  actor: Actor,
  orderId: string,
  now: Date,
): Promise<PackingOrder> {
  // Settings before the order lock: the lock order workflow uses everywhere.
  const expiry = await claimExpiryMinutes(tx);
  const { order, members, group } = await lockUnit(tx, orderId);
  if (order.status !== "PACKING") throw new AppError("CONFLICT", "errors.packing.notPacking");
  if (!isClaimLive(order, expiry, now) || !holdsClaim(actor, order.claimedById)) {
    throw new AppError("CONFLICT", "errors.workflow.claimRequired");
  }
  // Members move and are claimed together, so the lead's row says what the asked-for one does.
  const lead = (group && members.find((m) => m.id === group.leadOrderId)) || order;
  return { ...lead, orderIds: members.map((m) => m.id) };
}

/** What an audit event records about a package: its order, box, weight and units per line. */
const snapshot = (pkg: PackageRow) => ({
  orderId: pkg.orderId,
  number: pkg.number,
  kind: pkg.kind,
  boxId: pkg.boxId,
  lengthIn: toNumber(pkg.lengthIn),
  widthIn: toNumber(pkg.widthIn),
  heightIn: toNumber(pkg.heightIn),
  weightOz: toNumber(pkg.weightOz),
  overrideReason: pkg.weightOverrideReason,
  weightStale: pkg.weightStale,
  boxScanned: pkg.boxScanned,
  items: pkg.items.map((it) => ({ orderItemId: it.orderItemId, quantity: it.quantity })),
});

const reload = (tx: DbTx, packageId: string) =>
  tx.package.findUniqueOrThrow({ where: { id: packageId }, include: packageInclude });

/**
 * The box a package is given: its columns, and the max weight that box allows. A barcode is
 * resolved here, never by the client, so only a real scan sets `boxScanned` (SPEC-packing A1).
 */
async function boxColumns(tx: DbTx, box: AddPackageBoxInput) {
  if ("boxId" in box || "barcode" in box) {
    // Held to commit, so an archive can't land between this read and the package write.
    const [locked] =
      "boxId" in box
        ? await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM boxes WHERE id = ${box.boxId}::uuid FOR SHARE`
        : await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM boxes WHERE barcode = ${normalizeCode(box.barcode)} FOR SHARE`;
    const found = locked && (await tx.box.findUnique({ where: { id: locked.id } }));
    if (!found) throw notFound();
    if (found.archivedAt) throw new AppError("CONFLICT", "errors.packing.boxArchived");
    return {
      columns: {
        boxId: found.id,
        lengthIn: null,
        widthIn: null,
        heightIn: null,
        boxScanned: "barcode" in box,
      },
      maxWeightOz: toNumber(found.maxWeightOz),
    };
  }
  // Custom dimensions are outer dimensions and have no max weight.
  const { lengthIn, widthIn, heightIn } = box;
  return {
    columns: { boxId: null, lengthIn, widthIn, heightIn, boxScanned: false },
    maxWeightOz: null,
  };
}

/** Loads a package and locks its order for packing; the package must belong to that order. */
export async function lockPackage(tx: DbTx, actor: Actor, packageId: string, now: Date) {
  const ref = await tx.package.findUnique({ where: { id: packageId }, select: { orderId: true } });
  if (!ref) throw notFound();
  const order = await lockForPacking(tx, actor, ref.orderId, now);
  // Read after the lock, so a concurrent delete or renumber can't slip in between.
  const pkg = await tx.package.findUnique({ where: { id: packageId }, include: packageInclude });
  if (!pkg || pkg.discardedAt) throw notFound();
  return { order, pkg };
}

/**
 * Rates fetched for the package no longer fit it: they go, with those of every rate set it is in
 * (SPEC-shipment-plans "Quoting"), and a package or set that had some says it's `STALE`, so QA sees
 * Refresh rates (SPEC-carriers "Rate fetch").
 */
async function dropRates(tx: DbTx, packageId: string) {
  const inSet = { packages: { some: { packageId } } };
  await tx.shippingRate.deleteMany({ where: { rateSet: inSet } });
  await tx.rateSet.updateMany({
    where: { ...inSet, ratesStatus: { not: "NONE" } },
    data: { ratesStatus: "STALE" },
  });
  await tx.package.updateMany({
    where: { id: packageId, ratesStatus: { not: "NONE" } },
    data: { ratesStatus: "STALE" },
  });
}

/**
 * The package's contents or box changed: rates were fetched for the old one, and a weight read
 * before the change is kept but flagged to re-weigh or confirm (SPEC-packing decision 5). QA
 * verified the old contents, so a contents change clears it; a box change doesn't. Labels are
 * never touched.
 */
export async function invalidate(tx: DbTx, packageId: string, contentsChanged: boolean) {
  await dropRates(tx, packageId);
  await tx.package.updateMany({
    where: { id: packageId, weightOz: { not: null } },
    data: { weightStale: true },
  });
  if (contentsChanged) {
    await tx.packageItem.updateMany({
      where: { packageId },
      data: { qaVerifiedQuantity: 0, qaVerifiedAt: null, qaVerifiedById: null },
    });
  }
}

/**
 * What every package write ends with: one audit event with the package before (when it existed)
 * and after (unless it was deleted), the claim refresh and the order_changed notify.
 */
async function finish(
  tx: DbTx,
  actor: Actor,
  order: PackingOrder,
  op: ActionVerb<"package">,
  {
    packageId,
    before,
    deleted = false,
  }: { packageId: string; before?: PackageRow; deleted?: boolean; discarded?: boolean },
  now: Date,
): Promise<PackResult> {
  // A pallet added or removed changes every placard's "of N"; a new size or weight changes its own.
  // Either way a booked freight order needs a new quote (SPEC-freight "Re-quote").
  if (op === "add" || op === "delete") await palletsChanged(tx, { orderId: order.id });
  if (op === "setBox" || op === "setWeight")
    await palletsChanged(tx, { orderId: order.id, packageId });
  if (op === "add" || op === "delete" || op === "setBox" || op === "setWeight") {
    await requoteFreight(tx, actor, order.id);
  }
  const after = deleted ? undefined : await reload(tx, packageId);
  // A rate fetch still running was asked for the packages as they were: it now writes nothing.
  await tx.order.update({ where: { id: order.id }, data: { rateGeneration: { increment: 1 } } });
  await recordAudit(tx, actor, {
    entityType: "Package",
    entityId: packageId,
    orderId: order.id,
    action: `package.${op}`,
    before: before && snapshot(before),
    after: after && snapshot(after),
    at: now,
  });
  await touchClaim(tx, actor, order.id, { now });
  await notifyOrdersChanged(
    tx,
    order.orderIds.map((id) => ({ id, status: order.status })),
  );
  return packResult(tx, order.id);
}

const invalid = (field: string, key: "errors.field.tooBig" | "errors.field.tooSmall") =>
  new AppError("BAD_REQUEST", "errors.validation", { [field]: key });

/**
 * Freight zones pack pallets and carrier-label zones boxes (SPEC-zones "Pallets"): the other kind
 * is refused here, whatever the screen offered.
 */
async function assertKindAllowed(tx: DbTx, orderId: string, kind: PackageKind) {
  const freight = isFreight(await orderFlow(tx, orderId));
  if (freight !== (kind === "PALLET"))
    throw new AppError("CONFLICT", "errors.packing.kindNotAllowed");
}

type NewPackage = Omit<Prisma.PackageUncheckedCreateInput, "orderId" | "number">;

/**
 * Adds a package after the last one, its columns resolved inside the lock. Idempotent on the key:
 * a replay is answered before the checks, which may no longer pass (the order moved on), but only
 * for the order the key was used for: another order's pack data isn't this key's to read.
 */
async function addAfterLast(
  db: Db,
  actor: Actor,
  {
    orderId,
    idempotencyKey,
    kind,
    columns,
  }: {
    orderId: string;
    idempotencyKey: string;
    kind: PackageKind;
    columns: (tx: DbTx) => Promise<NewPackage>;
  },
  now: Date,
): Promise<PackResult> {
  return db.$transaction(async (tx) => {
    const replay = await storedResult<{ id: string; orderId: string }>(
      tx,
      idempotencyKey,
      "packing.addPackage",
      actor,
    );
    if (replay) {
      if (replay.orderId !== orderId) throw new AppError("CONFLICT", "errors.conflict");
      return packResult(tx, orderId);
    }
    // A member's id adds to its combined order's packages, which the lead owns.
    const order = await lockForPacking(tx, actor, orderId, now);
    await assertKindAllowed(tx, order.id, kind);
    const data = await columns(tx);
    const created = await withIdempotency(
      tx,
      idempotencyKey,
      "packing.addPackage",
      actor,
      async () => {
        // Discarded packages keep their numbers, so the next one is numbered after them too.
        const owner = order.id;
        const { _max } = await tx.package.aggregate({
          where: { orderId: owner },
          _max: { number: true },
        });
        const live = await tx.package.count({ where: { orderId: owner, discardedAt: null } });
        if (live >= MAX_PACKAGES_PER_ORDER) {
          throw new AppError("CONFLICT", "errors.packing.tooManyPackages", undefined, {
            params: { max: MAX_PACKAGES_PER_ORDER },
          });
        }
        const pkg = await tx.package.create({
          data: { orderId: owner, number: (_max.number ?? 0) + 1, ...data },
        });
        return { id: pkg.id, orderId };
      },
    );
    return finish(tx, actor, order, "add", { packageId: created.id }, now);
  });
}

/** Adds a box package after the last one, in a carrier-label zone. Idempotent on the key. */
export async function addPackage(
  db: Db,
  actor: Actor,
  { orderId, box, idempotencyKey }: AddPackageInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return addAfterLast(
    db,
    actor,
    {
      orderId,
      idempotencyKey,
      kind: "BOX",
      columns: async (tx) => (await boxColumns(tx, box)).columns,
    },
    now,
  );
}

/**
 * Adds a pallet after the last package, in a freight zone, with the dimensions and weight the
 * packer typed (SPEC-zones "Pallets"). Idempotent on the key.
 */
export async function addPallet(
  db: Db,
  actor: Actor,
  { orderId, lengthIn, widthIn, heightIn, weightOz, idempotencyKey }: AddPalletInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return addAfterLast(
    db,
    actor,
    {
      orderId,
      idempotencyKey,
      kind: "PALLET",
      columns: async () => ({ kind: "PALLET", lengthIn, widthIn, heightIn, weightOz }),
    },
    now,
  );
}

/**
 * Replaces a package's box or custom dimensions. A reason for a weight above the old box's max
 * goes when the new box takes the weight without one.
 */
export async function setPackageBox(
  db: Db,
  actor: Actor,
  { packageId, box }: SetPackageBoxInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return db.$transaction(async (tx) => {
    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    // A pallet's size can be retyped, but it never takes a box.
    if (pkg.kind === "PALLET" && "boxId" in box) {
      throw new AppError("CONFLICT", "errors.packing.kindNotAllowed");
    }
    const { columns, maxWeightOz } = await boxColumns(tx, box);
    // Decimals from the row against plain numbers from the request.
    const same = (a: unknown, b: unknown) =>
      (a == null ? null : Number(a)) === (b == null ? null : Number(b));
    // The same box again changes nothing, so it deletes no rates and flags no weight.
    if (
      pkg.boxId === columns.boxId &&
      same(pkg.lengthIn, columns.lengthIn) &&
      same(pkg.widthIn, columns.widthIn) &&
      same(pkg.heightIn, columns.heightIn)
    ) {
      return packResult(tx, order.id);
    }
    const weightOz = toNumber(pkg.weightOz);
    const withinMax = weightOz === null || maxWeightOz === null || weightOz <= maxWeightOz;
    await tx.package.update({
      where: { id: packageId },
      data: { ...columns, ...(withinMax ? { weightOverrideReason: null } : {}) },
    });
    await invalidate(tx, packageId, false);
    return finish(tx, actor, order, "setBox", { packageId, before: pkg }, now);
  });
}

/**
 * Deletes a package; its units return to Unassigned and later packages renumber so numbers stay
 * 1…n. A package with a live label can't go. After a repack its labels are all voided or written
 * off: it is then discarded instead (kept for the label history, out of every gate and screen),
 * and numbers aren't reused.
 */
export async function deletePackage(
  db: Db,
  actor: Actor,
  { packageId }: PackageIdInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return db.$transaction(async (tx) => {
    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    // Through the label's link rows, so a box a multi-box label covers counts too.
    const links = await tx.shippingLabelPackage.findMany({
      where: { packageId },
      select: { live: true },
    });
    if (links.some((l) => l.live)) {
      throw new AppError("CONFLICT", "errors.packing.packageHasLabels");
    }
    if (links.length > 0) {
      await tx.packageItem.deleteMany({ where: { packageId } });
      await tx.package.update({
        where: { id: packageId },
        data: { discardedAt: now, weightStale: false },
      });
      return finish(tx, actor, order, "delete", { packageId, before: pkg, discarded: true }, now);
    }
    // A discarded package holds its number, so renumbering would collide with it.
    const renumber =
      (await tx.package.count({ where: { orderId: order.id, discardedAt: { not: null } } })) === 0;
    const later = renumber
      ? await tx.package.findMany({
          where: { orderId: order.id, number: { gt: pkg.number } },
          orderBy: { number: "asc" },
          select: { id: true, number: true },
        })
      : [];
    // Sets are keyed by box number: the deleted box's sets and every renumbered box's no longer fit.
    await dropRateSetsOf(tx, [packageId, ...later.map((p) => p.id)]);
    await tx.package.updateMany({
      where: { id: { in: later.map((p) => p.id) }, ratesStatus: { not: "NONE" } },
      data: { ratesStatus: "STALE" },
    });
    await tx.package.delete({ where: { id: packageId } });
    // One at a time, lowest first: each takes the number just freed (the unique index is per row).
    for (const p of later) {
      await tx.package.update({ where: { id: p.id }, data: { number: p.number - 1 } });
    }
    return finish(tx, actor, order, "delete", { packageId, before: pkg, deleted: true }, now);
  });
}

/**
 * Units of each line no package holds yet, over the order alone or every member of its combined
 * order, in fill order: the lead's lines first, then each member's by order date.
 */
async function unassignedByLine(tx: DbTx, orderIds: readonly string[]) {
  const rows = await tx.orderItem.findMany({
    where: { orderId: { in: [...orderIds] } },
    include: lineInclude,
  });
  const packed = await tx.packageItem.groupBy({
    by: ["orderItemId"],
    where: { package: { orderId: { in: [...orderIds] } } },
    _sum: { quantity: true },
  });
  const inBoxes = new Map(packed.map((g) => [g.orderItemId, g._sum.quantity ?? 0]));
  const rank = new Map(orderIds.map((id, i) => [id, i]));
  return rows
    .map((row) => ({
      row,
      unassigned: Math.max(activeQuantity(row) - (inBoxes.get(row.id) ?? 0), 0),
    }))
    .toSorted((a, b) => (rank.get(a.row.orderId) ?? 0) - (rank.get(b.row.orderId) ?? 0));
}

type Unassigned = Awaited<ReturnType<typeof unassignedByLine>>[number];

/**
 * Where units asked for on `target` go: the line itself first, then, in a combined order, the same
 * product's lines on the other members in fill order (one aggregated card, SPEC-combined-orders
 * "Packing"). An order alone never spills onto its other lines. Refused whole when they don't add
 * up to `quantity`.
 */
function fill(lines: Unassigned[], target: Unassigned, quantity: number, grouped: boolean) {
  const key = productKey(target.row);
  const siblings = grouped
    ? lines.filter((l) => l !== target && productKey(l.row) === key && isWorkLine(l.row))
    : [];
  const out: { orderItemId: string; quantity: number }[] = [];
  let left = quantity;
  for (const l of [target, ...siblings]) {
    const take = Math.min(left, l.unassigned);
    if (take > 0) out.push({ orderItemId: l.row.id, quantity: take });
    left -= take;
  }
  if (left > 0) throw new AppError("CONFLICT", "errors.packing.nothingToPack");
  return out;
}

async function addUnits(
  tx: DbTx,
  actor: Actor,
  packageId: string,
  orderItemId: string,
  quantity: number,
  now: Date,
) {
  const row = await tx.packageItem.upsert({
    where: { packageId_orderItemId: { packageId, orderItemId } },
    create: { packageId, orderItemId, quantity, packedById: actor.userId, packedAt: now },
    update: { quantity: { increment: quantity }, packedById: actor.userId, packedAt: now },
  });
  // A box line with lots keeps them covering every unit: the new ones join the default lot.
  await lotsAfterPacking(tx, row.id, quantity);
}

/** Puts units of a line into a package, up to the line's unassigned units. */
export async function packUnits(
  db: Db,
  actor: Actor,
  { packageId, orderItemId, quantity = 1 }: PackUnitsInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return db.$transaction(async (tx) => {
    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    const lines = await unassignedByLine(tx, order.orderIds);
    const line = lines.find((l) => l.row.id === orderItemId);
    if (!line || !isWorkLine(line.row)) {
      throw new AppError("CONFLICT", "errors.packing.lineNotPackable");
    }
    for (const part of fill(lines, line, quantity, order.orderIds.length > 1)) {
      await addUnits(tx, actor, packageId, part.orderItemId, part.quantity, now);
    }
    await invalidate(tx, packageId, true);
    return finish(tx, actor, order, "packUnits", { packageId, before: pkg }, now);
  });
}

/** Takes units of a line out of a package; the row goes at 0. */
export async function unpackUnits(
  db: Db,
  actor: Actor,
  { packageId, orderItemId, quantity = 1 }: PackUnitsInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return db.$transaction(async (tx) => {
    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    // Not only work lines: a line voided down to nothing may still have units to take out.
    const line = await tx.orderItem.findFirst({
      where: { id: orderItemId, orderId: { in: order.orderIds } },
      include: lineInclude,
    });
    if (!line || !isFloorLine(line))
      throw new AppError("CONFLICT", "errors.packing.lineNotPackable");
    const boxLine = pkg.items.find((it) => it.orderItemId === orderItemId);
    const held = boxLine?.quantity ?? 0;
    if (!boxLine || quantity > held) throw new AppError("CONFLICT", "errors.packing.notInPackage");

    const where = { packageId_orderItemId: { packageId, orderItemId } };
    // At 0 the row goes, and its lots with it (cascade).
    if (quantity === held) await tx.packageItem.delete({ where });
    // Verification goes in the same write: the verified count can't exceed the new quantity.
    else {
      await tx.packageItem.update({
        where,
        data: {
          quantity: { decrement: quantity },
          qaVerifiedQuantity: 0,
          qaVerifiedAt: null,
          qaVerifiedById: null,
        },
      });
      await lotsAfterUnpacking(tx, boxLine.id, quantity);
    }
    await invalidate(tx, packageId, true);
    return finish(tx, actor, order, "unpackUnits", { packageId, before: pkg }, now);
  });
}

/** Every physical line's unassigned units go into this package. */
export async function packRemaining(
  db: Db,
  actor: Actor,
  { packageId }: PackageIdInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  return db.$transaction(async (tx) => {
    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    const todo = (await unassignedByLine(tx, order.orderIds)).filter(
      (l) => isWorkLine(l.row) && l.unassigned > 0,
    );
    if (todo.length === 0) throw new AppError("CONFLICT", "errors.packing.nothingToPack");

    for (const l of todo) await addUnits(tx, actor, packageId, l.row.id, l.unassigned, now);
    await invalidate(tx, packageId, true);
    return finish(tx, actor, order, "packRemaining", { packageId, before: pkg }, now);
  });
}

/**
 * Sets the package's gross weight and clears its re-weigh flag, so saving the same value confirms
 * it. Above the box's max it needs a reason and keeps it (FR-PACK-09); within it any reason is
 * dropped. With over max on block (SPEC-packing A1) it saves without one and keeps none: the
 * approval that lets the trip through carries the reason on record. Only the rates go: the
 * contents are the same, so QA's verification stands.
 */
export async function setWeight(
  db: Db,
  actor: Actor,
  { packageId, weightOz, overrideReason }: SetWeightInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  if (!(weightOz > 0)) throw invalid("weightOz", "errors.field.tooSmall");
  const reason = overrideReason?.trim() || null;
  if (reason && reason.length > 200) throw invalid("overrideReason", "errors.field.tooBig");
  return db.$transaction(async (tx) => {
    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    // Pallets are held to the contract's pallet max; boxes to what parcel carriers take.
    if (pkg.kind === "BOX" && weightOz > MAX_PACKAGE_WEIGHT_OZ) {
      throw invalid("weightOz", "errors.field.tooBig");
    }
    const max = toNumber(pkg.box?.maxWeightOz ?? null);
    const over = max !== null && weightOz > max;
    const blocks = over && (await loadCheckSettings(tx)).packCheckOverMax === "BLOCK";
    if (over && !blocks && !reason) {
      throw new AppError("CONFLICT", "errors.packing.overweight", undefined, {
        params: { maxOz: max },
      });
    }
    await tx.package.update({
      where: { id: packageId },
      data: { weightOz, weightOverrideReason: over && !blocks ? reason : null, weightStale: false },
    });
    await dropRates(tx, packageId);
    return finish(tx, actor, order, "setWeight", { packageId, before: pkg }, now);
  });
}

/**
 * Lines in pick order, except that the same product's lines across a combined order's members go
 * lead first, then by order date, so a scan fills them in that order.
 */
function byFillOrder(rows: LineRow[], orderIds: readonly string[]): LineRow[] {
  if (orderIds.length < 2) return rows;
  const rank = new Map(orderIds.map((id, i) => [id, i]));
  const first = new Map<string, number>();
  rows.forEach((row, i) => {
    if (!first.has(productKey(row))) first.set(productKey(row), i);
  });
  const at = (row: LineRow) => first.get(productKey(row)) ?? 0;
  return rows.toSorted(
    (a, b) => at(a) - at(b) || (rank.get(a.orderId) ?? 0) - (rank.get(b.orderId) ?? 0),
  );
}

/**
 * A scanned code packs one unit of the first line in fill order (`byFillOrder`) that matches it
 * and still has unassigned units. Refusals (unknown code, another product, everything boxed) throw before any
 * write, so they change and audit nothing. Idempotent on `scanId`: a duplicate that waited for the
 * lock packs nothing and changes nothing.
 */
export async function scanIntoPackage(
  db: Db,
  actor: Actor,
  { packageId, code, scanId }: ScanIntoPackageInput,
  { now = new Date() }: PackOptions = {},
): Promise<PackResult> {
  assertCan(actor, "order.pack");
  const wanted = normalizeCode(code);
  const misses = scanMisses(db, actor, { stage: "PACKING", code: wanted, scanId });
  const scanning = db.$transaction(async (tx) => {
    const ref = await tx.package.findUnique({
      where: { id: packageId },
      select: { orderId: true },
    });
    if (!ref) throw notFound();
    // A replay is answered before the checks, which may no longer pass (the order moved on).
    if (await storedResult(tx, scanId, "packing.scan", actor)) return packResult(tx, ref.orderId);

    const { order, pkg } = await lockPackage(tx, actor, packageId, now);
    let packed = false;
    await withIdempotency(tx, scanId, "packing.scan", actor, async () => {
      const lines = await unassignedByLine(tx, order.orderIds);
      const unassigned = new Map(lines.map((l) => [l.row.id, l.unassigned]));
      const matching = byFillOrder(
        matchingLines(lines.map((l) => l.row).filter(isFloorLine), wanted),
        order.orderIds,
      );
      if (matching.length === 0) {
        const refusal = await notOnOrder(tx, wanted, can(actor, "product.manage"));
        throw misses.notOnOrder(refusal, { orderId: order.id, packageId });
      }
      const target = matching.find((row) => (unassigned.get(row.id) ?? 0) > 0);
      if (!target) {
        const line = matching[0] as LineRow;
        const refusal = new AppError("CONFLICT", "errors.packing.scanAlreadyPacked", undefined, {
          params: { line: line.name },
        });
        const miss = { orderId: order.id, orderItemId: line.id, packageId, productName: line.name };
        throw misses.refuse(refusal, { ...miss, kind: "ALREADY_DONE" });
      }
      await addUnits(tx, actor, packageId, target.id, 1, now);
      packed = true;
      return { orderItemId: target.id };
    });
    // The same scan, sent twice at once: the first one packed it, this one only answers.
    if (!packed) return packResult(tx, order.id);
    await invalidate(tx, packageId, true);
    return finish(tx, actor, order, "scan", { packageId, before: pkg }, now);
  });
  return misses.settle(scanning);
}
