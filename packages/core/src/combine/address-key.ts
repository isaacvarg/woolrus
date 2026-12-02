import type { DbTx } from "@woolrus/db";

// The address key (SPEC-combined-orders "Address key and suggestions"): two orders go to the same
// place when their keys are equal. `addressKey` is pure. The migration that added `orders.address_key` backfilled
// it with a SQL copy of these steps (20261201100000_combined_orders); combine/backfill.test.ts
// checks the two agree, so change both or neither.

/** The fields that say where a parcel goes and to whom; phone and email don't. */
const keyFields = [
  "name",
  "company",
  "address1",
  "address2",
  "city",
  "state",
  "postalCode",
  "country",
] as const;

/** ASCII punctuation except `#`, which marks a unit and is turned into `apt` below. */
const punctuation = /[!-"$-/:-@[-`{-~]/g;
const whitespace = /[ \t\n\r\f\v]+/g;
const combiningMarks = /[̀-ͯ]/g;
/** Spaces only, as SQL's `btrim` does: other whitespace was collapsed to a space already. */
const edgeSpaces = /^ +| +$/g;

/**
 * One field: accents, case, punctuation and extra spaces dropped; `Apartment`/`#` read as `apt`,
 * `Suite` as `ste`. Each step is a plain replace, so SQL can repeat it exactly.
 */
function normalize(value: string): string {
  const words = value
    .normalize("NFKD")
    .replace(combiningMarks, "")
    .toLowerCase()
    .replaceAll("#", " # ")
    .replace(punctuation, "")
    .replace(whitespace, " ")
    .replace(edgeSpaces, "");
  return ` ${words} `
    .replace(/ apartment(?= )/g, " apt")
    .replace(/ suite(?= )/g, " ste")
    .replace(/ (apt|ste|unit) #(?= )/g, " $1")
    .replace(/ #(?= )/g, " apt")
    .replace(edgeSpaces, "");
}

function text(address: Record<string, unknown>, field: (typeof keyFields)[number]): string {
  const value = address[field];
  return typeof value === "string" ? normalize(value) : "";
}

/**
 * The key of a stored address (a Woo address or a ship-to), or null when it has no street: such an
 * order can't be matched with anything.
 */
export function addressKey(address: unknown): string | null {
  if (typeof address !== "object" || address === null || Array.isArray(address)) return null;
  const record = address as Record<string, unknown>;
  const parts = Object.fromEntries(keyFields.map((field) => [field, text(record, field)]));
  if (!parts.address1) return null;
  // ZIP+4 is the same place as its ZIP; elsewhere a postcode's spaces don't matter.
  const postalCode = (parts.postalCode ?? "").replaceAll(" ", "");
  parts.postalCode =
    parts.country === "us" && /^[0-9]{5}/.test(postalCode) ? postalCode.slice(0, 5) : postalCode;
  return keyFields.map((field) => parts[field]).join("|");
}

/**
 * An order's key: from the ship-to as resolved from the Woo addresses before the carrier checked it
 * (`shipToOriginal`), else from the Woo shipping address. Never from the checked `shipTo`: a
 * carrier's correction (ZIP+4, casing, a city's spelling) would otherwise part a lead from members
 * whose ship-to wasn't checked yet, so suggestions and adding to the group would stop matching.
 * `shipTo` is accepted only so callers can pass an order row as it is.
 */
export function orderAddressKey(order: {
  shipToOriginal?: unknown;
  shipTo?: unknown;
  shippingAddress: unknown;
}): string | null {
  const resolved = order.shipToOriginal;
  const useResolved = typeof resolved === "object" && resolved !== null && !Array.isArray(resolved);
  return addressKey(useResolved ? resolved : order.shippingAddress);
}

/**
 * Stores the order's key again after its ship-to or Woo shipping address changed. A derived column:
 * no version bump, no audit. The caller holds the order lock.
 */
export async function refreshAddressKey(tx: DbTx, orderId: string): Promise<void> {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { shipToOriginal: true, shippingAddress: true },
  });
  await tx.order.update({ where: { id: orderId }, data: { addressKey: orderAddressKey(order) } });
}
