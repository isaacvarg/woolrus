import type { Db } from "../src/index";

/**
 * The message the warehouse sends DDS Freight customers today, as the DDS template (SPEC-freight
 * "Freight carriers"). The greeting stays as typed. The source was pasted from a PDF, so its hard
 * line wraps are joined back into the paragraphs they came from.
 */
export const DDS_NOTE_TEMPLATE = [
  "Good afternoon,",
  "IMPORTANT – PLEASE READ ENTIRELY PRIOR TO RECEIVING",
  "Your order has shipped via DDS Freight – you must be present to accept the delivery. Please call 562-698-3162 for detailed tracking.",
  "A Bill of Lading (BOL) is a legal binding document. Do not sign until you have inspected your delivery for damage/missing items/compromised security tape. Be sure to note any discrepancies on BOL before signing. Take pictures, keep damaged product for inspection and notify us immediately at hello@essentialsbycatalina.com.",
  "Should you discover damage/missing items after signing the BOL, there is no recourse, and Essentials by Catalina / MAKI Creations shall not be held responsible.",
  "Thank you for your business!",
].join("\n");

export const DDS_FREIGHT = { name: "DDS Freight", noteTemplate: DDS_NOTE_TEMPLATE } as const;

/**
 * Seeds DDS Freight. The dev seed always makes sure an unarchived DDS exists; production adds it
 * only to a store with no carrier yet, so an Admin's edits, renames and archives are never undone.
 * Returns whether it created one.
 */
export async function seedFreightCarriers(
  db: Db,
  { production }: { production: boolean },
): Promise<boolean> {
  const existing = production
    ? await db.freightCarrier.count()
    : await db.freightCarrier.count({
        where: { name: { equals: DDS_FREIGHT.name, mode: "insensitive" }, archivedAt: null },
      });
  if (existing > 0) return false;
  await db.freightCarrier.create({ data: DDS_FREIGHT });
  return true;
}
