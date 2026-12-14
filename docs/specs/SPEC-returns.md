# Spec: `returns`

**Milestone:** M5 · **Depends on:** `shipping` (Completed orders, label storage and print path, `voidLabelStep`),
`exceptions` (quality issues an RMA can start from), `carriers` (the `ShippingProvider` seam, rates), `qa` (the
label purchase job's pattern), `store-sync` (the WooCommerce adapter, which this module adds refund methods to),
`notes` (`Note.returnId`), `lumexia` (lots packed on the order), `order-activity` (history entries) · **Used by:**
`reporting` (returns metrics, later) · **State:** planned (spec approved 2026-12-14; tickets #364–#377) · **Issue:**
[#31](https://github.com/isaacvarg/woolrus/issues/31)

Project-wide commands, structure, code style, testing levels and boundaries are in [`../../SPEC.md`](../../SPEC.md);
this spec only adds what is specific to `returns`.

## Objective

Give a customer's return a record in Woolrus from the moment an admin agrees to it until the money is back with
the customer: the items and quantities coming back, an RMA number the customer writes on the parcel, a prepaid
return label in the cases where we pay, the warehouse receiving and inspecting the parcel, the good units put back
in WooCommerce stock, and the refund made through WooCommerce's payment gateway.

- **SRS:** §7.2 #9 ("Customer-reported issues today end at a note; add return labels and restock"). The SRS has no
  numbered return requirements; this spec is the requirement. FR-VOID-07 (refunds through the API) is the same
  WooCommerce call, but stays with `exceptions`.
- **Users:** Admins (`return.manage`) open returns, decide who pays return shipping, buy return labels, refund,
  close and reject. Packers and Admins (`return.receive`) receive parcels and inspect what came back. Everyone with
  `order.read` sees an order's returns.
- **How returns work today:** the customer usually pays to send items back (the products make prepaid labels
  uneconomic). We pay only in some cases, such as our mistake or damage in transit. Refunds and restocking are done
  by hand in WooCommerce.
- **Why now:** M4 is live and orders ship through Woolrus. The tables were reserved at M1 (`ReturnRequest`,
  `ReturnItem`, `ShippingLabel.returnId`, `Note.returnId`).

### User stories

1. As an admin, a customer emails that two of the three candles they ordered are the wrong scent. On the Completed
   order I press **Start return**, choose the two units, write the reason and confirm. Woolrus gives me RMA
   **R10234-1**, which I copy into my reply: "Write R10234-1 on the parcel and send it to …".
2. The order already has a customer-reported **Wrong item** issue. I press **Start return** on the issue instead.
   The lines and reason are filled in from it, and **We pay return shipping** is already ticked because it was our
   mistake.
3. With **We pay return shipping** ticked (reason "Our error"), I choose the box and weight (defaulting to the
   original package), see rates from the customer's address to the warehouse and buy the cheapest. I download the
   label PDF and email it to the customer myself. The RMA number is on the label.
4. As a packer, a parcel arrives with "R10234-1" written on it. On **Returns → Receive** I scan or type the number.
   The screen lists what's expected. For each unit I record a condition (Unopened, Opened, Damaged, Not received),
   photograph the damage as a note on the return, and press **Done**. Unopened units are set to go back to stock;
   the others aren't, and I can change that per line.
5. Another parcel has no RMA number. I search by order number, customer name or the tracking number we shipped
   with, find the order, choose the lines and quantities that came back, record their conditions and press
   **Done**. The return is created as **Unannounced** and waits for an admin.
6. As an admin, **Returns → Ready to refund** lists inspected returns. On R10234-1 I see two Unopened units set to
   restock. The refund dialog proposes the two lines at the price paid, with their tax, and no shipping. I lower it
   for a restocking fee, press **Refund**, and a minute later the return is **Closed**: WooCommerce shows the
   refund, the card was refunded through the gateway, the customer got WooCommerce's refund email, and stock for
   the candle went up by two.
7. A customer reports a broken $8 item. It isn't worth sending back, so I open the return and press **Refund
   without return** with the reason "Not worth return shipping". The customer is refunded, nothing is restocked and
   the return closes.
8. The customer never sends the parcel. After a few weeks I **Cancel** the return with a reason. Its unused prepaid
   label is voided at ShipStation.
9. An inspected return came back used and the policy says no refund. I **Reject** it with a reason. Nothing is
   refunded; the units marked to restock (none here) would still be restocked.

## Scope

**In:**
- Starting a return on a **Completed** order, from the order or from one of its quality issues: lines and
  quantities, reason, RMA number.
- **Who pays return shipping:** the customer by default; an admin may tick **We pay return shipping** with a reason.
- **Prepaid return labels** when we pay: parcel, rates, purchase through providers that can make return labels,
  stored PDF the admin downloads, void when unused.
- **Receive and inspect:** by RMA number or, for unannounced parcels, by order lookup; condition and restock choice
  per unit, optional lot, notes and photos on the return.
- **Refund** through WooCommerce (`api_refund: true`, so the gateway refunds the card), for the received lines or
  without a return; restock through the same refund call, so stock is increased by WooCommerce itself.
- **Close, cancel, reject;** the Returns pages; the order's Returns panel; history entries.
- Schema, permission and adapter additions listed below (ask-first: approved with this spec).

**Out (owned elsewhere or later):**
- A customer-facing return request form or portal; emailing the customer from Woolrus. The admin passes on the RMA
  number and the label PDF (decision 2).
- Exchanges and replacement orders: a replacement is a new WooCommerce order made in the store.
- Restocking in Lumexia: its stock sync is "later" (decisions.md § Scope). The lot is recorded on the return only.
- Returning a kit's component lines or an inserted line on their own: they have no WooCommerce line to refund or
  restock (open question 1).
- International return labels (customs): the customer ships those.
- Returns metrics and dashboards: `reporting`, later.
- Refunding voided items (FR-VOID-07): `exceptions`.

## Design

### Vocabulary

- **Return** (`ReturnRequest`): one RMA on one order. Several returns per order are allowed.
- **Return line** (`ReturnItem`): one order line and a quantity. Only lines with a `wooLineItemId` (store lines),
  not kit components or inserts.
- **Returnable quantity** of a line: `quantity − voided units − units on other returns that aren't Cancelled`.

### Status

`ReturnStatus` (the reserved enum, one value renamed, decision 9):

| Status | Meaning | Next |
|---|---|---|
| `APPROVED` | Opened by an admin; the parcel is expected | `LABEL_SENT`, `RECEIVED`, `INSPECTED`, `CLOSED` (refund without return), `REJECTED` (cancel) |
| `LABEL_SENT` | We bought a return label | `RECEIVED`, `INSPECTED`, `CLOSED`, `REJECTED` |
| `RECEIVED` | The parcel is in; inspection not finished | `INSPECTED` |
| `INSPECTED` | Every line has a condition; waiting for an admin | `CLOSED`, `REJECTED` |
| `CLOSED` | Refunded (with or without the items) or closed without refund | — |
| `REJECTED` | Cancelled before the parcel came, or refused after inspection | — |

`REQUESTED` is renamed `UNANNOUNCED`: created by the receiver for a parcel that came without an RMA, waiting for
an admin. It is `INSPECTED` in every other respect (the receiver records conditions when creating it), so it goes
to `CLOSED` or `REJECTED`. The pure function `returnTransitions` (`packages/core/src/returns/machine.ts`) holds
this table; services call it, nothing else decides.

### RMA number

`R<order number>-<n>`: `n` counts the order's returns from 1 (`R10234-1`, `R10234-2`). Short enough to write on a
parcel, readable aloud, and it names the order. Unique (the existing index). The receive screen accepts it with or
without the `R`, in any case.

### Opening a return (`packages/core/src/returns/service.ts`)

`startReturn({ orderId, issueId?, lines: [{ orderItemId, quantity }], reason, prepaidLabel, prepaidReason?,
idempotencyKey })` (`return.manage`):
- The order is `COMPLETED`. Each line belongs to it, has a `wooLineItemId`, and asks for 1…returnable quantity.
  Reason 1–500 characters. `prepaidLabel` needs `prepaidReason` (1–200).
- With `issueId`: the issue belongs to the order and is customer-reported; its line, when it has one, is the
  default selection in the UI, and the issue is linked (`qualityIssueId`). The UI ticks **We pay return shipping**
  for issue types that are our fault (wrong item, missing item, damaged, wrong quantity); the admin can untick it.
- Locks the order (returns on one order are numbered in turn), writes `APPROVED`, the lines and the number. Audit
  `return.start` with the order id, so the order's history shows it. Idempotent.

`updateReturn` (`return.manage`, `APPROVED` or `LABEL_SENT` only) changes lines, reason and the prepaid choice.
Unticking **We pay return shipping** with a live return label is refused (`errors.returns.voidLabelFirst`).

### Return labels (`packages/core/src/returns/labels.ts`)

Only when `prepaidLabel` is true, `APPROVED` or `LABEL_SENT`, and the ship-to (the order's shipping address) is
domestic.
1. **Parcel:** one box (from the boxes list) and a weight, defaulting to the order's first package. One parcel per
   return.
2. **Rates:** `returnRates({ returnId, boxId, weightOz })` asks every enabled provider with the new `returnLabels`
   capability for rates **from the customer to the warehouse** (the ship-from in Settings). Rates are shown, not
   stored on packages; each fetch is logged to `rate-history` with source `RETURN`.
3. **Purchase:** `buyReturnLabel({ returnId, rateId, idempotencyKey })` uses the QA purchase job's pattern: a
   `ShippingLabel` with `returnId` set and no `orderId`, `PURCHASING` and its idempotency key committed before
   the call, then the provider's `purchaseLabel` with `isReturn: true` and the RMA number as the label reference.
   A lost response is found with `findLabel`. The PDF is stored at `labels/<labelId>.pdf`. Return → `LABEL_SENT`.
   Audit `return.label`.
4. **Download:** the existing label PDF route serves a return label to `return.manage`.
5. **Void:** `voidReturnLabel({ labelId, reason })` (`return.manage`) reuses `voidLabelStep` with a return label
   allowed under `return.manage`. Cancelling a return voids its live label first; a refused void leaves the label
   `VOID_REJECTED` and the admin can write it off as for order labels.

**Adapter additions** (`adapters/shipping/provider.ts`): capability `returnLabels`; `PurchaseInput` gains
`isReturn?: boolean` and `reference?: string`.
- **ShipStation:** `is_return_label: true` on the v2 label request, with the shipment's ship-to as the warehouse
  and ship-from as the customer (or ShipStation's own reversal, whichever its docs require), and the reference in
  the shipment's `external_shipment_id` / label message. Checked against ShipStation's v2 docs and recorded from
  the sandbox when the ticket is built.
- **Bridge Source:** `returnLabels: false`.
- **Fake:** supports return labels and records `isReturn` and the reference.

### Receive and inspect (`packages/core/src/returns/receive.ts`)

`findReturnable({ query })` (`return.receive`): an RMA number finds its return; otherwise the query matches Completed
orders by number, customer name, email or a label's tracking number (top 10).

`receiveReturn({ returnId, lines: [{ returnItemId, condition, restock, lotCode? }], done, idempotencyKey })`
(`return.receive`):
- From `APPROVED`, `LABEL_SENT` or `RECEIVED`. Sets `receivedAt`/`receivedById` the first time. With `done`, every
  line must have a condition and the return goes to `INSPECTED`; without, it stays `RECEIVED` (a parcel logged,
  inspected later).
- **Condition and restock:** `UNOPENED` defaults to restock; `OPENED`, `DAMAGED` and `NOT_RECEIVED` default to
  not. The receiver can change restock per line, except `NOT_RECEIVED`, which never restocks. A line can be split
  when its units differ (2 Unopened, 1 Damaged): the line becomes two rows with the same order line.
- **Lot** (optional): for a lot-tracked product (SPEC-lumexia), prefilled when the order's packages hold one lot
  for that line; scanned or typed otherwise. Not validated against Lumexia.
- Notes and photos go on the return through `notes` (`Note.returnId`), with the existing upload limits.
- Audit `return.receive` / `return.inspect` per line change.

`receiveUnannounced({ orderId, lines: [{ orderItemId, quantity, condition, restock, lotCode? }], note?,
idempotencyKey })` (`return.receive`): creates the return with the next RMA number, status `UNANNOUNCED`,
`createdById` = the receiver, reason "Arrived without an RMA", lines inspected. Same line rules as `startReturn`.

### Refund and restock (`packages/core/src/returns/refund.ts`)

`refundReturn({ returnId, lines: [{ returnItemId, amountCents }], shippingCents, reason, idempotencyKey })`
(`return.manage`), from `INSPECTED` or `UNANNOUNCED`:
- **Proposed amounts** (`refundProposal(returnId)`): per line, the price paid for those units, including the
  line's tax, from the stored WooCommerce line (total and taxes ÷ ordered quantity × returned quantity, rounded
  to the cent). `NOT_RECEIVED` lines propose 0. Shipping proposes 0. The admin can lower any amount (a restocking
  fee) but not raise it above the proposal, and the total can't exceed what WooCommerce still allows to refund on
  the order (`errors.returns.overRefund`).
- **Restock is part of the refund.** WooCommerce's `restock_items` is the only way to raise stock that can't race
  a sale (a stock write over REST is absolute), and it applies to every line in one refund. So the refund is made
  as **at most two WooCommerce refunds**: one for the lines to restock with `restock_items: true`, one for the
  rest with `restock_items: false`. A restock line with 0 to refund is still sent in the first one (WooCommerce
  accepts a 0 amount with restock; verified when built). Shipping goes in whichever call exists, the second if
  both do.
- Each call is a `ReturnRefund` row (`PENDING`, its amount and lines) committed before the job runs, then the job
  `return.refund { refundId }` (retry `{ retryLimit: 5, retryDelay: 60, retryBackoff: true }`) as the system actor
  `returns`:
  1. **Lost-response check:** list the order's refunds (`GET /orders/{id}/refunds`); a refund whose reason ends with
     this row's marker (`[Woolrus R10234-1/1]`) is ours from an earlier try. Take its id and stop.
  2. Otherwise `POST /orders/{id}/refunds` with `amount`, `reason` (the admin's reason + marker), `line_items`
     (`id`, `quantity`, `refund_total`, `refund_tax` per tax id), `api_refund: true`, `restock_items` as above.
  3. Success → `SUCCEEDED`, `wooRefundId`. When every refund row of the return has succeeded, the return is
     `CLOSED`, `closedAt`, and its restocked lines get `restockedAt`. Audit `return.refund`.
  4. Transient failure → retry. Permanent (`rejected`, e.g. the gateway declined, or the order is fully refunded)
     → `FAILED` with the message key; the return shows it and an admin can **Retry** or **Close without refund**.
- WooCommerce sends the customer its refund email. Woolrus posts nothing else.

`refundWithoutReturn({ returnId, lines, shippingCents, reason, idempotencyKey })` (`return.manage`), from
`APPROVED` or `LABEL_SENT`: voids a live return label first, marks every line `NOT_RECEIVED` with no restock, then
refunds as above (one call, `restock_items: false`). The proposal uses full line amounts here.

`closeReturn({ returnId, reason })` (`return.manage`, `INSPECTED` or `UNANNOUNCED`): no refund. Restock lines are
still restocked, through one refund with amount 0 and `restock_items: true`. → `CLOSED`.

`rejectReturn({ returnId, reason })` (`return.manage`): from `APPROVED` or `LABEL_SENT` it cancels (voids the live
return label first; a refused void stops it). From `INSPECTED` or `UNANNOUNCED` it refuses the refund; restock
lines are restocked as in `closeReturn`. → `REJECTED`, `closedAt`, reason recorded.

**Store adapter additions** (`adapters/woocommerce/`): `listRefunds(orderId)`, `createRefund(orderId, input)`.
The fake store adapter keeps refunds per order, raises stock on `restock_items`, and can decline (`failNext`).

**Store-sync edit** (SPEC-store-sync): a refund that appears on a Completed order and whose id is a
`ReturnRefund.wooRefundId`, or whose reason carries a Woolrus marker, is our own change and isn't flagged as an
external change (the same rule as the Completed status we push, `withoutOwnEnd`).

### Reads

- `listReturns({ tab, cursor })` (`return.receive` sees Expected and To inspect; `return.manage` sees all): tabs
  **Expected** (`APPROVED`, `LABEL_SENT`), **To inspect** (`RECEIVED`), **Ready to refund** (`INSPECTED`,
  `UNANNOUNCED`, and any with a `FAILED` refund), **Closed** (`CLOSED`, `REJECTED`, last 90 days, searchable).
  Each row: RMA number, order, customer, lines summary, who pays shipping, age, label state.
- `getReturn(returnId)` (`order.read`): lines with conditions, restock and lots, labels, refunds, notes, history.
- **Order detail:** a Returns panel (`order.read`) listing the order's returns with status and links; returned
  quantities beside each line.

### API (oRPC, `packages/contracts/src/returns.ts`)

| Procedure | Route |
|---|---|
| `returns.start` | `POST /returns` |
| `returns.update` | `PATCH /returns/{returnId}` |
| `returns.list` | `GET /returns?tab=` |
| `returns.get` | `GET /returns/{returnId}` |
| `returns.rates` | `POST /returns/{returnId}/rates` |
| `returns.buyLabel` | `POST /returns/{returnId}/label` |
| `returns.voidLabel` | `POST /returns/{returnId}/label/{labelId}/void` |
| `returns.find` | `GET /returns/find?q=` |
| `returns.receive` | `POST /returns/{returnId}/receive` |
| `returns.receiveUnannounced` | `POST /returns/unannounced` |
| `returns.refundProposal` | `GET /returns/{returnId}/refund-proposal` |
| `returns.refund` | `POST /returns/{returnId}/refund` |
| `returns.refundWithoutReturn` | `POST /returns/{returnId}/refund-without-return` |
| `returns.retryRefund` | `POST /returns/{returnId}/refunds/{refundId}/retry` |
| `returns.close` | `POST /returns/{returnId}/close` |
| `returns.reject` | `POST /returns/{returnId}/reject` |

Error keys under `errors.returns.*`.

### Schema, permission and adapter additions (ask-first: listed here for approval)

One migration:
- `ReturnStatus`: `REQUESTED` renamed to `UNANNOUNCED` (no rows exist).
- `ReturnRequest` gains `prepaidLabel Boolean @default(false)`, `prepaidReason String?`, `receivedById` (FK,
  SetNull), `closedReason String?`, `closedById` (FK, SetNull), and an index on `(orderId, createdAt)`. Idempotency uses
  the existing idempotent-request table.
- `ReturnItem` gains `restockedAt DateTime?`, `inspectedById` (FK, SetNull), `inspectedAt DateTime?`; CHECK
  `quantity > 0` (already hand-written: keep), and `NOT_RECEIVED` rows can't have `restock = true` (new CHECK).
- New `ReturnRefund`: `id`, `returnId` (FK, Restrict), `seq Int` (1 or 2, for the marker), `restockItems Boolean`,
  `amountCents Int`, `shippingCents Int`, `lines Json` (`[{ wooLineItemId, quantity, refundCents, taxes }]`),
  `status` (`PENDING`, `SUCCEEDED`, `FAILED`), `wooRefundId Int? @unique`, `error String?`, `attempts Int`,
  `createdById`, timestamps. Never deleted.
- `RateFetchSource` gains `RETURN` (SPEC-rate-history).
- Queue `return.refund` in `jobs.ts`; system actor `returnsActor` (`system: "returns"`).
- **Permissions:** `return.manage` (ADMIN) and `return.receive` (ADMIN, PACKER).
- **Provider capability** `returnLabels`; `PurchaseInput.isReturn` and `reference`.
- No new dependency.

### UI (`apps/web/src/app/(app)/`)

- **Returns** (`returns/`), in the nav for `return.receive`: the tabs above; **Receive** opens a scan/search box
  (RMA number, order number, name, email, tracking).
- **Receive screen** (`returns/[id]/receive`, tablet first): the expected lines with a condition picker per unit,
  a restock switch per line, split when units differ, an optional lot field for lot-tracked lines, the notes
  composer with photos, **Save** and **Done**. Unannounced: pick the order's lines and quantities first.
- **Return page** (`returns/[id]`): status, lines, who pays shipping, label (rates, buy, download, void), refunds
  and their state, notes, history; **Refund**, **Refund without return**, **Close without refund**, **Reject** /
  **Cancel** by status, each with a reason and confirmation. The refund dialog shows each line's proposed amount
  (editable down), shipping (0 by default), the total, which lines restock, and "Refunded to the customer's
  payment method through WooCommerce".
- **Order detail:** **Start return** on Completed orders (`return.manage`), the Returns panel, returned quantities
  per line; **Start return** on a customer-reported issue card.
- **Start return dialog:** lines with returnable quantities, reason, **We pay return shipping** with its reason.
  On success it shows the RMA number with a copy button.
- All strings in `en` and `es`. Text, not colour alone, for conditions and states.

### Dev data

`pnpm db:seed` adds a Completed order with an `APPROVED` return (customer pays), one `LABEL_SENT` with a fake
return label, one `INSPECTED` with mixed conditions, and one `UNANNOUNCED`. The fake store adapter has stock for
those products so restock is visible.

As built (#377, `packages/db/prisma/seed-returns.ts`): order #9901 with R9901-1…4. Its stored payload has
WooCommerce's line amounts, so the refund dialog proposes amounts, but the order exists only in Woolrus: the dev
stack talks to the local WooCommerce, so a refund sent from it fails at the store (then Retry or Close without
refund). The seeded label has no stored PDF. Core's `returns/demo-returns.test.ts` puts the same order and products,
with stock, in the fake store and refunds the inspected return there, restocking its unopened unit.

### Files expected to change

`packages/core/src/returns/{machine,service,labels,receive,refund,queries}.ts` (+ tests),
`packages/core/src/adapters/shipping/{provider,fake}.ts`, `adapters/shipping/shipstation/{adapter,schemas}.ts` +
fixture, `packages/core/src/adapters/woocommerce/{adapter,schemas,fake}.ts` + fixtures,
`packages/core/src/qa/labels.ts` (void scope for return labels), `packages/core/src/sync/apply.ts` (own refunds),
`packages/core/src/rate-history/**` (`RETURN` source), `packages/core/src/{permissions,jobs,index}.ts`,
`packages/core/test/factories.ts`, `apps/worker/src/**` (`return.refund`), `packages/contracts/src/{returns,
index}.ts`, `apps/web/src/server/router.ts`, `apps/web/src/app/(app)/{returns/**,orders/[id]/**}`,
`apps/web/src/app/api/labels/**` (return label permission), `packages/db/prisma/schema/{quality,shipping,
rate-history}.prisma` + one migration, `packages/db/prisma/seed-orders.ts`, `packages/i18n/src/messages/{en,es}.json`,
`apps/web/e2e/returns.spec.ts`, and the edits to `SPEC-store-sync`, `SPEC-rate-history`, `SPEC-notes` (the
return target goes live) and `SPEC.md`.

## Success criteria

1. **Start:** a return on a Completed order gets `R<number>-1`, then `-2`; a line asks for at most its returnable
   quantity (voided units and other open returns excluded, cancelled ones not); a kit component, an inserted line
   or a non-Completed order is refused; from an issue it links the issue; prepaid without a reason is refused;
   the order's history shows it.
2. **Machine:** `returnTransitions` allows exactly the table above; every service refuses a move it doesn't allow
   with `errors.returns.illegalTransition`.
3. **Return label:** rates come from providers with `returnLabels` only, from the customer to the ship-from, and
   are logged with source `RETURN`; purchase records the intent before the call, sends `isReturn` and the RMA
   reference, recovers a lost response via `findLabel`, stores the PDF and moves to `LABEL_SENT`; a customer-pays
   return or an international ship-to is refused; cancel voids the label (`VOIDED` kept).
4. **ShipStation adapter:** the recorded return-label fixture maps to a `PurchasedLabel`; the request carries
   `is_return_label` and the reference.
5. **Receive:** by RMA number (with or without `R`, any case) and by order lookup; conditions default restock as
   stated and `NOT_RECEIVED` can't restock (service and CHECK); a split line keeps the total; Save leaves
   `RECEIVED`, Done needs every condition and gives `INSPECTED`; the lot is prefilled from a single packed lot.
6. **Unannounced:** a receiver creates a return on a Completed order with inspected lines, status `UNANNOUNCED`,
   and the next RMA number.
7. **Refund amounts:** the proposal matches the WooCommerce line total and taxes for the returned units, to the
   cent, including a line with two tax rates; raising a line above the proposal or the total above the order's
   refundable remainder is refused.
8. **Refund calls:** a return with restock and non-restock lines makes two refunds with the right
   `restock_items`; one with only restock lines makes one; the fake store's stock rises only for restocked lines;
   `api_refund` is true; the return closes when all succeed.
9. **Lost response:** a refund whose response is lost is found by its marker on retry and not made twice; a
   declined gateway leaves `FAILED` with the key, **Retry** tries again, **Close without refund** closes it.
10. **Refund without return, close, reject:** each moves as specified, voids a live return label first, and restocks
    exactly the restock lines (0-amount refund with restock) where stated.
11. **Store-sync:** our own refunds on a Completed order aren't flagged as external changes; a refund made by hand
    in WooCommerce still is.
12. **Permissions:** every procedure has an allowed and a forbidden test: Admin does everything; Packer finds,
    receives and inspects but can't start, refund, buy labels, close or reject; Picker, QA and Shipper can't
    receive.
13. **E2E (desktop + tablet), fake providers and store:** an admin starts a return from a customer-reported issue
    with a prepaid label and downloads it; a packer on the tablet receives it by RMA number, records one Unopened
    and one Damaged unit with a photo; the admin refunds with a lower amount and the return closes with one unit
    restocked. A second parcel is received unannounced and rejected.
14. **No live writes in tests.** No test refunds on a real store or buys return labels at a real provider. Green:
    `pnpm lint && pnpm typecheck && pnpm test && pnpm build` plus Playwright.

## Assumptions

1. Returns are opened by admins from emails or calls; customers don't request returns in Woolrus.
2. Only Completed orders are returned. Problems before shipping are voids, issues or repacks.
3. The production WooCommerce REST key is Read/Write (already a go-live item) and the store's payment gateways
   support refunds through the API (`api_refund`). A gateway that doesn't makes WooCommerce decline, which shows as
   a failed refund.
4. WooCommerce stock is the stock that matters for now; Lumexia's stock sync is later.
5. Return labels are domestic and one parcel per return.
6. Restocking fees are taken by lowering the refund amount; there is no fee setting.

## Decisions (2026-12-14, asked with the spec)

1. **The customer pays return shipping by default;** an admin ticks **We pay return shipping** with a reason, and
   it is pre-ticked for returns started from our-fault issues.
2. **Woolrus doesn't send the label or the RMA number;** the admin downloads the label PDF and passes both on.
3. **Refunds go through WooCommerce with `api_refund: true`,** so the gateway refunds the payment; the admin
   confirms the amount and can lower it.
4. **The receiver decides restock per line,** defaulting from the condition; stock is raised in WooCommerce only.
5. **Receiving is its own permission, `return.receive`,** held by Packer and Admin; a Returns page lists what's
   expected.
6. **Parcels without an RMA are received by order lookup** and wait for an admin as Unannounced.
7. **Refund after inspection, or without a return** when shipping it back isn't worth it.
8. **The RMA number is given to the customer** to write on the parcel, and is printed on our return labels.

## Proposed in the draft (approved as drafted, 2026-12-14)

9. **`REQUESTED` becomes `UNANNOUNCED`** (no customer requests exist; the value is free and nothing uses it).
10. **RMA numbers are `R<order number>-<n>`.**
11. **Restock rides on the refund call** (`restock_items`), split into at most two WooCommerce refunds, so stock
    can't race a sale. A stock write over REST would be simpler but can lose a concurrent sale.
12. **Closing or rejecting an inspected return still restocks** the restock lines (a 0-amount refund with
    restock): the goods are on the shelf either way.
13. **Receiving and inspecting are one screen,** with Save for a parcel logged but not yet inspected.
14. **Refund amounts default to the price paid plus tax for the returned units, shipping 0,** and can only be
    lowered.

## Open questions

1. **Packs (kits):** a pack is one WooCommerce line. Returning part of a pack (one candle of a 3-pack) can't be
   restocked as that candle through WooCommerce. Proposal for v1: a pack line is returned as whole packs, and a
   partial pack is a refund-only line (amount set by the admin, no restock). Is that acceptable?
2. **0-amount refunds with restock:** WooCommerce's REST refund accepts `amount: 0` with `restock_items` in the
   code we know of; this is verified against the dev store when built. If it refuses, closing or rejecting a
   return without refund can't restock atomically, and we fall back to an admin restocking by hand in
   WooCommerce (the return says so).
3. **Return label carriers:** which carrier/service should return labels default to (cheapest, or always USPS
   Ground Advantage)? Default here: cheapest offered.
