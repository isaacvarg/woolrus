import type { Role } from "@woolrus/db";
import { AppError } from "./errors";

/**
 * Who is acting. Every service function takes one; there is no ambient "current user".
 * `stationId` is set when the action came from a shared floor station.
 */
export type UserActor = {
  userId: string;
  roles: readonly Role[];
  stationId: string | null;
  /** The API call this actor was resolved for; audit rows record it. Absent outside a request. */
  requestId?: string;
  system?: undefined;
};

/** Background jobs acting on their own (SPEC-store-sync "System actor"). Never built from a request. */
export type SystemActor = {
  userId: null;
  roles: readonly Role[];
  stationId: null;
  requestId?: undefined;
  system: "store-sync" | "operations" | "shipping" | "lumexia" | "returns";
};

export type Actor = UserActor | SystemActor;

/**
 * Store sync's actor: audit rows and stage events get a null actorId and history shows "Store sync".
 * Claims compare user ids, so it never holds or takes one.
 */
export const systemActor: SystemActor = Object.freeze({
  userId: null,
  roles: Object.freeze(["ADMIN"] as const),
  stationId: null,
  system: "store-sync",
});

/** The PII purge's actor: its audit rows show no user and the name "operations". */
export const operationsActor: SystemActor = Object.freeze({
  userId: null,
  roles: Object.freeze(["ADMIN"] as const),
  stationId: null,
  system: "operations",
});

/** Shipping's actor for the Woo push and other background shipping work: audit rows show "shipping". */
export const shippingActor: SystemActor = Object.freeze({
  userId: null,
  roles: Object.freeze(["ADMIN"] as const),
  stationId: null,
  system: "shipping",
});

/** Lumexia's background work (the daily item refresh, lot validation): audit rows show "lumexia". */
export const lumexiaActor: SystemActor = Object.freeze({
  userId: null,
  roles: Object.freeze(["ADMIN"] as const),
  stationId: null,
  system: "lumexia",
});

/** The `return.refund` job (SPEC-returns "Refund and restock"): audit rows show "Returns". */
export const returnsActor: SystemActor = Object.freeze({
  userId: null,
  roles: Object.freeze(["ADMIN"] as const),
  stationId: null,
  system: "returns",
});

export const permissions = [
  "box.read",
  "box.manage",
  "order.read",
  "order.pick",
  "order.pack",
  /** Send a Ready order back to packing; its labels are voided first. */
  "order.repack",
  "order.qa",
  /** Approve a packing check set to block, in person at the packer's station (SPEC-packing A1). */
  "packCheck.approve",
  "order.hold",
  "order.cancel",
  "order.forceStatus",
  /** Move an order to another fulfillment zone (SPEC-zones "Moving an order"). */
  "order.moveZone",
  /** Combine orders to the same address, and split them (SPEC-combined-orders). */
  "order.combine",
  "order.resolveExternalChange",
  "label.purchase",
  "label.print",
  "label.void",
  /** Void, retry or write off a Completed order's labels (SPEC-shipping A1). */
  "label.voidShipped",
  /** Give up on a label whose void is stuck, leaving it out of the live set. */
  "label.writeOff",
  "order.ship",
  "note.write",
  /** Write to the customer: create a customer-visible note or switch one to it. */
  "note.customer",
  "note.moderate",
  "issue.report",
  "issue.resolve",
  "issue.delete",
  "void.create",
  "void.resolve",
  "settings.manage",
  "user.manage",
  "station.manage",
  "report.read",
  /** Catalog data the warehouse owns, e.g. linking a scanned barcode to a product. */
  "product.manage",
  /** The failed-jobs page: see, retry and dismiss background jobs that gave up. */
  "ops.jobs",
  /** Rate Lab: run price tests, get one-off quotes, read runs and trends (SPEC-rate-lab). */
  "ratelab.use",
  /** Rate Lab: manage test addresses, parcels and groups. */
  "ratelab.manage",
  /** Lumexia: test the connection, link products to items, set lot rules (SPEC-lumexia). */
  "lumexia.manage",
  /** Kits: what a store pack is made of, and an order line's kit (SPEC-kits). */
  "kit.manage",
  /** Insert rules, and adding or removing an insert on an order (SPEC-inserts). */
  "insert.manage",
  /** Fulfillment zones and zone rules (SPEC-zones). */
  "zone.manage",
  /** Freight carriers, their note templates and the freight settings (SPEC-freight). */
  "freight.manage",
  /** See the freight board, enter and edit bookings. */
  "freight.book",
  /** Mark a freight order picked up, send or skip its customer note. */
  "freight.pickup",
  /** The Pallet paperwork list and placard printing. */
  "freight.paperwork",
  /** The invoice print page, for any order. */
  "invoice.print",
  /** Returns: open, edit, buy return labels, refund, close and reject (SPEC-returns). */
  "return.manage",
  /** Returns: find, receive and inspect parcels that come back. */
  "return.receive",
] as const;
export type Permission = (typeof permissions)[number];

const everyone: Permission[] = [
  "box.read",
  "order.read",
  "order.hold",
  "note.write",
  "issue.report",
  "void.create",
];

export const rolePermissions: Record<Role, readonly Permission[]> = {
  ADMIN: permissions,
  PICKER: [...everyone, "order.pick"],
  PACKER: [...everyone, "order.pack", "return.receive"],
  QA: [
    ...everyone,
    "order.qa",
    "packCheck.approve",
    "order.repack",
    "label.purchase",
    "label.void",
    "label.print",
    "note.customer",
    "freight.paperwork",
    "invoice.print",
  ],
  SHIPPER: [...everyone, "label.print", "order.ship", "order.repack", "note.customer"],
  // Ticked on any user next to their other roles (SPEC-rate-lab decision 13); no other role has it.
  RATE_LAB: [...everyone, "ratelab.use", "ratelab.manage"],
  // An add-on for floor leads (SPEC-reporting decision 5): reports and exports, not settings or users.
  REPORTS: [...everyone, "report.read"],
  // Quotes and books freight; pickup, carriers and paperwork stay with Admin (SPEC-freight decision 1).
  SCHEDULER: [...everyone, "freight.book", "invoice.print"],
};

export function permissionsFor(roles: readonly Role[]): Permission[] {
  return [...new Set(roles.flatMap((role) => rolePermissions[role]))].sort();
}

export function can(actor: Actor, permission: Permission): boolean {
  return actor.roles.some((role) => rolePermissions[role].includes(permission));
}

/** Deny by default: call at the top of every service function. */
export function assertCan(actor: Actor, permission: Permission): void {
  if (!can(actor, permission)) throw new AppError("FORBIDDEN", "errors.forbidden");
}
