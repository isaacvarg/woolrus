import type {
  AddInsertInput,
  ClaimManyInput,
  CompletePackingOrderInput,
  DismissExternalChangeInput,
  ForceStatusInput,
  MoveZoneInput,
  OrderDetail,
  OrderReasonInput,
  OrderVersionInput,
  RemoveInsertInput,
  ResetLineKitInput,
  SetLineKitInput,
  TakeOverInput,
} from "@woolrus/contracts";
import type { Db, DbTx, Order } from "@woolrus/db";
import { addInsert, removeInsert } from "../inserts/manual";
import { resetLineKit, setLineKit } from "../kits/correct";
import type { Actor } from "../permissions";
import { applyExternalChange, dismissExternalChange } from "../sync/review";
import { moveOrderToZone } from "../zones/move";
import { claim, claimExpiryMinutes, claimMany, isClaimLive, release, takeOver } from "./claims";
import { isSoldAsLine } from "./floor-lines";
import { isAllVoided } from "./gates";
import { displayName, nameFields } from "./people";
import {
  beginPicking,
  cancel,
  completePacking,
  completePicking,
  forceStatus,
  hold,
  resume,
} from "./service";

type VoidableLine = { quantity: number; voidedQuantity: number; soldAs?: boolean };

/**
 * Orders as the API returns them. The claim shows only while it's live, with the holder's name.
 * `lines` is for a caller that has the single order's lines already, so they aren't read twice.
 */
export async function toOrderDetails(
  db: DbTx,
  orders: readonly Order[],
  { now = new Date(), lines: known }: { now?: Date; lines?: readonly VoidableLine[] } = {},
): Promise<OrderDetail[]> {
  const expiry = await claimExpiryMinutes(db);
  const holderIds = orders.flatMap((o) =>
    o.claimedById && isClaimLive(o, expiry, now) ? [o.claimedById] : [],
  );
  const holders = new Map(
    (
      await db.user.findMany({
        where: { id: { in: [...new Set(holderIds)] } },
        select: { id: true, ...nameFields },
      })
    ).map((u) => [u.id, displayName(u)]),
  );

  const linesByOrder = new Map<string, VoidableLine[]>();
  const [only] = orders;
  if (known && orders.length === 1 && only) {
    linesByOrder.set(only.id, [...known]);
  } else {
    const items = await db.orderItem.findMany({
      where: { orderId: { in: orders.map((o) => o.id) } },
      select: {
        orderId: true,
        quantity: true,
        kitId: true,
        voids: { where: { undoneAt: null }, select: { quantity: true } },
      },
    });
    for (const it of items) {
      const lines = linesByOrder.get(it.orderId) ?? [];
      lines.push({
        quantity: it.quantity,
        voidedQuantity: it.voids.reduce((sum, v) => sum + v.quantity, 0),
        soldAs: isSoldAsLine(it),
      });
      linesByOrder.set(it.orderId, lines);
    }
  }

  return orders.map((o) => {
    const holder = o.claimedById ? holders.get(o.claimedById) : undefined;
    return {
      id: o.id,
      number: o.number,
      customerName: o.customerName,
      piiRedacted: o.piiRedactedAt !== null,
      orderedAt: o.orderedAt,
      shippingMethod: o.shippingMethod,
      status: o.status,
      statusChangedAt: o.statusChangedAt,
      priority: o.priority,
      holdReason: o.holdReason,
      heldFromStatus: o.heldFromStatus,
      claim:
        holder !== undefined && o.claimedById && o.claimedAt
          ? { userId: o.claimedById, userName: holder, at: o.claimedAt }
          : null,
      completedAt: o.completedAt,
      externalChange: o.externalChangeDetectedAt !== null,
      allVoided: isAllVoided(linesByOrder.get(o.id) ?? []),
      version: o.version,
    };
  });
}

