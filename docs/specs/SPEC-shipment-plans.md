# Spec: `shipment-plans`

**Milestone:** M9 · **Depends on:** `carriers` (provider seam, rate fetch, `compareRates`), `qa` (rate choice,
idempotent purchase), `shipping` (print, ship, void/repack, Woo push, manifests), `rate-history` (the quote log),
`combined-orders` (lead order owns shared packages) · **Used by:** `rate-lab`, `reporting` (read labels and fetches)
· **State:** planned · **Issue:** [#278](https://github.com/isaacvarg/woolrus/issues/278)

Project-wide commands, structure, code style, testing levels and boundaries are in [`../../SPEC.md`](../../SPEC.md);
this spec only adds what is specific to `shipment-plans`.

## Objective

Today every box is its own shipment: an order packed in three boxes is quoted as three one-box shipments and
bought as three labels. That is usually within a few dollars of the best price. But per-shipment charges (fuel
surcharge, residential and delivery-area surcharges, minimums) are paid once per shipment, so on some orders it
costs much more than shipping two or three boxes together on one multi-package label.

This module quotes **every way of grouping an order's boxes into shipments**, picks the **cheapest grouping**
(a *plan*) the same way the cheapest rate is picked today, and buys **one label per shipment**, which may cover
several boxes.

- **SRS:** none. New capability beyond v1. It extends FR-SHIP-01…03 (rates), FR-QA-\* (rate choice, purchase) and
  FR-SHIP-04…14 (labels, printing, push).
- **Users:** QA sees and buys the plan. Shippers print and ship its labels. Admins see the saving on the order.
- **Background:** [#278](https://github.com/isaacvarg/woolrus/issues/278); design questions answered 2026-12-08 (see
  *Decisions*).

### Example

Order #1500 is packed into boxes X, Y and Z. Its plans are the five set partitions of {X, Y, Z}:

| Plan | Shipments |
|---|---|
| 1 | X · Y · Z (today's only option) |
| 2 | X+Y · Z |
| 3 | X+Z · Y |
| 4 | Y+Z · X |
| 5 | X+Y+Z |

Each shipment in a plan takes its own cheapest purchasable rate, from any provider, carrier and service. A plan's
price is the sum of its shipments. The cheapest plan is pre-selected.

### User stories

1. As QA, I open #1500. Above the package cards I see **Shipments: 2 labels · $25.50 · saves $4.25 vs one label per
   box**, with "Boxes 1+2 · UPS Ground · $18.40" and "Box 3 · USPS Ground Advantage · $7.10". Each package card says
   which shipment it's in.
2. As QA, I tap **Change** and see every plan, cheapest first, each with its shipments and total. I pick "One label
   per box" because the customer asked for it. As with a pricier rate today, I'm asked for a reason (optional).
3. As QA, I change the rate of one shipment (for example to a faster service) with the same rate table as today.
4. As QA, I finish the order. Two labels are bought: one covering boxes 1 and 2, one for box 3. The order reaches
   Ready with a tracking number on every box.
5. As a shipper, I print the order: the 2-box label prints as two pages, one per box, each with its own tracking
   number. I ship, and the Woo order gets one tracking item per box, as today.
6. As a shipper, I repack box 2. I'm told this voids the label shared with box 1. After voiding, both boxes go back
   to Packing and are re-rated; box 3's label stays.
7. As QA on a 1-box order, nothing changes.

## Scope

**In:**
- **Multi-package quotes** through the provider seam: `RateRequest.packages` (1…n parcels) replaces `package`.
  ShipStation sends all of them in `shipment.packages[]`; Bridge Source sends them as `pieces[]`.
- **Rate sets**: every non-empty set of an order's unlabelled packages is quoted, except that sets with the same
  parcels (same dimensions and weight) are quoted once (see *Quoting*). A set's rates replace today's per-package
  rates; a single-package set is today's quote.
- **Plans**: the cheapest partition of the unlabelled packages into quoted sets, chosen by one rule, pre-selected,
  changeable by QA.
- **Labels covering several packages**: one `ShippingLabel` per shipment, with a tracking number per package.
- **Every per-package label reader** moves to the new link: QA gates and purchase, cost guard, print and merged PDF,
  ship, void/repack, stuck-label reconcile, Woo push, manifests, combined orders, order detail, Rate Lab Real
  orders, reporting exports.
- **Quote log**: multi-package fetches are logged like any other fetch (see *Rate history*).

**Out (later or never):**
- **International** orders. They keep one label per box: customs, duties and carriers' multi-package rules for
  exports are a separate question (open question 2).
- **Freight** pallets. They don't buy parcel labels.
- **Rate Lab** multi-parcel test cases. Lab cases stay one parcel. Real orders shows multi-package labels correctly.
- **Bridge Source booking** of multi-piece shipments. Bridge Source is quote-only today. Its multi-piece quotes are
  shown and compared, but can't be selected (the existing quote-only rule).
- **Splitting a bought label**: a shipment's label is voided whole, never partly.
- A **box-count cap**. There is none (decision 3); request volume is controlled by dedupe and concurrency instead.

## Design

### Concepts

- **Rate set**: one set of an order's packages, quoted as one shipment. Identified by its package ids. Its key is
  the package numbers joined with `+` (`"1+2"`), unique per order and generation.
- **Shipment**: a rate set whose rate is selected (before purchase) or bought (after).
- **Plan**: rate sets that **partition** the order's packages that have no live label: every such package is in
  exactly one selected set.

### Quoting (amends `carriers`, `carriers/rates.ts`, job `rates.fetch`)

The rate fetch runs in two phases, so QA is never slower than today:

1. **Singles.** Exactly today's fetch: each unlabelled package is quoted alone and its rates are written as a
   single-package rate set. The cheapest rate is selected per package (plan "one per box"). Packages go `READY`.
2. **Groups**, a new job `rates.groups` that `rates.fetch` enqueues with the same `rateGeneration` once singles are
   written (only for domestic orders with 2+ unlabelled packages):
   - Enumerate every set of 2+ unlabelled packages. Sets whose parcel lists are equal as multisets (same rounded
     dimensions and weight) are quoted once and the answer is copied to each set. Three identical boxes need 2
     group quotes, not 4. In general: k distinct shapes with counts c₁…cₖ need ∏(cᵢ+1) − 1 − k group quotes;
     all-different boxes need 2ⁿ − n − 1.
   - Each group is asked of every provider in the lane through `quoteParcel` with `packages` set, with at most
     **4 requests in flight per provider**. A 429 is retried with the existing backoff.
   - A provider or service that refuses a multi-package shipment (rejected, or no rate for it) just leaves that set
     without that rate. It is **not** a package error: singles always remain, so "one per box" is always possible.
   - When every group is answered, the job writes the group rate sets, recomputes the cheapest plan, and selects it,
     but **only if QA hasn't changed the selection** since phase 1 (`Order.planChosenBy` is null). Otherwise the
     new plans are offered, not applied.
   - A newer `rateGeneration` (repack, address change, Refresh rates) makes the job stale, as today.
   - `Order.plansStatus`: `NONE | FETCHING | READY | FAILED`. QA shows "Looking for cheaper groupings…" while it's
     `FETCHING`. QA may buy while it's `FETCHING`: the plan selected at that moment is bought, and the job's results
     are then discarded (the packages have live labels).

Expiry is per rate as today (24 h TTL or the provider's). A plan whose selected rate has expired is refused at
purchase with the existing `rateExpired` error.

### Choosing the plan (`carriers/plans.ts`, pure)

- `best(set)` = the set's cheapest purchasable rate by `compareRates`. Sets with none don't take part.
- The cheapest plan minimises the sum of `best(set)` over its sets. Dynamic programming over subsets of the
  unlabelled packages (O(3ⁿ) on the bitmask; on a multiset representation when packages repeat).
- Ties: fewer shipments (fewer labels to apply), then the plan whose sets sorted by key compare first by
  `compareRates`, then by key. The rule is deterministic, so the pre-selection, the log's `cheapest` and QA's
  reason check agree, as they do for rates today.
- `listPlans(sets)` returns every partition (for the **Change** dialog), cheapest first, for up to 8 unlabelled
  packages (4,140 plans). Above that the dialog lists the 50 cheapest plans plus "one per box".
- Savings shown are against plan "one per box" (sum of each single's `best`).

### Provider seam (amends `carriers` and `bridge-source`)

- `RateRequest.package` → `packages: Parcel[]` (1…n, in package-number order). `items` is every package's items.
- `PurchaseInput.packageNumber` → `packageNumbers: number[]`.
- `PurchasedLabel` gains `packages: { trackingNumber: string }[]`, one per requested package in request order.
  `trackingNumber` stays: the shipment's master tracking number (the first package's for ShipStation).
- **ShipStation**: `shipment.packages` gets every parcel. The label response's `packages[].tracking_number` fills
  `packages`. `findLabel` does the same. Recorded fixtures for a 2-package rate and label are added.
- **Bridge Source**: one `pieces[]` entry per parcel (quotes only).
- **Fakes** quote groups with a per-shipment surcharge, so a group is cheaper than its singles and tests can show a
  saving. A fake trigger rejects multi-package quotes for one service, to test refusals.
- The `providerContract` suite gains: "quotes a 2-package shipment or refuses it as `rejected`", and "buys a
  2-package label with one tracking number per package".

### Model and constraints

- `RateSet` (`rate_sets`): `id`, `orderId`, `generation`, `key`, `ratesStatus`, `rateErrors`, `fetchedAt`;
  unique `(order_id, key)`. `RateSetPackage` (`rate_set_packages`): `(rateSetId, packageId)`.
- `ShippingRate.packageId` → `ShippingRate.rateSetId`. The hand-written index
  `shipping_rates_one_selected_per_package` becomes `shipping_rates_one_selected_per_set` on `rate_set_id`.
  **That the selected sets partition the unlabelled packages is checked in core** (`assertPlan`) on every
  selection and again at purchase; it can't be a single SQL constraint.
- `ShippingLabel.packageId` → `ShippingLabel.orderId` (nullable, for return labels) plus
  `ShippingLabelPackage` (`shipping_label_packages`): `labelId`, `packageId`, `position`, `trackingNumber`,
  `wooTrackingId`, `live`.
  - `live` is set in the same statement that changes the label's status (live = `PURCHASING`, `ACTIVE`,
    `VOID_REQUESTED`, `VOID_REJECTED`, as today).
  - The hand-written `shipping_labels_one_live_per_package` index moves to
    `shipping_label_packages (package_id) WHERE live`.
  - `shipping_labels_one_owner` becomes `num_nonnulls(order_id, return_id) = 1`.
- `Package.ratesStatus` stays (the singles phase). `Order.plansStatus` and `Order.planChosenById` /
  `planChosenAt` are added. `ShippingRate.selectionReason` moves to the plan when the plan isn't the cheapest:
  `Order.planSelectionReason` / `planSelectionNote`, copied to each label bought.
- **Migrations** (three, hand-checked, expand → contract; see *Rollout*): the expand migration adds the new
  tables and backfills one `RateSet` per package that has rates and one `ShippingLabelPackage` per existing package
  label, whatever its status, `PURCHASING` included (copying `trackingNumber` and `wooTrackingId`). The contract
  migration runs it a last time, checks nothing is missing, and only then drops the old columns. No label row is deleted or rewritten beyond the new owner columns. The init
  migration's other hand-written constraints stay.

### QA (amends `qa`)

- `qa.screen` returns `shipments` (the selected plan: sets with their packages, selected rate, label if any),
  `plansStatus`, `oneLabelPerBoxCents` and `cheapestPlanCents`. Package cards gain `shipmentKey`.
- `qa.listPlans({ orderId })` (`order.read`): the plans for the **Change** dialog.
- `qa.selectPlan({ orderId, rateSetIds, reason?, note? })` (`label.purchase`): selects each set's cheapest
  purchasable rate. Refused if the sets don't partition the unlabelled packages
  (`errors.qa.planIncomplete`), if any package has a live label, or if the order isn't claimed by the actor.
  Audited as `plan.select`.
- `qa.selectRate` takes a `rateSetId` instead of a `packageId`. It keeps its reason rule, now judged against the
  set's cheapest.
- **Gates** (`workflow/gates.ts`): "every package has exactly one selected rate" becomes "the selected sets
  partition the packages without a live label". "Every package has an active label" stays, read through
  `shipping_label_packages`.
- **Purchase** (`qa/complete.ts`, `qa/purchase.ts`): one `PURCHASING` label per selected set, with its
  `ShippingLabelPackage` rows (`live = true`) inserted in the same transaction. The idempotency key and reconcile
  are unchanged. `shipment()` builds the request from all the set's packages. The cost guard sums labels once each.
- A partly bought order (one shipment bought, another failed) re-rates only the packages without a live label, as
  today. Groups are formed from those packages only.

### Shipping (amends `shipping`)

- **Print / merged PDF**: a label prints whole. Its PDF has a page per package. Labels sort by their first package
  number. Printed-state counts are per label, as today.
- **Ship**: unchanged gate ("every live label printed"), read per label.
- **Repack / void**: repacking a package voids the label covering it, and so every package on that label. The
  dialog names them ("This also voids Box 1's label"). All of them return to Packing and are re-rated. Other labels
  stay.
- **Woo push**: one AST tracking item per package tracking number, with `wooTrackingId` on the
  `ShippingLabelPackage` row. The note lists "Package N: carrier tracking". Nothing changes for 1-box labels.
- **Manifests**: per label, unchanged apart from the join.
- **Order detail / labels list**: a label row lists its packages ("Boxes 1+2"), each with its tracking number.

### Rate history (amends `rate-history`)

- Each quoted rate set logs one `RateFetch`. Add `parcelCount` (default 1) and `parcels` (JSON array of
  `{ packageId, boxId, lengthIn, widthIn, heightIn, weightOz }`, empty for one parcel). For a multi-parcel fetch
  the single-parcel columns hold parcel 1; `packageId` is null and the new `rateSetKey` column holds the key.
- Rate Lab insights, trends and reporting queries that read the parcel columns filter `parcel_count = 1`.
- Rate Lab Real orders and reporting exports join labels to packages through `shipping_label_packages`. A
  multi-package label is one row, "Boxes 1+2".
- `RateQuote.cheapest` keeps its meaning within a fetch. Which plan was cheapest is recorded on the order
  (`cheapestPlanCents`, `chosenPlanCents`) when the plan is bought, for a later savings report.

### Combined orders (amends `combined-orders`)

The lead order owns the shared packages, so plans are formed from the lead's packages. Split stays refused while
a live label exists. Its label counts read through `shipping_label_packages`.

### UI

- **QA** (`z/[zone]/qa/[orderId]`): a Shipments panel above the package cards. It shows each shipment with its
  boxes, rate and price, the total, and the saving vs one per box, plus a "Looking for cheaper groupings…" state.
  **Change** opens the plans dialog (tablet-friendly list, cheapest first). Each shipment opens the existing rate
  table. Package cards show a "Ships with Box 2" chip.
- **Order page / shipping components**: label rows list their boxes; repack warns about shared labels.
- en and es strings for everything new.

### API (oRPC)

- `packages/contracts/src/qa.ts`: `QaShipment`, `QaPlan`, `SelectPlanInput`, `ListPlansInput`. `SelectRateInput`
  and `SetRateSelectionReasonInput` take `rateSetId`. REST paths move from `/packages/{packageId}/rates/...` to
  `/rate-sets/{rateSetId}/rates/...`.
- `packages/contracts/src/carriers.ts`: `OrderShipping` gains `rateSets` and `plan`. `PackageShipping` keeps the
  single-package rates.
- `packages/contracts/src/shipping.ts`: `PrintableLabel.packageNumbers` and `packages[]` with tracking numbers.
- `packages/contracts/src/orders.ts`, `rate-lab-real-orders.ts`: label → packages.

### Permissions

No new permission. Plans are read with `order.read` and chosen with `label.purchase`, like rates today. Repack and
void keep `order.repack` and `label.void`.

### Schema additions (to approve with this spec)

`rate_sets`, `rate_set_packages`, `shipping_label_packages`; `shipping_rates.rate_set_id` (replaces `package_id`);
`shipping_labels.order_id` (replaces `package_id`); `orders.plans_status`, `plan_chosen_by_id`, `plan_chosen_at`,
`plan_selection_reason`, `plan_selection_note`, `cheapest_plan_cents`, `chosen_plan_cents`;
`rate_fetches.parcel_count`, `parcels`, `rate_set_key`. Rewritten hand-written constraints as listed under *Model
and constraints*, plus a backfill.

### Rollout (production)

Both releases are deployed in the scheduled lunch downtime, with `web` and `worker` **stopped** before `migrate`
runs. Idle users aren't enough: the worker fetches rates, reconciles labels and pushes to Woo on its own. So no
old code runs while a migration does, and no write can land between a migration and the restart:

```bash
docker compose -f docker/compose.prod.yml stop web worker
WOOLRUS_VERSION=<new> docker compose -f docker/compose.prod.yml up -d   # migrate, then web and worker
```

- **Two releases, for rollback.** The module's PR ships tickets #337–#346 and #348 (**release 1**: expand, readers
  moved, feature on). The contract ticket #347 ships in its own PR (**release 2**), in a later lunch window, once
  release 1 has run in production for a few days with no label or rate errors. Release 1 can roll back to the
  previous image with nothing lost, because the old columns are still written. Release 2 can only be undone by
  restoring a backup, which would erase from Woolrus every label bought since (already paid for at ShipStation).
- **Old columns stay written.** From #338 until #347, rate fetch and label purchase write both forms (double
  writes), so rolling release 1 back to the previous image just works.
