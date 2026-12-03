# Spec: `kits`

**Milestone:** M8 · **Depends on:** `store-sync` (import and store changes), `workflow` (gates, queues),
`picking`, `packing`, `qa` (floor lines), `order-activity` (history entries) · **Used by:** `inserts` ·
**State:** planned · **Issue:** [#297](https://github.com/isaacvarg/woolrus/issues/297)

Project-wide commands, structure, code style, testing levels and boundaries are in [`../../SPEC.md`](../../SPEC.md);
this spec only adds what is specific to `kits`.

## Objective

Let an Admin say what a **pack** is made of, so the floor works the real items and the order still shows what the
customer bought.

The store sells some bases as packs: *Luxurious Bath & Shower Gel Base | 4 Pack 8lb Gallons* (`BASE1548F`) is four
single gallons, and *White Melt & Pour Glycerin Soap Base | 3 Pack 20lb Blocks* (`MP-004P3`) is three blocks. In
WooCommerce each pack is its own simple product, and finance counts how often the pack is bought rather than the
single gallons. On the floor, though, a 4-pack is just four gallons off the shelf.

Today Woolrus treats the pack as one item. Two 4-packs are two 608 oz units, so the packer can't put five gallons in
the 5-gallon box and three in a smaller one. The box suggestion, weights, customs lines and lot capture are all
about the pack product instead of the gallon.

With this module, a pack line **resolves** into **component lines** at import. Pick, pack, QA, box suggestion,
weights, customs and lots work on the components. The pack line stays on the order as the **sold-as** line, so the
order page reads "Bought as 2 × 4 Pack", with 8 gallons under it.

A kit can also exist only in Woolrus, with no store product: the *Autumn sample pack* is five named 4 oz samples.
`kits` only defines these. Adding them to orders is `inserts`' job.

- **SRS:** none. This is a new capability (beyond v1). It amends FR-SYNC-\* (import, store changes), FR-PICK-\*,
  FR-PACK-\*, FR-QA-\* and FR-SHIP-13 (customs).
- **Users:** Admins define kits and correct an order's resolution. Floor staff only see the components.
- **Background:** design questions answered 2026-12-03 (see *Decisions*).

### User stories

1. As an Admin, I open **Settings → Kits**. Under **Packs without a kit** I see *Luxurious Bath & Shower Gel Base |
   4 Pack 8lb Gallons* (`BASE1548F`, 3 open orders) with the suggestion "4 × Luxurious Bath & Shower Gel Base |
   Gallon (`BASE1548G`)", and fifteen more like it. I click **Create all suggested kits**, review the list (every
   suggestion ticked), untick one that looks wrong, and confirm. Sixteen kits are created at once. The one I
   unticked stays under **Packs without a kit**, where I fix it and save it on its own.
2. The 3 open orders that are still untouched now show 4 gallons for each pack bought. An order already being
   picked keeps its pack line as it was, and its page says the kit was added after picking started.
3. Order #27100 arrives with 2 × `BASE1548F`. The picker sees one card, *Luxurious Bath & Shower Gel Base | Gallon*,
   × 8. The packer puts 5 in the 5-gallon box and 3 in a 3-gallon box. The box
   suggestion uses the gallon's weight and size.
4. As an Admin, I open #27100. The lines read "Luxurious Bath & Shower Gel Base | 4 Pack 8lb Gallons × 2 — bought as
   a pack", and under it "Gallon × 8" with its pick status.
5. A customer asked for their 4-pack as four gallons from different lots, which needs no change. Another order's
   pack is a mistake by the store. Before picking, I open the order, choose **Change resolution** on the pack line
   and pick **Ship as sold** (or another kit). The components are rebuilt, and the history says who changed it.
6. As an Admin, I create the Woolrus-only kit **Autumn sample pack**: five named 4 oz samples, one of each. It has no
   store product, so nothing resolves into it. `inserts` can add it to orders.
7. I edit the 4-pack kit to use a different gallon SKU. Untouched orders follow. Orders already being worked keep
   their components, and their pack line says "Resolved with an earlier version of this kit".

## Scope

**In:**
- **Kits:** a name, an optional **source** (a store product or variation, at most one kit per source), and 1…20
  **components** (a product or variation and a quantity). Kits can be archived and restored, never deleted.