async function detailOf(db: Db, order: Promise<Order>): Promise<OrderDetail> {
  const [detail] = await toOrderDetails(db, [await order]);
  return detail as OrderDetail;
}

/**
 * The order mutations in the API's shape: contract input in, OrderDetail out. Each is one call to
 * the workflow service, which does every check; this only renames `id` and presents the result.
 */
export const orderMutations = {
  beginPicking: (db: Db, actor: Actor, { id, expectedVersion }: OrderVersionInput) =>
    detailOf(db, beginPicking(db, actor, { orderId: id, expectedVersion })),
  completePicking: (db: Db, actor: Actor, { id, expectedVersion }: OrderVersionInput) =>
    detailOf(db, completePicking(db, actor, { orderId: id, expectedVersion })),
  completePacking: (
    db: Db,
    actor: Actor,
    { id, expectedVersion, approval }: CompletePackingOrderInput,
  ) => detailOf(db, completePacking(db, actor, { orderId: id, expectedVersion, approval })),
  hold: (db: Db, actor: Actor, { id, ...input }: OrderReasonInput) =>
    detailOf(db, hold(db, actor, { orderId: id, ...input })),
  resume: (db: Db, actor: Actor, { id, expectedVersion }: OrderVersionInput) =>
    detailOf(db, resume(db, actor, { orderId: id, expectedVersion })),
  cancel: (db: Db, actor: Actor, { id, ...input }: OrderReasonInput) =>
    detailOf(db, cancel(db, actor, { orderId: id, ...input })),
  forceStatus: (db: Db, actor: Actor, { id, ...input }: ForceStatusInput) =>
    detailOf(db, forceStatus(db, actor, { orderId: id, ...input })),
  moveZone: (db: Db, actor: Actor, { id, ...input }: MoveZoneInput) =>
    detailOf(db, moveOrderToZone(db, actor, { orderId: id, ...input })),
  claim: (db: Db, actor: Actor, { id, expectedVersion }: OrderVersionInput) =>
    detailOf(db, claim(db, actor, { orderId: id, expectedVersion })),
  release: (db: Db, actor: Actor, { id }: { id: string }) =>
    detailOf(db, release(db, actor, { orderId: id })),
  takeOver: (db: Db, actor: Actor, { id, ...input }: TakeOverInput) =>
    detailOf(db, takeOver(db, actor, { orderId: id, ...input })),
  applyExternalChange: (db: Db, actor: Actor, { id, expectedVersion }: OrderVersionInput) =>
    detailOf(db, applyExternalChange(db, actor, { orderId: id, expectedVersion })),
  dismissExternalChange: (db: Db, actor: Actor, { id, ...input }: DismissExternalChangeInput) =>
    detailOf(db, dismissExternalChange(db, actor, { orderId: id, ...input })),
  setLineKit: (db: Db, actor: Actor, { id, lineId, ...input }: SetLineKitInput) =>
    detailOf(db, setLineKit(db, actor, { orderId: id, orderItemId: lineId, ...input })),
  resetLineKit: (db: Db, actor: Actor, { id, lineId, expectedVersion }: ResetLineKitInput) =>
    detailOf(db, resetLineKit(db, actor, { orderId: id, orderItemId: lineId, expectedVersion })),
  removeInsert: (db: Db, actor: Actor, { id, lineId, ...input }: RemoveInsertInput) =>
    detailOf(db, removeInsert(db, actor, { orderId: id, orderItemId: lineId, ...input })),
  addInsert: (db: Db, actor: Actor, { id, what, ...rest }: AddInsertInput) => {
    const item =
      what.kind === "kit"
        ? { kitId: what.kitId, productId: null, variationId: null }
        : { kitId: null, productId: what.productId, variationId: what.variationId };
    return detailOf(db, addInsert(db, actor, { orderId: id, item, ...rest }));
  },
  claimMany: async (db: Db, actor: Actor, input: ClaimManyInput) =>
    toOrderDetails(db, await claimMany(db, actor, input)),
};
