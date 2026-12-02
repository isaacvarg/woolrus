# Spec: `combined-orders`

**Milestone:** M7 · **Depends on:** `workflow` (transitions, gates, claims, holds), `zones` (one flow per group),
`store-sync` (Woo changes on a member), `picking`, `packing`, `qa`, `carriers`, `shipping` (each made group-aware),
`order-activity` (history entries) · **Used by:** — · **State:** in progress (spec approved 2026-12-01; tickets #262–#273) · **Issue:** [#260](https://github.com/isaacvarg/woolrus/issues/260)

Project-wide commands, structure, code style, testing levels and boundaries are in [`../../SPEC.md`](../../SPEC.md);
this spec only adds what is specific to `combined-orders`.

## Objective

Let an Admin **combine** orders that go to the same address, so the warehouse picks them together, packs them
into the same box(es) and ships them on one label. For admin purposes they **stay separate orders**: each keeps
its own Woo order, line items, notes, issues, history and Woo push.

Today a customer who places two orders an hour apart gets two boxes and two labels. Staff spot this by eye and
work around it outside Woolrus. With this module, Woolrus suggests the orders that could be combined, and the
floor sees one unit of work.

- **SRS:** none. This is a new capability (beyond v1). It extends FR-WF-\* (state machine, queues), FR-PICK-\*,
  FR-PACK-\*, FR-QA-\* and FR-SHIP-\*.
- **Users:** Admins combine and split orders. Pickers, packers, QA and shippers work the combined order as one
  unit.
- **Background:** design questions answered 2026-12-01 (see *Decisions*).

### User stories

1. As an Admin, I open **Combine suggestions** and see that #1234 and #1240 (both Pending, same address, same
   zone) can be combined. I click **Combine**. Both now show a **Combined** badge.
2. As a picker, I see one row for the combined order in Pending. Its pick list has the lines of both orders, and
   two lines for the same product show as one line with the total quantity.
3. As a packer, I pack every item of both orders into one box. QA verifies it, one label is bought, and Ship
   completes both orders. Each Woo order gets the same tracking number.
4. As an Admin, I open #1234 and see "Ships with #1240" (and #1240 says "Ships with #1234"). Both link to the
   **combined order** page, which shows both orders, the shared boxes and labels, and a merged history.
5. As an Admin, I add #1251 to the group while it is already in Packing. The group goes back to Picking for the
   new lines. What was already picked stays picked.
6. As an Admin, I split #1240 out before the label is bought. Its units come out of the shared box, the box is
   flagged for re-weighing, and #1240 carries on alone.

## Scope

**In:**
- `OrderGroup` (the combined order) with a **lead** order and 2…10 member orders; `Order.groupId`.
- An **address key** on each order, and **Combine suggestions** built from it.
- **Combine** (new group, or add to an existing one) and **Split** (one member, or all), any time before a live
  label exists. Admin only, with a reason, audited.
- **Group-aware workflow:** members change status together through one transition that checks the gates against
  the whole group. Claims, holds, resumes and cancels act on the group.
- **Group-aware picking, packing, QA, labels and shipping:** the lead order owns the shared packages and labels,
  which may hold any member's items. Tracking is pushed to every member.
- **Marking:** a Combined badge on queues, All Orders (column and filter), search results and the order page; the
  "Ships with" banner; the combined order page.

**Out (later or never):**
- Combining orders in a **freight**-mode zone. Freight booking, pallets and paperwork stay one order each
  (refused with `errors.combine.freightZone`).
- Combining orders from different zones. Move one with *Move to zone* first.
- Combining or splitting after a live label exists. Void the label first with the existing repack flow.
- Merging anything in WooCommerce. Woo still sees separate orders.
- Combining automatically without an Admin.
- Splitting label cost across members in reports. Spend is booked to the lead order (see *Open questions*).

## Design

### Model (`packages/core/src/combine/`)