- **Re-runnable backfill.** The backfill is one SQL block that creates only missing rows (`INSERT … WHERE NOT
  EXISTS`), so a migration that fails halfway can simply be run again. It runs in the expand migration (#338) and a
  last time in the contract migration (#347).
- **Abort before dropping.** After its backfill, the contract migration counts rates without a rate set, package
  labels without a link row, and link rows whose tracking number or Woo tracking id differs from the old columns.
  If any count is non-zero it raises an exception, the migration rolls back, `web` and `worker` don't start on the
  new image, and the old columns remain. This catches any bug in the double writes.
- **After release 1 starts**, the rates job quotes groupings for multi-box orders, adding ShipStation traffic
  (open question 1).
- **Back up before release 2.** Take a manual `pg_dump` (see `docs/runbook-backup-restore.md`) in the downtime,
  after stopping `web` and `worker` and before `up`.

### Files expected to change

- `packages/db/prisma/schema/shipping.prisma`, `orders` schema, three migrations (expand, groups, contract).
- `packages/core/src/adapters/shipping/{provider,fake,contract}.ts`, `shipstation/{adapter,schemas}.ts` +
  fixtures, `bridge-source/adapter.ts`.
- `packages/core/src/carriers/{quote,rates,plans (new),compare}.ts`, `jobs.ts`, `apps/worker` (job `rates.groups`).
- `packages/core/src/qa/{rates,complete,purchase,cost-guard,labels,queries}.ts`, `workflow/{gates,queries}.ts`.
- `packages/core/src/shipping/{print,ship,woo-push,repack,labels,manifests}.ts`.
- `packages/core/src/rate-history/log.ts`, `rate-lab/{real-orders,exports,insights,trends}.ts`,
  `reporting/exports.ts`.
- `packages/core/src/combine/{view,split,suggest,combine}.ts`, `packing/service.ts`,
  `exceptions/{voids,issues}.ts`.
- `packages/contracts/src/{qa,carriers,shipping,orders,rate-lab-real-orders}.ts`.
- `apps/web`: `z/[zone]/qa/[orderId]/*` (qa-rates, qa-screen, new qa-shipments and plans dialog), `orders/[id]/*`,
  `components/shipping/*`, `components/combined/shared-packages.tsx`, `rate-lab/real-orders`, `router.ts`.
- `packages/core/test/factories.ts`, `packages/i18n/src/messages/{en,es}.json`.

## Success criteria

1. A 3-box domestic order is quoted as 3 singles and 4 groups (all boxes different), or 2 groups when all three are
   identical. Each provider gets at most 4 concurrent requests.
2. With fakes priced so that "1+2 · 3" is cheapest, that plan is pre-selected after `rates.groups`. Its total and
   its saving vs one per box are on `qa.screen`.
3. The plan rule is deterministic and pure: unit tests cover ties (fewer shipments wins), sets with no purchasable
   rate, quote-only providers, and every partition count up to 6 packages (Bell numbers 1, 2, 5, 15, 52, 203).
4. A refused multi-package quote leaves that set without the rate. It records no package error, and one per box is
   still offered.
5. QA's selection made during phase 1 is not overwritten by phase 2. Buying during phase 2 makes the job's results
   stale.
6. `qa.selectPlan` refuses a non-partition, a package with a live label, and an unclaimed order. Each procedure has
   allowed and forbidden tests.
7. Completing QA buys one label per shipment. A 2-package ShipStation label (fixture) stores two
   `shipping_label_packages` rows with distinct tracking numbers. A retried purchase never buys twice (existing
   idempotency).
8. The database refuses a second live label covering the same package, and a second selected rate in a set.
9. Printing a 2-package label prints both pages once. Ship requires it printed.
10. Repacking box 2 of a "1+2 · 3" order voids the 1+2 label and re-rates boxes 1 and 2; box 3's label stays live.
11. Woo push writes one tracking item per box for a multi-package label, and retries don't duplicate them.
12. The migration backfills existing rates and labels. Existing orders' QA screens, Ready queue, print, push,
    manifests, Rate Lab Real orders and reporting exports show the same data as before (regression tests on seeded
    single-box and multi-box orders).
13. Multi-parcel fetches are logged with `parcel_count` > 1 and are excluded from Rate Lab insights and trends.
14. International orders and 1-box orders behave exactly as today (no `rates.groups` job).
15. Playwright (tablet): QA sees the Shipments panel, changes the plan with a reason, completes, and the order
    reaches Ready with a label covering two boxes. Shipping prints it and ships.
16. Rollout: the backfill is idempotent (running it twice adds nothing). The contract migration aborts, dropping
    nothing, when any rate or label lacks its new-form rows or disagrees with the old columns.
17. Green: lint, typecheck, all tests, build, e2e.

## Assumptions

1. ShipStation v2 rates a multi-package shipment as one rate, and buying from that rate id returns one label with
   `packages[].tracking_number` per package and one PDF with a page per package. This is what its API documents.
   A sandbox check is the first ticket, before the schema change.
2. Carriers that don't accept multi-package shipments through ShipStation (likely USPS) refuse them or return no
   rate. That is handled as "no rate for this set", not as an error.
3. Per-shipment surcharges are already inside ShipStation's `other_amount` / `shipping_amount`, which we sum today,
   so comparing totals is enough.
4. Orders rarely have more than 5 boxes. With no cap, a 10-different-box order needs 1,013 group quotes per
   provider (several minutes at 4 in flight). That is accepted, because singles are ready first and QA can buy at
   any time.
5. Labels are never split. A shipment is voided whole.

## Decisions (2026-12-08)

1. **Quote and buy**: groupings are bought as multi-package labels, not just shown.
2. **Each shipment takes its own cheapest rate**: shipments of one plan may use different providers, carriers and
   services.
3. **No box-count cap.** Volume is managed by dedupe of identical parcels, per-provider concurrency and the
   background phase.
4. **Spec first**: #278 becomes this module's spec issue.
5. **Two releases, each in the lunch downtime** (see *Rollout*): web and worker are stopped before migrating, and
   the contract ticket ships in its own PR after release 1 has proven itself in production, so release 1 can be
   rolled back without losing labels. This is an exception to "one module per PR" in `CLAUDE.md`.

## Open questions

1. **ShipStation rate limit.** v2 allows roughly 200 requests a minute per account, and Rate Lab runs share it.
   Should `rates.groups` yield to Rate Lab, or should Rate Lab runs pause while groups are quoting?
2. **International.** Leave international orders on one label per box (this spec), or include them with one
   customs declaration per shipment built from every package's items?
3. **Plan selection reason.** Reuse the rate reasons (faster delivery, customer requested, carrier reliability,
   cheapest unavailable, other) for a pricier plan, or add "fewer labels" / "keep boxes separate"?
4. **Very large orders.** Is an admin-visible warning wanted when a groups job would exceed, say, 500 quotes, even
   without a cap?