- **Resolution at import:** a line whose product or variation is an active kit's source becomes a **sold-as
  line**, and its components are created as **component lines**, quantity = component quantity × line quantity.
  This happens in the import transaction, before zone placement and priority rules read the lines.
- **One floor-line rule** shared by workflow, picking, packing, QA, customs, lots, zones, queues and exports: a line
  is worked on the floor when its product is physical **and** it isn't a sold-as line.
- **Store changes:** a sold-as line removed, added or re-quantified in the store re-resolves on an untouched order,
  and follows the existing change review otherwise.
- **Re-resolution:** creating, editing, archiving or restoring a kit re-resolves the **untouched** lines it affects
  (a background job). Lines already worked keep what they had and are marked out of date.
- **Per-order correction:** before a line is worked, an Admin can switch its kit, or choose **Ship as sold**, with a
  reason. A correction is never overwritten by re-resolution.
- **Suggestions:** store products that look like packs and have no kit, with a suggested component and the number
  of open orders containing them. **Create all suggested kits** creates every ticked suggestion in one step.
- **Display:** the sold-as line with its components nested on the order page and the combined order page. Pick,
  pack and QA screens show only the components, with no pack hint. Kit and Part of columns on the order-items CSV.
- History entries for resolutions and corrections, and audit for kit changes.

**Out (later or never):**
- **Adding kits or items to orders the customer didn't buy:** that's `inserts`.
- **Nested kits** (a kit as a component of another kit). Components are products or variations only.
- **Per-order component lists** typed in by hand. A correction picks an existing kit or **Ship as sold**.
- **Pick groups on the pack:** pick groups match components (the gallons), never the sold-as line.
- **Creating kits on sync** without an Admin: new pack products show up as suggestions and wait for an Admin.
- **Writing anything to WooCommerce.** The store keeps its pack line. Woo push stays tracking and status only.
- **Stock:** Woolrus doesn't count stock. Resolving a pack doesn't change any product's stock.
- **Packs sold** as a report. Finance gets the count from WooCommerce, and from the kit column in the order-items
  CSV. That CSV lists each sold-as line followed by its own components, whose **Part of** column is the pack's SKU.

## Design

### Model (`packages/core/src/kits/`)

- `Kit`: `name` (unique among active kits), `sourceProductId?`, `sourceVariationId?` (at most one of the two; each
  unique among active kits), `version` (starts at 1, +1 on each component change: what a line records as having
  built its components), `revision` (starts at 1, +1 on every save, archive and restore: the editor's optimistic
  check, so a stale editor can't undo another Admin's rename or source), `archivedAt?`, timestamps.
- `KitComponent`: `kitId`, `productId`, `variationId?`, `quantity` (1…99), `position`. The same product and
  variation appear at most once in a kit. A component can't be the kit's own source.
- `OrderItem` gains:
  - `soldAsId?`: a component line points at its sold-as line (`onDelete: Cascade`, so removing the sold-as line
    removes its components).
  - `kitId?` and `kitVersion?`: on a sold-as line, the kit and the version that built its components.
  - `kitResolution?` (`AUTO | MANUAL`): on a line that matches a kit source or was corrected. `MANUAL` with
    `kitId = null` is **Ship as sold**.
  - `wooLineItemId` becomes **nullable**. Component lines have none. Postgres allows any number of nulls under the
    existing unique index.
- **Sold-as line:** `kitId IS NOT NULL`. It never has a pick status, packed units, QA units, lots, voids or quality
  issues. It keeps the store's name, SKU, quantity and price untouched.
- **Component line:** `soldAsId IS NOT NULL`. Its name, SKU and image come from the component's product or
  variation at resolution time, like a store line. Its `unitPriceCents` is the sold-as line's price split across its
  units (see *Customs*). `metaData` records `{ kitId, kitVersion }`.

### The floor-line rule (`packages/core/src/workflow/floor-lines.ts`)

There is no shared helper today. The rule "a missing product counts as physical" is copied in about fifteen places
(gates, picking, packing, QA, queue SQL, combine, zones, customs, lots, exports, UI). This module adds **one** rule
and moves every copy onto it:

