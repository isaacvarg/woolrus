import { z } from "zod";
import { base, Id, IdempotencyKey, QueryBoolean } from "./base";
import { ExpectedVersion } from "./orders";

// Kits (SPEC-kits "Model", "API"): what a store pack is made of, or a Woolrus-only set of items.
// Admin only (`kit.manage`). Kits are archived and restored, never deleted.

/** A product, or one of its variations: a kit's source or one of its components. */
export const KitItemRef = z.object({
  productId: Id,
  /** A variation of `productId`; null means the product itself. */
  variationId: Id.nullable().default(null),
});
export type KitItemRef = z.infer<typeof KitItemRef>;

/** A product or variation as the editor shows it. */
export const KitItem = z.object({
  productId: Id,
  variationId: Id.nullable(),
  name: z.string(),
  sku: z.string().nullable(),
});
export type KitItem = z.infer<typeof KitItem>;

export const KitComponent = KitItem.extend({ quantity: z.int() });
export type KitComponent = z.infer<typeof KitComponent>;

export const Kit = z.object({
  id: Id,
  name: z.string(),
  /** The store product or variation the kit resolves; null for a Woolrus-only kit. */
  source: KitItem.nullable(),
  /** In order. */
  components: z.array(KitComponent),
  /** Goes up by one each time the components change; a rename leaves it. */
  version: z.int(),
  /** Goes up by one on every save; the editor sends it back as `expectedRevision`. */
  revision: z.int(),
  archived: z.boolean(),
  /** Open orders with a line on the kit's source. */
  openOrders: z.int(),
});
export type Kit = z.infer<typeof Kit>;

/**
 * What a save does to open orders (SPEC-kits "UI"): untouched orders `kits.reresolve` will update,
 * and in-progress ones that keep their components and show as out of date. Lines an Admin set by
 * hand count as neither.
 */
export const KitSaveImpact = z.object({ willUpdate: z.int(), markedOutOfDate: z.int() });
export type KitSaveImpact = z.infer<typeof KitSaveImpact>;

/** A saved kit, with its save's impact. */
export const SavedKit = Kit.extend({ impact: KitSaveImpact });
export type SavedKit = z.infer<typeof SavedKit>;

/** Trimmed, 1–120 characters; unique among active kits ignoring case. */
export const KitName = z.string().trim().min(1).max(120);

export const KitComponentInput = KitItemRef.extend({ quantity: z.int().min(1).max(99) });
export type KitComponentInput = z.input<typeof KitComponentInput>;

/** 1…20 components, in order. Duplicates and the kit's own source are refused by the service. */
export const KitComponentsInput = z.array(KitComponentInput).min(1).max(20);

const KitFields = z.object({
  name: KitName,
  source: KitItemRef.nullable(),
  components: KitComponentsInput,
});

export const CreateKitInput = KitFields.extend({ idempotencyKey: IdempotencyKey });
export type CreateKitInput = z.input<typeof CreateKitInput>;

export const UpdateKitInput = KitFields.extend({
  id: Id,
  /** The kit's revision as the editor loaded it; any save since then refuses this one. */
  expectedRevision: ExpectedVersion,
});
export type UpdateKitInput = z.input<typeof UpdateKitInput>;

export const ListKitsInput = z.object({ includeArchived: QueryBoolean.default(false) });
export type ListKitsInput = z.input<typeof ListKitsInput>;

export const SearchKitItemsInput = z.object({ search: z.string().trim().max(80) });
export type SearchKitItemsInput = z.input<typeof SearchKitItemsInput>;

const tags = ["Kits"];

export const kits = {
  list: base
    .route({ method: "GET", path: "/kits", tags, summary: "List kits by name" })
    .input(ListKitsInput)
    .output(z.array(Kit)),

  get: base
    .route({ method: "GET", path: "/kits/{id}", tags, summary: "Get a kit" })
    .input(z.object({ id: Id }))
    .output(Kit),

  create: base
    .route({ method: "POST", path: "/kits", tags, summary: "Create a kit" })
    .input(CreateKitInput)
    .output(SavedKit),

  update: base
    .route({
      method: "PATCH",
      path: "/kits/{id}",
      tags,
      summary: "Rename a kit or change its source or components",
    })
    .input(UpdateKitInput)
    .output(SavedKit),

  archive: base
    .route({ method: "POST", path: "/kits/{id}/archive", tags, summary: "Archive a kit" })
    .input(z.object({ id: Id }))
    .output(SavedKit),

  restore: base
    .route({ method: "POST", path: "/kits/{id}/restore", tags, summary: "Restore an archived kit" })
    .input(z.object({ id: Id }))
    .output(SavedKit),

  items: base
    .route({
      method: "GET",
      path: "/kit-items",
      tags,
      summary: "Products and variations matching a name or SKU, for the kit editor",
    })
    .input(SearchKitItemsInput)
    .output(z.array(KitItem)),
};

// Suggestions (SPEC-kits "Suggestions", ticket #305): store packs ("4 Pack") with no active kit,
// each with a suggested component, and Create all suggested kits after an Admin reviews them.

/** A pack's source or suggested component, with its weight for the reviewer. */
export const KitSuggestionItem = KitItem.extend({ weightOz: z.number().nullable() });
export type KitSuggestionItem = z.infer<typeof KitSuggestionItem>;

export const KitSuggestion = z.object({
  pack: KitSuggestionItem,
  /** N in "N Pack". */
  packSize: z.int(),
  /** Open orders with a line on the pack. */
  openOrders: z.int(),
  /** Same SKU stem, weight × N closest to the pack's; null when nothing fits. */
  component: KitSuggestionItem.nullable(),
  quantity: z.int(),
});
export type KitSuggestion = z.infer<typeof KitSuggestion>;

export const SuggestedKitEntry = z.object({
  sourceProductId: Id,
  sourceVariationId: Id.nullable().default(null),
  componentProductId: Id,
  componentVariationId: Id.nullable().default(null),
  quantity: z.int().min(1).max(99),
});
export type SuggestedKitEntry = z.infer<typeof SuggestedKitEntry>;

export const CreateSuggestedKitsInput = z.object({
  idempotencyKey: IdempotencyKey,
  entries: z.array(SuggestedKitEntry).min(1).max(500),
});
export type CreateSuggestedKitsInput = z.input<typeof CreateSuggestedKitsInput>;

export const CreateSuggestedKitsResult = z.object({
  created: z.array(Kit),
  /** The created kits' impacts, added up. */
  impact: KitSaveImpact,
  /** Entries the server refused, each with its error key (e.g. `errors.kits.sourceTaken`). */
  skipped: z.array(
    z.object({ entry: SuggestedKitEntry, name: z.string().nullable(), reason: z.string() }),
  ),
});
export type CreateSuggestedKitsResult = z.infer<typeof CreateSuggestedKitsResult>;

export const kitSuggestionRoutes = {
  suggestions: base
    .route({
      method: "GET",
      path: "/kit-suggestions",
      tags,
      summary: "Store packs with no active kit, each with a suggested component",
    })
    .output(z.array(KitSuggestion)),

  createSuggested: base
    .route({
      method: "POST",
      path: "/kit-suggestions/create",
      tags,
      summary: "Create one kit per reviewed suggestion; refused entries are skipped and reported",
    })
    .input(CreateSuggestedKitsInput)
    .output(CreateSuggestedKitsResult),
};
