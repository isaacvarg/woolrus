# Spec: `inserts`

**Milestone:** M8 · **Depends on:** `kits` (Woolrus-only kits, component lines, resolvability), `zones` (zone
conditions, freight), `picking` (pick groups as a condition), `order-activity` (history entries) · **Used by:** — ·
**State:** planned · **Issue:** [#298](https://github.com/isaacvarg/woolrus/issues/298)

Project-wide commands, structure, code style, testing levels and boundaries are in [`../../SPEC.md`](../../SPEC.md);
this spec only adds what is specific to `inserts`. It builds on [`SPEC-kits.md`](SPEC-kits.md).

## Objective

Let an Admin put things in boxes that the customer didn't buy: a seasonal **sample pack**, one sample of a new
product, a flyer. An **insert rule** says what to add (a kit or a single product), to which orders (every order, a
random share, orders matching filters, first orders only) and how many at most (caps). Woolrus adds the item to
matching orders as **inserted lines** that the floor picks, packs and QAs like any other line.

Inserts live only in Woolrus. WooCommerce never sees them: no line, no note, no stock change.

Today staff remember to drop samples in by hand, so some orders get them twice and some never do, and nobody knows
how many went out.

- **SRS:** none. This is a new capability (beyond v1). It amends FR-SYNC-\* (import), FR-PICK-\*, FR-PACK-\*,
  FR-QA-\* (inserted lines are floor lines) and FR-SHIP-13 (customs).
- **Users:** Admins write insert rules and add or remove an insert on one order. Floor staff see inserted lines as
  ordinary lines.
- **Background:** design questions answered 2026-12-03 (see *Decisions*).

### User stories

1. As an Admin, I open **Settings → Inserts** and create the rule **Autumn samples**: add 1 × *Autumn sample pack*
   (a Woolrus-only kit of five 4 oz samples) to **every order**, from Sept 22 to Nov 30, declared on customs at $1
   per sample. I save. Woolrus says "Applies to 31 open orders now."
2. A new order arrives. It has the five samples as extra lines, under "Autumn sample pack — added by *Autumn
   samples*". The picker picks them like any other line. The packer packs them. QA checks them.
3. I create **New Shea Butter Base sample**: 1 × `BASE1700S`, to **10 %** of orders whose **order total ≥ $75**,
   **at most 20 per week**, and only while the store says it's **in stock**. Woolrus decides once for each order and
   records why ("added", "not picked this time", "weekly cap reached").
4. I create **Welcome flyer**: 1 × *Welcome flyer*, **first orders only** (no earlier order with that email in
   Woolrus), **not freight**, and marked **don't combine with other inserts**.
5. An order matched *Autumn samples* but the customer asked for no samples. Before picking, I open the order and
   **Remove** the insert, with a reason. A later rule change doesn't bring it back.
6. A VIP customer's order should get the Shea sample anyway. I choose **Add insert…** on the order, pick the kit or
   product and quantity, and give a reason.
7. On an order going to Canada, the customs form lists the five samples at $1 each. The customer still paid $0.
8. In the order-items CSV, inserted lines show which rule added them, so I can count how many Autumn packs went out.

## Scope

**In:**
- **Insert rules:** a name, enabled, an optional date window, **what to add** (an active kit, or a product or
  variation) with a quantity, **conditions** (all optional, all must hold), **chance** (1–100 %), **first order
  only**, **caps**, **don't combine**, and a **customs value per unit**. Rules can be archived and restored, never
  deleted.
- **Conditions:** the shared rule conditions (line item SKU or name, shipping method, item quantity, order weight)
  plus order total, ship-to country, zone, and pick group.
- **Evaluation at import:** in the import transaction, after kit resolution and zone placement. Every enabled rule in
  its window is decided once per order, and the decision is recorded (added or the reason it wasn't).
- **Inserted lines:** a kit insert becomes an inserted sold-as line with its components (as in `kits`), and a product
  insert becomes one inserted floor line. Both cost $0, have no store line id, and carry their rule.
- **New and changed rules:** enabling a rule, or widening its conditions or window, evaluates it on **untouched**
  open orders that haven't been decided for it. Already-decided orders keep their decision.
- **Per-order add and remove:** an Admin adds an insert by hand, or removes one, on a line nobody has worked, with a
  reason. Removing records the decision so the rule doesn't add it again.
- **Customs:** inserted lines are declared at the rule's customs value per unit (per component for a kit).
- **Display:** the order page groups inserted lines under "Added by *rule*" (or "Added by *person*"). The combined
  order page shows them too. Pick, pack and QA show them as ordinary lines. The order-items CSV gains an **Insert**
  column.
- History entries and audit for decisions, manual adds and removes, and rule changes.

**Out (later or never):**
- **Anything in WooCommerce:** no line, note, total or stock change.
- **Stock counting:** Woolrus doesn't decrement stock. "Only while in stock" reads the store's last synced stock, and
  the store doesn't see inserts, so a cap is the real limit (see Assumptions).
- **Inserts that depend on another insert** ("add B only if A was added"). "Don't combine" is the only interaction.
- **Customer-facing messages** about the insert.
- **Reports** beyond the CSV column (e.g. a sample-pack dashboard).

## Design

### Model (`packages/core/src/inserts/`)

- `InsertRule`:
  - `name` (unique among active rules), `enabled`, `archivedAt?`, `revision` (+1 on every save, the editor's
    optimistic check, as in `kits`).
  - **What:** `kitId?` or `productId?` + `variationId?` (exactly one of kit or product), `quantity` (1–20).
  - **When:** `startsAt?`, `endsAt?` (dates, inclusive, in the browser's time zone when entered; stored as instants).
  - **Who:** `conditions` (JSON, 0–5 of `InsertRuleCondition`), `chancePercent` (1–100, default 100),
    `firstOrderOnly`.
  - **How many:** `maxPer24h?`, `maxPer7d?`, `maxTotal?` (each ≥ 1), `onlyInStock` (default false).
  - **Combining:** `exclusive` (don't combine with other inserts).
  - **Customs:** `customsValueCents` (0–10 000 per unit, default 100).
  - `position` (evaluation order; also the tie-break for `exclusive`).
- `InsertDecision` (one per order per rule, unique `(orderId, ruleId)`): `outcome` (`ADDED | NOT_MATCHED | CHANCE |
  CAP | OUT_OF_STOCK | EXCLUSIVE | REMOVED`), `decidedAt`, `orderItemId?` (the inserted line when added), and for
  `REMOVED` the actor and reason. `CAP` records which cap. Decisions are never re-rolled, so a 10 % rule stays at
  10 %.
- `OrderItem` gains `insertRuleId?` (FK, restrict) and `insertedById?` (a person, for manual adds). An **inserted
  line** has no `wooLineItemId` and no `soldAsId`, and has `insertRuleId` or `insertedById`. The kits CHECK "a line
  with no store line id has a sold-as line" widens to "… or is inserted" (hand-written). A kit insert's components
  point at the inserted sold-as line through `soldAsId`, exactly as for a store pack.

### Conditions (`contracts/src/rule-conditions.ts`, `core/src/workflow/conditions.ts`)

`InsertRuleCondition` is the shared rule conditions plus four new kinds, added to the shared module so other rules
can use them later:

| Kind | Matches when |
|---|---|
| `lineItem`, `shippingMethod`, `itemQuantity`, `orderWeight` | as for zone and priority rules (item quantity and weight use floor lines) |
| `orderTotal` | the store total is ≥ `minCents` (and ≤ `maxCents` if set) |
| `shipToCountry` | the ship-to country is (or isn't, with `not: true`) one of the listed ISO codes |
| `zone` | the order's zone is (or isn't) one of the listed zones; "not freight" is "zone isn't a freight-mode zone" (`freightMode: false`) |
| `pickGroup` | the order is in the named pick group |

Conditions are read from the order as stored after kit resolution and zone placement, **before** any insert is
added, so one insert can't make an order match another rule.

### Evaluation (`inserts/evaluate.ts`)

`evaluateInserts(tx, orderId, { ruleIds?, now })` is the only writer of rule-added inserted lines. For each
enabled, active rule in its window (all of them, or `ruleIds`), in `position` order, skipping rules this order
already has a decision for:

1. **Match:** conditions, and first order only (no other order in Woolrus with the same `customerEmail`, compared
   case-insensitively, created before this one; an order with no email never matches). No → `NOT_MATCHED`.
2. **Exclusive:** if this rule is exclusive and another rule was already `ADDED` to this order, or an earlier exclusive
   rule was added → `EXCLUSIVE`.
3. **Chance:** `chancePercent < 100` draws once from a seeded generator (`hash(orderId, ruleId)`), so a retry or a
   re-run decides the same way. Miss → `CHANCE`.
4. **Stock:** with `onlyInStock`, every product the insert would add has a synced stock > 0 (unknown stock counts as
   in stock). No → `OUT_OF_STOCK`.
5. **Caps:** counts of `ADDED` decisions for this rule in the last 24 hours, last 7 days and in total, under an
   advisory lock per rule so two imports can't both take the last slot. Reached → `CAP`.
6. **Add:** create the inserted line (a kit insert through the kits component builder), record `ADDED` with the
   line, and write history.

It is called:
- At **import**, in the same transaction, after `placeNewOrder` and kit resolution.
- By the **`inserts.evaluate` job**, when a rule is created, enabled, restored, or its conditions, chance, window,
  first-order flag or caps change. It walks **untouched** open orders (the kits resolvability rule: Pending, no live
  claim, no trace of work) with no decision for that rule, in pages of 100, under each order's lock. Idempotent.
- Never for orders already picked or later. Disabling or archiving a rule adds nothing more, and leaves inserted
  lines on orders alone.

### Changing or removing an inserted line

- **Remove** (`orders.removeInsert`, Admin): on an inserted line nobody has worked (kits resolvability applied to the
  line and its components). Deletes the line (and components), sets its decision to `REMOVED` with the actor and
  reason. On a worked line it's refused (`errors.inserts.lineStarted`); the Admin voids it instead, as for any line.
- **Add by hand** (`orders.addInsert`, Admin): a kit or product and quantity, with a reason, on a Pending order. No
  rule and no decision; the line has `insertedById`. It ignores caps and conditions.
- **Store changes** never touch inserted lines: the store diff only sees store lines (`storeLines`), as in `kits`.
- A **combined** order keeps each member's inserts. Nothing de-duplicates across members (see Open questions).

### Customs, prices and weights (amends `shipping`)

- Inserted lines have `unitPriceCents = 0` (a kit's components too), so order totals, invoices and the freight
  invoice don't change.
- Customs declares each inserted unit at its rule's `customsValueCents` (a manual add asks for it, default 100), with
  the product's own HS code, origin, description and weight. A kit insert's value is per component unit.
- Weight, box suggestion and zone weight already count floor lines, so inserted items are weighed and boxed.

### Lots (amends `lumexia`)

Inserted lines follow the normal rules: a sample (`isSample`) needs no lot by default, and a full-size product does.

### UI

- **Settings → Inserts** (Admin): rules in evaluation order (drag to reorder), each with what, conditions in words,
  window, chance and caps, and **added in the last 7 days / total**. Archived rules behind a toggle. The editor
  groups **What**, **Which orders** (conditions, first order only, chance), **How many** (caps, only in stock),
  **When** and **Customs value**, and has **Don't combine with other inserts**. Saving says how many untouched open
  orders it will now be evaluated on.
- **Order page:** inserted lines are grouped under "Added by *Autumn samples*" (or "Added by Isaac: reason"), with a
  kit's components nested as in `kits`. Admin menu: **Remove…** (with a reason; only while the line is untouched).
  **Add insert…** in the order's menu (Admin, Pending only). The History tab shows each rule's decision for the
  order ("*New Shea sample*: not picked this time (10 %)").
- **Pick, pack and QA:** inserted lines look like any other line, with no badge.
- All strings in `en` and `es`.

### API (oRPC, `packages/contracts/src/inserts.ts`)

`inserts.list`, `inserts.get`, `inserts.create`, `inserts.update` (optimistic `revision`), `inserts.reorder`,
`inserts.archive`, `inserts.restore`, `orders.addInsert`, `orders.removeInsert`. Creates and updates return the
rule plus `impact: { willEvaluate }`. The order DTO's line gains `insert { ruleId?, ruleName?, insertedBy?, reason? }`,
and the order gains `insertDecisions` (rule name, outcome, at).

### Permissions

`insert.manage` (Admin) for every procedure. Each procedure gets an allowed and a forbidden test.

### History (amends `order-activity`)

New actions: `orderItem.insertAdd` (system or person), `orderItem.insertRemove` (person, with reason) and
`order.insertDecision` (system, one per rule that wasn't added, grouped as "Inserts considered"). Rule edits are
audited as `insertRule.create`, `update`, `reorder`, `archive`, `restore`, which aren't order-scoped.

### Schema additions (to approve with this spec)

- New tables `insert_rules` and `insert_decisions` (unique `(order_id, rule_id)`), and enum `insert_outcome`.
  Hand-written CHECKs: exactly one of `kit_id` / `product_id` on a rule; quantity 1–20; chance 1–100; caps ≥ 1;
  customs value 0–10 000; `starts_at ≤ ends_at`; partial unique `lower(name)` among active rules.
- `order_items`: `insert_rule_id` (FK, restrict) and `inserted_by_id` (FK to users, set null). The kits CHECK
  `order_items_store_line_or_component` widens to allow inserted lines, and a new CHECK keeps an inserted line
  off the store (`woo_line_item_id IS NULL`).
- `order_items`: `insert_customs_value_cents` and `insert_reason`, set only on a hand-added insert (hand-written
  CHECKs: only on inserted lines; value 0–10 000). A rule-added line leaves them null and uses its rule's value.

### Files expected to change

`packages/db/prisma/schema/{orders,catalog}.prisma` and a migration; `packages/core/src/inserts/*` (new);
`packages/contracts/src/{inserts,rule-conditions,orders}.ts`; `packages/core/src/workflow/conditions.ts`;
`packages/core/src/sync/orders.ts` (call at import); `packages/core/src/kits/*` (build components for an inserted
sold-as line); `packages/core/src/shipping/customs.ts`; `packages/core/src/reporting/exports.ts`;
`packages/core/src/activity/actions/*`; `apps/web/src/server/router.ts`; `apps/worker` (job);
`apps/web/src/app/(app)/settings/inserts/*` (new); the order and combined order views; `en.json`, `es.json`; seed
(the Autumn sample pack rule).

## Success criteria

1. **Every order:** with an enabled *Autumn samples* rule for the *Autumn sample pack* kit, an imported order gets an
   inserted sold-as line at $0 with the five sample components, and an `ADDED` decision. Outside the window, nothing
   is added and no decision is written.
2. **Floor:** the samples count in the picked, packed and items-verified gates, weights and box suggestion, like
   any floor line.
3. **Chance:** with 10 %, the same order and rule always decide the same way (re-run, retry), and over 1 000 seeded
   orders between 7 % and 13 % are added.
4. **Conditions:** each condition kind has a matching and a non-matching test; conditions ignore inserted lines.
5. **First order:** a second order with the same email (any case) doesn't match; an order with no email never
   matches.
6. **Caps:** with "at most 2 per 24 hours", the third matching order in the window is `CAP`; one 25 hours later is
   added. Two imports racing for the last slot add exactly one.
7. **Stock:** with "only while in stock", a product with synced stock 0 is `OUT_OF_STOCK`; unknown stock is added.
8. **Exclusive:** with an exclusive rule added first, a later rule is `EXCLUSIVE`, and the reverse.
9. **New rule:** enabling a rule evaluates untouched open orders without a decision and skips worked ones; running
   the job twice writes nothing the second time; already-decided orders keep their outcome.
10. **Remove and add:** an Admin removes an untouched insert with a reason, and the rule doesn't add it again; removal
    is refused on a picked line and for a non-Admin; a manual add creates an inserted line with `insertedById`.
11. **Store:** a WooCommerce change never shows inserted lines in the change summary and never removes them.
12. **Customs:** an international order with the Autumn pack declares five samples at $1 each with their HS codes;
    the order and invoice totals don't change.
13. **Never in Woo:** the Woo push and every store write carry no inserted line (test against the fake adapter).
14. **History and CSV:** History shows "Inserts considered" with each rule's outcome; the order-items CSV's
    **Insert** column names the rule (or the person) on inserted lines.
15. **UI (Playwright, desktop and tablet):** an Admin creates the Autumn rule, an imported order shows "Added by
    *Autumn samples*" with the samples nested, a picker picks them with no badge, and the Admin removes an insert on
    another order with a reason.
16. Green checks pass; `en` and `es` have identical keys.

## Assumptions

1. Inserts are free to the customer and never change what the store charged or shows.
2. The store's stock count doesn't drop for inserts (Woolrus never writes stock). "Only while in stock" therefore
   only stops a rule once the store runs out for other reasons; caps (`maxTotal` especially) are how an Admin budgets
   a limited batch of samples.
3. "First order" means first in Woolrus. Customers who ordered before Woolrus started importing look new.
4. Rolling windows (last 24 hours, last 7 days) are good enough for caps; there is no warehouse time zone setting to
   count calendar days.
5. A Woolrus-only kit (no source) is the usual thing to insert; a kit with a store source can also be inserted.

## Decisions (2026-12-03)

1. Every matching rule adds its insert; a rule marked **don't combine** stands alone.
2. "First order" is checked by email against Woolrus's own orders.
3. Inserts are declared on customs at a value set per rule (default $1 per unit); the customer still pays $0.
4. A newly enabled or widened rule also applies to untouched open orders, decided once and recorded.
5. Inserts never touch WooCommerce (from the M8 capability map).
6. Combined orders keep each member's inserts; combining doesn't drop duplicates. An Admin removes a duplicate by
   hand if needed (approved as written, 2026-12-03; was open question 1).
7. Inserted lines show no badge on pick, pack and QA, as for kits (approved as written, 2026-12-03; was open
   question 2).

## Open questions

None.