```ts
/** A line the floor picks, packs and QAs: a physical product that isn't a kit's sold-as line. */
export function isFloorLine(line: { kitId: string | null; product: { physical: boolean } | null }): boolean {
  return line.kitId === null && (line.product?.physical ?? true);
}
/** The same rule for raw SQL over `order_items oi LEFT JOIN products p`. */
export const floorLineSql = Prisma.sql`oi.kit_id IS NULL AND COALESCE(p.physical, true)`;
```

The existing helpers (`isWorkLine`, `isWork`, `isPhysical`, `workLines`, `verifiableLines`) call it. The order page
and pack drawer get `floor: boolean` on the line DTO instead of reading `physical`.

- **Gates** (`workflow/gates.ts`): picked, packed and items verified look at floor lines only. `isAllVoided` ignores
  sold-as lines, so an order whose components are all voided counts as all voided.
- **Zone rules and priority rules** still match SKU and name on **every** active line, sold-as lines included, so an
  existing rule on `BASE1548F` keeps working. Item quantity and order weight use floor lines, so they count the
  gallons.
- **Pick groups** use floor lines, so a *Bases* group sees the gallons.

### Resolution (`kits/resolve.ts`)

`resolveLines(tx, orderId, { lineIds?, now })` is the only writer of component lines. For each store line it's
given (all of the order's store lines by default):

1. **Skip** a line with `kitResolution = MANUAL`.
2. **Find** the active kit whose source is the line's variation, else the line's product. None: the line has no
   components and `kitId`/`kitResolution` are cleared.
3. **Rebuild** the line's components: delete its component lines, create one per kit component, and set `kitId`,
   `kitVersion` and `kitResolution = AUTO`.
4. **Skip** when nothing would change (same kit, same version, same quantity), so a re-run writes nothing.

It is called from:

- `createLines` (`sync/lines.ts`), after every store line is in. Import resolves before `placeNewOrder` reads the
  lines, so zone rules see the gallons' weight.
- `writeLineChanges` (`sync/apply.ts`), for added and re-quantified lines. A removed sold-as line takes its
  components with it (cascade).
- The re-resolution job and the per-order correction (below).

Every rebuild writes an audit row `orderItem.kitResolve` (system actor for imports and jobs) with the kit, version
and component quantities before and after.

### Which lines can change

A sold-as line is **resolvable** when its order is `PENDING` with no live claim, **and** none of its components has
been picked, packed, QA-verified, voided, or given a quality issue or note. This is `isUntouched`
(`sync/changes.ts`) narrowed to one line's components: an order note elsewhere on the order doesn't block it.

- A line that isn't resolvable keeps its components. When its kit changes, the line is **out of date**
  (`kitVersion ≠ kit.version`, or its kit is archived, or a new kit now matches its source). The order page says so
  to Admins. Nothing else happens. The Admin can unpick, void or re-pick the old way.

### Store changes (amends `store-sync`)

- `reconcileKnownOrder` diffs **store lines only** (`wooLineItemId IS NOT NULL`). Component lines are never "removed
  in the store".
- An untouched order applies line changes in place as today, then re-resolves the lines that changed.
- On a worked order, the existing review applies. `unabsorbable` (`sync/review.ts`) judges a sold-as line by its
  components: lowering or removing it is blocked when it would take a component below its picked or packed
  quantity, or when a component has voids, notes, issues or returns. A raised quantity on a sold-as line past
  Packing is blocked like any added units.
- Lowering a sold-as line that isn't resolvable but whose components allow it lowers each component by the same
  ratio.

### Re-resolution (`kits/jobs.ts`)

Creating, editing components, archiving or restoring a kit enqueues `kits.reresolve` with the kit's source. The
job walks the open orders with a store line on that source, in pages of 100. Each order is handled in its own
transaction under the order lock, and the job skips lines that aren't resolvable. It is idempotent, so a retried or
duplicated job does nothing new. Renaming a kit doesn't enqueue anything. A combined-group member is handled under
the group's lock, like any other line change.

### Per-order correction (`kits/correct.ts`)

`setLineKit(db, actor, { orderItemId, kitId | null, reason, expectedVersion })`: Admin only, on a resolvable
store line. It sets `kitResolution = MANUAL` and the chosen kit (or none for **Ship as sold**), rebuilds the
components and bumps the order version. It is audited as `orderItem.kitChange` with the reason. **Reset to
automatic** clears `MANUAL` and resolves as at import; its audit row records what that resolved to (`AUTO` with
the matching kit, or no kit and no resolution when none matches).

### Customs, prices and weights

- A component line's `unitPriceCents` splits the sold-as line's price over its component units in proportion to
  each component product's own store price. With no prices, it splits evenly. Prices are whole cents per unit,
  so one pack's price is split and the remainder goes to the first component, rounded to the nearest cent when it
  doesn't divide by that component's units per pack. The components can then differ from the sold-as total by a
  few cents, which is accepted (decision 8). Example: 4-pack at $219.96 → four gallons at $54.99; at $219.97 → four
  gallons at $54.99 (total $219.96).
- Customs (`shipping/customs.ts`) reads the component's product: its HS code, origin, description and weight. A
  sold-as line never appears in customs.
- Box suggestion, weight estimates, cart weight and zone weight already read each line's product or variation, so
  they use the gallon once the floor-line rule excludes the pack.
- Carrier rate items list the components.
- The freight invoice renders the store payload, so it still shows the pack the customer bought. Its weight lookup
  keeps using the sold-as line's product.

### Lots (amends `lumexia`)

`needsLot` and `isSample` are decided on the component's product, so a gallon needs a lot when its Lumexia item
does, whether or not the pack product is linked.

### Suggestions (`kits/suggest.ts`)

Store products with no active kit whose name matches `(\d+) ?Pack` (N = the number) are listed under **Packs without
a kit**. The suggested component is the product with the same SKU stem (the SKU minus its trailing size letters,
e.g. `BASE1548F` → `BASE1548`, `MP-004P3` → `MP-004`) whose weight × N is closest to the pack's weight, excluding
samples (`isSample`). Example: `MP-004P3` (1056 oz, N = 3) → `MP-004B` (368 oz). No candidate: no suggestion, and
the Admin picks one. Nothing is created without the Admin saving.

**Create all suggested kits** (`kits.createSuggested`) takes the ticked suggestions as `{ sourceProductId,
sourceVariationId?, componentProductId, componentVariationId?, quantity }` and creates one kit per entry in one
transaction, named after the source product. Each entry is re-checked on the server against the same rules as
`kits.create` (and against a kit created since the list loaded). An entry that fails is skipped and reported with
its reason, and the rest are still created. Each created kit is audited as `kit.create` with `bulk: true`, and one
`kits.reresolve` job is enqueued per created kit. The result lists created and skipped entries.

### UI

- **Settings → Kits** (Admin): active kits (name, source, components, open orders affected) with archived kits
  behind a toggle, **Packs without a kit** with suggestions, and the kit editor (name, optional source product or
  variation search, components with quantity, reorder). Saving shows how many untouched orders will update and how
  many in-progress orders will be marked out of date: `kits.create`, `kits.update`, `kits.archive` and
  `kits.restore` return the kit with `impact { willUpdate, markedOutOfDate }`, counted on the save's transaction.
  It counts open orders with an automatically resolved store line the save changes (a line the kit built, or one its
  source now resolves to it): a pending, unclaimed, unworked line will update, any other is marked out of date. A
  `MANUAL` line counts as neither, and a rename counts nothing. **Create all suggested kits** returns the total.
- **Order page** (`orders/[id]/order-view.tsx`) and the combined order page: a sold-as line shows "bought as a
  pack", with its components indented beneath it, each with its own pick status. A menu on the sold-as line
  (Admin, resolvable lines only): **Change resolution…** (kit picker plus **Ship as sold**, with a reason) and
  **Reset to automatic**. An out-of-date badge with an explanation.
- **Packs without a kit:** **Create all suggested kits** opens a review dialog listing every suggestion (pack,
  suggested component and quantity, open orders), all ticked, with **Untick all**. Rows without a suggestion aren't
  listed. Confirming shows "16 kits created, 1 skipped" with each skip's reason.
- **Pick, pack and QA cards** show component lines like any other line, with no pack hint. Where the pack came from
  is shown only on the order page.
- All strings in `en` and `es`.

### API (oRPC, `packages/contracts/src/kits.ts`)

`kits.list`, `kits.get`, `kits.create`, `kits.update` (name, source, components; optimistic `expectedRevision`),
`kits.archive`, `kits.restore`, `kits.suggestions`, `kits.createSuggested`, `orders.setLineKit`, `orders.resetLineKit`. The order DTO's line
gains `floor`, `soldAsId`, `kit { id, name, version, outOfDate }` and `resolution`.

### Permissions

`kit.manage` (Admin) for every `kits.*` procedure and both order procedures. Each procedure gets an allowed and a
forbidden test.

### History (amends `order-activity`)

New actions in `activity/actions/store.ts`: `orderItem.kitResolve` (system, shown as "Resolved 2 × 4 Pack into 8 ×
Gallon") and `orderItem.kitChange` ("Isaac changed 4 Pack to Ship as sold: reason"). Kit edits are audited as
`kit.create`, `kit.update`, `kit.archive` and `kit.restore`, which aren't order-scoped.

### Schema additions (to approve with this spec)

- New tables `kits` and `kit_components` as above, with a partial unique index on each source column `WHERE
  archived_at IS NULL`, and `CHECK (quantity BETWEEN 1 AND 99)`. Hand-written: `CHECK (source_product_id IS NULL OR
  source_variation_id IS NULL)`. `kits.revision` (int, default 1) came with the review fixes.
- `order_items`: `woo_line_item_id` becomes nullable. New `sold_as_id` (self FK, cascade), `kit_id` (FK, restrict),
  `kit_version`, `kit_resolution` (enum `kit_resolution`). Hand-written CHECKs: a line with `sold_as_id` has no
  `woo_line_item_id` and no `kit_id`, and a line with no `woo_line_item_id` has a `sold_as_id` (until `inserts`
  widens it).
- `KitComponent.productId` and `variationId` restrict delete. Store sync never deletes products today, and it must
  keep it that way.

### Files expected to change

`packages/db/prisma/schema/{catalog,orders}.prisma` and a migration; `packages/core/src/kits/*` (new);
`packages/core/src/workflow/floor-lines.ts` (new) and every copy of the physical rule listed above;
`packages/core/src/sync/{lines,apply,changes,review}.ts`; `packages/core/src/shipping/customs.ts`;
`packages/core/src/activity/actions/store.ts`; `packages/core/src/reporting/exports.ts`;
`packages/contracts/src/{kits,orders}.ts`; `apps/web/src/server/router.ts`; `apps/worker` (job registration);
`apps/web/src/app/(app)/settings/kits/*` (new); the order, combined order, pick, pack and QA views; `en.json`,
`es.json`; seed (two kits and a pack order).

## Success criteria

1. **Import:** an order with 2 × `BASE1548F` and an active 4-pack kit is stored with the sold-as line (quantity 2,
   store price) and one component line (gallon × 8) in the same transaction. A zone rule on order weight sees the
   gallons' 8 × 160 oz, not 2 × 608 oz.
2. **No kit:** with no kit for `BASE1548F`, the line is a plain floor line, as today.
3. **Floor rule:** the picked, packed and items-verified gates ignore sold-as lines and require the components.
   One test per gate, plus a test that every former copy of the physical rule now goes through `isFloorLine` (or
   `floorLineSql`) and treats a sold-as line as off the floor.
4. **Packing:** 8 gallons can be split 5 + 3 across two packages. The box suggestion and weight estimate use the
   gallon's weight and size.
5. **Customs:** an international order with a 4-pack at $219.96 has customs lines for the gallon at $54.99 each and
   the gallon's HS code. Components with different prices split by price share. The total equals the sold-as line
   total when the price divides evenly, and is within a few cents of it otherwise.
6. **Re-resolution:** creating a kit updates every untouched order containing its source, and leaves an order with
   a picked component unchanged but marked out of date. Running the job twice writes nothing the second time.
7. **Correction:** an Admin can set **Ship as sold** or another kit on a resolvable line, with a reason. It is
   refused on a line whose components were picked (`errors.kits.lineStarted`), refused for a non-Admin, and
   survives a later kit edit and job run. **Reset to automatic** restores the kit.
8. **Store changes:** on an untouched order, the store raising the pack quantity from 2 to 3 makes 12 gallons, and
   removing the pack removes its gallons. On a picked order, the change is flagged for review, and Apply is refused
   when it would drop a component below picked.
9. **Diff:** component lines never appear as removed lines in a store change summary.
10. **Lots:** a gallon linked to a lot-tracked Lumexia item needs a lot even when the pack product isn't linked.
11. **Suggestions:** `BASE1548F` (608 oz, "4 Pack") suggests 4 × `BASE1548G`, and `MP-004P3` suggests 3 ×
    `MP-004B`. A pack with a kit isn't listed. **Create all suggested kits** with 3 entries, one of which now
    conflicts with a kit created since, creates 2 kits, skips 1 with its reason, enqueues 2 re-resolution jobs, and
    is forbidden for a non-Admin.
12. **Kit rules:** two active kits can't share a source; a component can't be the kit's source; a kit needs 1…20
    components with quantities 1…99; an archived kit stops resolving new imports.
13. **History:** the order's History tab shows the resolution at import and any correction, with actor and reason.
14. **UI (Playwright, desktop and tablet):** Admin creates a kit from a suggestion, then an imported 4-pack order is
    picked as gallons (no pack hint on the pick card), packed into two boxes and shows "bought as a pack" on the
    order page.
15. Green checks pass; `en` and `es` have identical keys.

## Assumptions

1. A pack is always its own store product or variation, never a quantity-discount rule on the single gallon.
   Confirmed in the dev catalog (16 `…F` four-packs, one `…P3`).
2. Store sync never deletes product rows (verified: no delete in `packages/core/src/sync`), so kit components can
   restrict delete.
3. The store price on a pack line is what customs should declare across its components.
4. Finance's pack count comes from WooCommerce. Woolrus only needs to keep the sold-as line.
5. A sold-as line can't be voided directly. Voids act on its components, and a refund on the pack shows in the
   store's refund total as today.

## Decisions (2026-12-03)

1. The store's pack line stays on the order as a **sold-as** line, and the floor works **component** lines under it.
   Store-facing things (diff, invoice, Woo push) keep seeing the store's lines.
2. Creating or changing a kit re-resolves **untouched** lines only. Lines already worked keep their components.
3. Kits can be Woolrus-only (no source). Putting them on orders is `inserts`, a separate module that never touches
   WooCommerce.
4. Corrections pick a kit or **Ship as sold**, and are never overwritten automatically. No hand-typed component
   lists for a single order.
5. Pick groups match components (the gallons), not the sold-as line.
6. Where a component came from ("From 2 × 4 Pack") shows only on the order page; pick, pack and QA stay plain.
7. Admins can create every suggested kit in one step, after reviewing the list. Kits are never created without an
   Admin confirming.
8. A pack price that doesn't divide into whole cents per component is rounded, so customs values may differ from
   the store total by a few cents. Splitting a component into two lines a cent apart was rejected: pickers would see
   two cards for one item (2026-12-03, #301).

### Review fixes (2026-12-03)

The code review of the built module (#299–#306) led to these, all on the `kits` branch:

9. A kit has a `revision` for the editor's optimistic check, separate from `version`. A rename or new source used
   to leave `version` alone, so a stale editor could undo it; `version` still means only "what built a line's
   components", so a rename doesn't mark lines out of date.
10. Saving, archiving and restoring a kit return its impact (see *UI*), and Create all suggested kits the total.
11. A double-submitted create (one kit or Create all suggested kits) answers with the first call's stored result.
    Only the kit indexes map to kit refusals; any other unique violation stays an error.
12. Re-resolution compares components by product and variation, not row order, so a re-run never rebuilds an
    unchanged kit whose component lines share a creation time.
13. Store-facing output stays on store lines: a purged order's invoice bills the pack, not its components, and the
    customs list of products on international orders leaves sold-as lines out.
14. The order-items CSV puts each pack's components right after it, with a **Part of** column.
15. Gate and zone-rule lines name the floor-line flag `floor`, not `physical`.

## Open questions

None. The three draft questions were answered on 2026-12-03 (decisions 4–6).
