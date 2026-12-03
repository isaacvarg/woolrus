import { z } from "zod";
import { base, Id, IdempotencyKey } from "./base";

// Pick groups (SPEC-picking A2 "Pick groups"): named sets of filters the Pending queue groups
// orders by. Admin only (settings.manage), except the list, which `order.read` users can see.

/** Text filters: 1–200 characters, trimmed (the same bound as rule conditions). */
const FilterText = z.string().trim().min(1).max(200);

/**
 * One filter. A line matches when it matches the filter; an order matches a group when any of its
 * lines matches any of the group's filters. Picking's own union, not the shared rule conditions:
 * those mean "exact SKU", and groups need "SKU contains".
 */
export const PickGroupFilter = z.discriminatedUnion("type", [
  /** The line's name contains the text, ignoring case. */
  z.object({ type: z.literal("nameContains"), value: FilterText }),
  /** The line's SKU (variation's, else product's, else its own) contains the text, ignoring case. */
  z.object({ type: z.literal("skuContains"), value: FilterText }),
  /** The line's product is linked to a Lumexia item of this item type. Not checked against Lumexia. */
  z.object({ type: z.literal("itemType"), lumexiaItemTypeId: z.guid() }),
]);
export type PickGroupFilter = z.infer<typeof PickGroupFilter>;

export const PickGroupFilters = z.array(PickGroupFilter).min(1).max(10);

/**
 * Which orders a group takes (SPEC-picking A3 "Match"): `any`, an order with at least one matching
 * line ("Any of these items"); `all`, an order whose every line to pick matches some filter ("Only
 * these items").
 */
export const PickGroupMatch = z.enum(["any", "all"]);
export type PickGroupMatch = z.infer<typeof PickGroupMatch>;

export const PickGroup = z.object({
  id: Id,
  name: z.string(),
  position: z.int(),
  filters: z.array(PickGroupFilter),
  match: PickGroupMatch,
});
export type PickGroup = z.infer<typeof PickGroup>;

/** The groups in order, then the catch-all's settings: it's always last and has no filters. */
export const PickGroupList = z.object({
  groups: z.array(PickGroup),
  /** Null shows the translated default ("Everything else"). */
  catchAllName: z.string().nullable(),
  allowMultiple: z.boolean(),
});
export type PickGroupList = z.infer<typeof PickGroupList>;

/** Trimmed, 1–60 characters; unique ignoring case, the catch-all's name included. */
export const PickGroupName = z.string().trim().min(1).max(60);

export const CreatePickGroupInput = z.object({
  idempotencyKey: IdempotencyKey,
  name: PickGroupName,
  filters: PickGroupFilters,
  match: PickGroupMatch,
});
export type CreatePickGroupInput = z.infer<typeof CreatePickGroupInput>;

export const UpdatePickGroupInput = z.object({
  id: Id,
  name: PickGroupName,
  filters: PickGroupFilters,
  match: PickGroupMatch,
});
export type UpdatePickGroupInput = z.infer<typeof UpdatePickGroupInput>;

export const MovePickGroupInput = z.object({ id: Id, direction: z.enum(["up", "down"]) });
export type MovePickGroupInput = z.infer<typeof MovePickGroupInput>;

/** One Lumexia item type for the filter picker. `name` is null when Lumexia couldn't name it. */
export const PickGroupItemType = z.object({
  id: z.string(),
  name: z.string().nullable(),
  /** A filter uses it but Lumexia no longer returns it ("Removed in Lumexia"). */
  removed: z.boolean(),
});
export type PickGroupItemType = z.infer<typeof PickGroupItemType>;

/**
 * Lumexia's item types plus ids the filters use that it no longer returns. When Lumexia can't be
 * asked, `readOnly` is true, `messageKey` says why, and `types` are the saved ids, unnamed.
 */
export const PickGroupItemTypes = z.object({
  readOnly: z.boolean(),
  messageKey: z.string().optional(),
  types: z.array(PickGroupItemType),
});
export type PickGroupItemTypes = z.infer<typeof PickGroupItemTypes>;

const tags = ["Pick groups"];

export const pickGroups = {
  list: base
    .route({ method: "GET", path: "/pick-groups", tags, summary: "List pick groups" })
    .output(PickGroupList),

  create: base
    .route({ method: "POST", path: "/pick-groups", tags, summary: "Add a pick group at the end" })
    .input(CreatePickGroupInput)
    .output(PickGroup),

  update: base
    .route({
      method: "PATCH",
      path: "/pick-groups/{id}",
      tags,
      summary: "Rename a pick group or replace its filters and match",
    })
    .input(UpdatePickGroupInput)
    .output(PickGroup),

  move: base
    .route({
      method: "POST",
      path: "/pick-groups/{id}/move",
      tags,
      summary: "Swap a pick group with its neighbour",
    })
    .input(MovePickGroupInput)
    .output(PickGroupList),

  delete: base
    .route({ method: "DELETE", path: "/pick-groups/{id}", tags, summary: "Delete a pick group" })
    .input(z.object({ id: Id }))
    .output(z.object({ id: Id })),

  itemTypes: base
    .route({
      method: "GET",
      path: "/pick-groups/item-types",
      tags,
      summary: "Lumexia item types for pick group filters",
    })
    .output(PickGroupItemTypes),
};