**`OrderGroup`**: `id`, `leadOrderId`, `createdById`, `createdAt`, `dissolvedAt`, `version`, `formerMemberIds`
(every order split out, or left as it dissolved, so a dissolved group's page still lists them).
**`Order.groupId`** (nullable): the live group the order belongs to. An order is in at most one live group.

- **Lead order:** the member with the earliest `orderedAt` when the group is formed. The lead owns every
  package and label of the group (`Package.orderId = lead`). A package may hold `PackageItem`s of **any** member's
  `OrderItem`s. The lead's `shipTo`, ship-to check and `rateGeneration` serve the whole group.
- **Members keep everything else:** items, pick state, voids, quality issues, notes, stage events, Woo push
  state. Nothing is copied between orders.
- A group **dissolves** when fewer than two members are left (`dissolvedAt` set, `Order.groupId` cleared on the
  last member). Dissolved groups are kept, so the history can link to them.
- `OrderGroup.version` is the optimistic lock for group actions (combine, split, transitions). Each member's own
  `version` is still bumped on every write, so a stale screen for a single order still gets `errors.workflow.stale`.

### Address key and suggestions (`combine/address-key.ts`, `combine/suggest.ts`)

`addressKey(address)` is a pure function. It joins name, company, address 1, address 2, city, state, postcode and
country after trimming, lower-casing, removing punctuation and collapsing whitespace. US postcodes are cut to 5
digits and `Apt`/`Apartment`/`#` and `Suite`/`Ste` are made the same. It reads the ship-to as resolved from Woo
(`shipToOriginal`) when set, otherwise the Woo shipping address; corrections by the carrier's address check
don't change the key. It is stored on `Order.addressKey`, set at import and recomputed when the ship-to or Woo
address changes.

**Suggestions** (`suggestCombines(db, actor)`, `order.combine`) are sets of 2+ open orders with the same
`addressKey`, in the same non-freight zone, that are not on hold and have no live label. Each set has either:
- at least one **Pending** ungrouped order and another ungrouped order, giving a **Combine** suggestion; or
- an existing group plus a **Pending** ungrouped order, giving an **Add to #lead** suggestion.

A suggestion never holds more than 10 orders: it offers the oldest that fit (keeping a Pending one), and a
full group gets no Add suggestion.

Each suggestion shows the orders, their statuses, item counts, `orderedAt`, and these **warnings**: different
shipping methods, different customer emails, or a member that is past Pending (combining will send it back, see
below). An Admin can **Dismiss** a suggestion. The dismissal is stored per pair of order ids, so it doesn't come
back unless a new order joins the set.

### Combining (`combine/combine.ts`)

`combineOrders(db, actor, { orderIds, groupId?, reason, expectedVersions })` needs `order.combine` (Admin).
It refuses, with an i18n error, when:
- any order is Completed, Cancelled or On hold, or already in a different live group
  (`errors.combine.notCombinable`);
- the address keys differ (`errors.combine.addressMismatch`). An Admin can't override this: fix the ship-to first;
- the orders are in different zones or a freight-mode zone (`errors.combine.zoneMismatch`, `freightZone`);
- any order (or the target group) has a live label (`errors.combine.labelBought`);
- the group would exceed 10 members (`errors.combine.tooMany`).

One transaction locks every order involved with `lockOrders` (id order, so nothing deadlocks) and the group row.
It then:
1. Creates the group, or adds to `groupId`, and picks the lead (the earliest `orderedAt`; the lead of an existing
   group stays the lead).
2. Moves every package of a non-lead member onto the lead: sets `orderId` to the lead and renumbers the lead's
   packages, keeping their contents. Rates go `STALE`.
3. Sets the group's **stage** to the earliest stage of any member (Pending < Picking < Packing < QA < Ready in the
   zone's stage order). A member that is further along goes back to it, through the same back-transition `repack`
   uses: picked quantities and packed units are kept, QA verification and box confirmation are cleared, and rates
   go stale. Claims on every member are released.
4. Writes a stage event (kind `combine`) where a status changed, and an audit row and an activity entry on
   **each** member ("Combined with #1240 by Ana: reason").
5. Calls `notifyOrderChanged` for every member.

### Splitting (`combine/split.ts`)

`splitOrder(db, actor, { groupId, orderId, reason, expectedVersion })` (and `splitGroup` for all members) needs
`order.combine` and is refused when the group has a live label (`errors.combine.labelBought`). In one transaction:
1. Removes the leaving order's `PackageItem`s from the shared packages (lots go with them). Each package that
   changed gets `weightStale`, its box confirmation cleared and rates `STALE`. A package left empty is deleted.
2. If the leaving order is the lead, the next-earliest member becomes the lead and the packages move to it
   (renumbered).
3. **Leaving order:** Pending if nothing was picked, Picking if some was, Packing if all of it was. Its claim is
   cleared and `groupId` set to null.
4. **Remaining group:** if it was in QA or Ready, it goes back to Packing, because the box contents changed.
   Otherwise its stage stays the same. With one member left, the group dissolves and that order carries on alone
   with the packages.
5. Stage events, an audit row and an activity entry on every member, as with combining.

### Group-aware workflow (amends `workflow`)

- `transition` stays the only writer of `Order.status`. When the order has a `groupId`, it runs the **group
  path**. The path locks every member and the group row, checks `OrderGroup.version` (or the member's `version`
  for an old single-order screen), checks the permission, the claim and zone access once, and checks the gate
  against a **group snapshot**. If that passes, it writes the same status, a stage event and an audit row on each
  member, and bumps `OrderGroup.version`.
- `loadGateSnapshot` becomes `loadGateSnapshot(tx, orderId)`, which returns every member's items and the lead's
  non-discarded packages when the order is grouped. The gates (`picked`, `packed`, `verified`, `critical`,
  `shippable`, `noLiveLabels`, …) then work unchanged over the combined items. An open critical issue on any member
  blocks the group.
- **Claims** are written on every member, so the existing claim checks hold wherever one is read.
- **Hold / resume:** holding any member holds the group, with the reason saved on each member. Resume resumes the
  group.
- **Cancel:** cancelling a grouped order means *split, then cancel* in one action. It is Admin-only and refused
  after a label, like any split.
- **Store changes (amends `store-sync`):** a Woo cancellation or external change on a member always puts the
  **whole group** on hold (`systemActor`, `CANCELLED_IN_STORE_REASON` or the change reason). It never auto-cancels,
  even when the member is untouched. An Admin then splits it or applies the change. Apply refuses a new
  shipping address whose address key no longer matches the lead's (`errors.combine.addressMismatch`): split first.
- `forceStatus` (Admin) applies to the group.

### Queues and lists

- `listQueue` returns **one row per group**: the lead order's row, with `combined: { groupId, numbers[] }`,
  summed item and unit counts, the highest priority of any member and the earliest `orderedAt` for SLA and late
  flags. `queueCounts` counts a group once.
- "Next order" (picking, packing) hands out the group as one unit.
- All Orders keeps one row per order, so admins see every order. It adds a **Combined** column that links to the
  group, and a filter (Combined / Not combined). Search on any member number finds the order.
- **Batch picking:** a group takes **one slot** (one tote). Each member is still a `PickBatchOrder` row, sharing
  the slot. `@@unique([batchId, slot])` is replaced by a hand-written check that only members of the same group
  share a slot. Suggested batches treat the group as one order.

### Picking (amends `picking`)

- The pick view of a grouped order lists the lines of every member. Lines for the **same product and variation**
  across members show as one **aggregated line** with the total quantity. Each line carries small order chips
  (#1234 ×2, #1240 ×1). Lines whose line meta differs (Woo line attributes: colour, monogram) stay separate; packing
  uses the same key and also keeps a substituted line apart.
- A scan or tap on an aggregated line goes to the member lines in order (lead first, then by `orderedAt`), filling
  each before the next. Un-picking goes in reverse.
- **Out of stock / substituted** apply to one member line. On an aggregated line the picker first chooses which
  order (a pick-the-order sheet). If only one member line is left, it goes straight there.
- `completePick` completes the group (one transition) once the group gate passes.

### Packing (amends `packing`)

- `lockForPacking`, `unassignedByLine`, `packUnits`, `packRemaining`, `unpackUnits` and `scanIntoPackage` take
  the **group's** items when the order is grouped, rather than checking `orderItem.orderId === package.orderId`.
  The rule becomes: the item's order is the package's order, or a member of its group.
- Unassigned items aggregate the same way as in picking, and a scan fills member lines in the same order. Packed
  lines in a package show their order chip.
- Package numbering, weights, box suggestion, checks (SPEC-packing A1) and lots (SPEC-lumexia) work unchanged over
  the shared packages.

### QA, rates and labels (amends `qa`, `carriers`)

- Rates and labels are per **lead** package, as today. The shipment uses the lead's `shipTo`. Its reference is
  the lead number plus `+N` (e.g. `1234+1`), so the label shows it is combined (see *Open questions*).
- Customs is built from the package's items, so it already covers every member's items.
- QA item verification shows the order chip on each line. Everything else in QA is unchanged.

### Shipping and Woo push (amends `shipping`)

- The Ready queue shows the group once. **Ship** completes every member in one transaction and enqueues one Woo
  push per member (`singletonKey: orderId`, as today).
- `numberedLabels(orderId)` reads the **group's** labels for a member, so every member pushes the same tracking
  numbers. Each member also gets a private Woo order note: "Shipped together with order #1240". Push state,
  retries and failures stay per order.
- Merged label PDFs and repack/void work on the lead's packages. Repacking from Ready sends the whole group back to
  Packing.

### UI

- **Combine suggestions** (Admin): `/orders/combine`, linked from All Orders with a count badge. It lists the
  suggestions with their warnings, and each has **Combine** / **Add** / **Dismiss**. Combine asks for a reason
  (prefilled "Same address").
- **Order page** (`orders/[id]`): a **Combined** badge in the header and a banner: "Ships with #1240 (and #1251).
  View combined order". On a member, the Shipping tab shows the lead's packages and labels, read-only, with a link.
  Admin actions: **Add orders…** and **Split from group**.
- **Combined order page** (`/orders/combined/[groupId]`): the group status, the members (number, customer, items,
  issues, Woo push state, link), the shared packages and labels, every member's items grouped by order, and a
  merged history (each entry tagged with its order). Actions: hold, resume, add, split one, split all. A dissolved
  group's page shows its members and history, read-only.
- **Queues:** a **Combined** badge (with the member count) next to the number, with a tooltip listing the numbers.
- Every string is in `en` and `es`.

### API (oRPC, `packages/contracts/src/combine.ts`)

`combine.suggestions`, `combine.dismiss`, `combine.combine`, `combine.split`, `combine.splitAll`,
`combine.get` (the combined order view). `QueueRow`, `OrderListRow` and `OrderView` gain
`combined: { groupId, leadOrderId, numbers } | null`.

### Permissions

| Permission | Roles | Allows |
|---|---|---|
| `order.combine` | Admin | Suggestions, dismiss, combine, split, split all |
| `order.read` (existing) | everyone who can open orders | The combined order page and the banner |

### Schema additions (to approve with this spec)

- `OrderGroup` table (above). `orders.group_id` (nullable FK, indexed) and `orders.address_key` (text, indexed
  with `zone_id` and `status`), backfilled for open orders.
- `CombineDismissal (order_a_id, order_b_id, dismissed_by_id, dismissed_at)`, unique on the pair, with
  `order_a_id < order_b_id`.
- `pick_batch_orders`: replace the `(batch_id, slot)` unique with a hand-written constraint trigger that allows a
  shared slot only within one group.
- Hand-written: a CHECK that a dissolved group has no orders pointing at it (enforced by trigger), kept with the
  init migration's other constraints.

### Files expected to change

`packages/core/src/combine/*` (new); `workflow/service.ts`, `gates.ts`, `claims.ts`, `queries.ts`;
`picking/service.ts`, `complete.ts`, `batches.ts`, `suggest.ts`; `packing/service.ts`, `queries.ts`,
`complete.ts`; `qa/purchase.ts`; `carriers/rates.ts`; `shipping/ship.ts`, `woo-push.ts`; `sync/apply.ts`,
`sync/orders.ts` (address key); `contracts/src/combine.ts`, `orders.ts`; `apps/web/src/app/(app)/orders/**`, the
queue table, pick and pack screens; `packages/i18n` messages; Prisma schema and a migration.

## Success criteria

Each is an integration test in `packages/core` unless marked **e2e**.

**Suggestions**
1. Two Pending orders whose ship-to differs only in case, punctuation, `Apt`/`#` or a ZIP+4 get the same
   `addressKey` (unit), and appear as one suggestion.
2. Orders in different zones, in a freight zone, on hold, with a live label or Completed are never suggested. A
   dismissed pair isn't suggested again, but it is when a third matching order arrives.
3. A Pending order that matches an existing group is suggested as **Add to #lead**.
4. Warnings show for a different shipping method, a different email and a member past Pending.

**Combine / split**
5. Combining picks the earliest order as lead, moves members' packages to the lead (renumbered), and sets every
   member to the earliest stage. Picked and packed units are kept, and QA and box confirmation are cleared.
6. Combining is refused for each listed reason with its error key. A stale version gives `errors.workflow.stale`.
   Combining is forbidden for non-Admins.
7. Splitting removes the leaving order's units from shared boxes (weight flagged, rates stale, empty box deleted),
   sets the leaving order's status from its pick progress, sends a group in QA/Ready back to Packing, and dissolves
   a group left with one member.
8. Splitting the lead passes lead and packages to the next-earliest member.
9. Combining or splitting with a live label is refused. After voiding the label, it is allowed.
10. Every combine and split writes an audit row and an activity entry on each member.

**Workflow**
11. A transition on any member moves every member, with one stage event each. A gate failing on one member's items
    (under-packed, unverified, open critical issue) blocks the whole group.
12. Holding one member holds the group, and resume resumes it. Cancelling a member splits it, then cancels it.
13. A Woo cancellation on an untouched member puts the group on hold (it does not cancel). A Woo edit does the same.
14. `listQueue` and `queueCounts` show a group once, with summed counts, the highest priority and the earliest date.
    "Next order" claims the whole group.

**Floor**
15. Picking an aggregated line fills the lead's line first, then the next member's. Out of stock on an aggregated
    line asks which order.
16. A package of the lead accepts a member's units, rejects units from an order outside the group
    (`errors.packing.lineNotPackable`), and the `packed` gate passes only when every member's lines are packed.
17. A batch with a group gives the group one slot. Two unrelated orders can't share a slot.

**Ship**
18. Ship completes every member. Each member's Woo push sends the shared tracking numbers and the "Shipped
    together with" note, and a failure on one member retries only that one.

**UI (e2e)**
19. An Admin combines two suggested orders. Both order pages show "Ships with" the other, and the combined page lists
    both with the shared package.
20. On the tablet, a picker sees one Pending row with the Combined badge, picks both orders' items on one screen,
    and a packer packs them into one box.

## Assumptions

1. Two orders going "to the same place" means the same normalized ship-to, **including the recipient name**. The
   same street with a different name isn't suggested, but an Admin can still combine them if the keys match after
   the name is fixed in the ship-to.
2. Combining is always an Admin's choice. Suggestions never act by themselves.
3. One label (or one set of boxes) per group is the point of combining, so per-member boxes inside a group are not
   supported.
4. The lead's ship-to is the address of record for the group. Members' own ship-to checks are not run while they
   are grouped.
5. 10 members is a safe ceiling. Real groups are expected to be 2–3 orders.

## Decisions (2026-12-01)

1. **The lead order owns the shared packages and labels.** We chose this over packages owned by the group,
   because it keeps packing, rates, QA, labels and reports almost unchanged.
2. **Members move as one unit** through every stage. We chose this over picking separately and packing together.
3. **Combine and split any time before a live label.** A member that is further along goes back to the group's
   earliest stage. A split takes the leaving order's units back out of the boxes.
4. **Suggestions match on the normalized address in the same zone.** The customer's email doesn't have to match;
   a differing shipping method or email is a warning.

## Open questions

1. **Label reference:** the lead number plus `+N` (`1234+1`), or every number (`1234/1240`), which can exceed a
   carrier's reference length?
2. **Customer-facing note:** should Woo also get a *customer* note ("your orders #1234 and #1240 ship together"),
   or only the private note?
3. **Spend reporting:** keep label cost on the lead order, or split it across members by weight or units?
4. **Shipping charged:** if both orders paid for shipping, should the combined order page show the total charged
   against the label cost?
5. **Notification:** should a new Pending order that matches an existing order or group show a toast or dashboard
   card for Admins, or is the count badge on All Orders enough?
