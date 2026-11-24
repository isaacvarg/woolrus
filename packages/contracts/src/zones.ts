import { z } from "zod";
import { base, Id, IdempotencyKey, QueryBoolean } from "./base";

/** The order a zone's stages run in (SPEC-zones "Zone model"). Every zone picks first and QAs. */
export const StageOrder = z.enum(["PICK_PACK_QA", "PICK_QA_PACK"]);
export type StageOrder = z.infer<typeof StageOrder>;

/** Today's rates and labels, or freight booked outside Woolrus. */
export const ShippingMode = z.enum(["CARRIER_LABELS", "FREIGHT"]);
export type ShippingMode = z.infer<typeof ShippingMode>;

/** How an order got its zone. */
export const ZoneSource = z.enum(["DEFAULT", "RULE", "MANUAL"]);
export type ZoneSource = z.infer<typeof ZoneSource>;

/**
 * Carrier labels need QA after packing, because QA buys labels for packed packages. The database
 * refuses the same combination.
 */
export function isAllowedFlow(flow: { stageOrder: StageOrder; shippingMode: ShippingMode }) {
  return !(flow.stageOrder === "PICK_QA_PACK" && flow.shippingMode === "CARRIER_LABELS");
}

export const Zone = z.object({
  id: Id,
  name: z.string(),
  position: z.int(),
  stageOrder: StageOrder,
  shippingMode: ShippingMode,
  /** The built-in Standard zone: it can't be archived and its flow is fixed. */
  isDefault: z.boolean(),
  archived: z.boolean(),
  /** Orders not COMPLETED or CANCELLED. While any exist the flow can't change and archiving is refused. */
  openOrders: z.int(),
});
export type Zone = z.infer<typeof Zone>;

/** The zone an order is in, as the order page and All Orders show it. */
export const OrderZone = z.object({ id: Id, name: z.string(), source: ZoneSource });
export type OrderZone = z.infer<typeof OrderZone>;

const ZoneName = z.string().trim().min(1).max(60);

export const CreateZoneInput = z.object({
  idempotencyKey: IdempotencyKey,
  name: ZoneName,
  stageOrder: StageOrder,
  shippingMode: ShippingMode,
});
export type CreateZoneInput = z.infer<typeof CreateZoneInput>;

export const UpdateZoneInput = z.object({
  id: Id,
  name: ZoneName.optional(),
  stageOrder: StageOrder.optional(),
  shippingMode: ShippingMode.optional(),
});
export type UpdateZoneInput = z.infer<typeof UpdateZoneInput>;

/** Every unarchived zone's id in the new order. A list that doesn't match is a conflict. */
export const ReorderZonesInput = z.object({
  ids: z
    .array(Id)
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, { message: "errors.field.invalid" }),
});
export type ReorderZonesInput = z.infer<typeof ReorderZonesInput>;

const tags = ["Zones"];

// Admin only (zone.manage). Zones are never deleted; archived ones keep their history.
export const zones = {
  list: base
    .route({ method: "GET", path: "/zones", tags, summary: "List fulfillment zones" })
    .input(z.object({ includeArchived: QueryBoolean.default(false) }))
    .output(z.array(Zone)),

  create: base
    .route({ method: "POST", path: "/zones", tags, summary: "Create a zone" })
    .input(CreateZoneInput)
    .output(Zone),

  update: base
    .route({
      method: "PATCH",
      path: "/zones/{id}",
      tags,
      summary: "Rename a zone or change its flow (only while it has no open orders)",
    })
    .input(UpdateZoneInput)
    .output(Zone),

  archive: base
    .route({
      method: "POST",
      path: "/zones/{id}/archive",
      tags,
      summary: "Archive a zone with no open orders",
    })
    .input(z.object({ id: Id }))
    .output(Zone),

  reorder: base
    .route({ method: "POST", path: "/zones/reorder", tags, summary: "Reorder the zones list" })
    .input(ReorderZonesInput)
    .output(z.array(Zone)),
};
