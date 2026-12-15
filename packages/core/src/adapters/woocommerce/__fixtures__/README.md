# WooCommerce fixtures

Recorded from the dev store (`pnpm stack:up`, `http://localhost:8090`, the dev key in `.env.example`) on
2026-10-15, pretty-printed and otherwise unedited. To re-record, with `U=http://localhost:8090/wp-json/wc/v3` and
`A=ck_woolrus_dev_key:cs_woolrus_dev_secret`:

| File | Request |
|---|---|
| `orders.json` | `curl -u $A "$U/orders?per_page=100&dates_are_gmt=true"` |
| `products.json` | `curl -u $A "$U/products?per_page=100"` |
| `variations-12.json` | `curl -u $A "$U/products/12/variations?per_page=100"` |
| `setting-{weight,dimension}-unit.json` | `curl -u $A "$U/settings/products/woocommerce_{weight,dimension}_unit"` |
| `order-note-created.json` | `curl -u $A -X POST -H content-type:application/json -d '{"note":"Fixture note","customer_note":true}' "$U/orders/17/notes"` (then delete the note) |
| `order-notes.json` | `curl -u $A "$U/orders/17/notes?per_page=100"` |
| `error-401.json` | `curl -u bad:bad "$U/orders"` |
| `error-404.json` | `curl -u $A "$U/orders/99999"` |
| `error-no-route.json` | `curl -u $A "$U/nope"` |

Things the recordings show that the docs don't: line-item `price` is a JSON number while every other amount is a
string; unset text, weights and dimensions are `""`; variation `image` can be `null`; line `image.src` is `""`.

## Advanced Shipment Tracking (AST 4.0.5, free)

Recorded on 2026-11-02 from the dev store with the plugin installed by `docker/wordpress/setup.sh` (it also loads
AST's carrier list; without it a known provider comes back as `""`). `T=$U/../wc-shipment-tracking/v3`:

| File | Request |
|---|---|
| `shipment-tracking-index.json` | `curl -u $A $T` |
| `shipment-tracking-created.json` | `curl -u $A -X POST -H content-type:application/json -d '{"tracking_provider":"USPS","tracking_number":"9400111899223344556677","date_shipped":"2026-11-02"}' $T/orders/17/shipment-trackings` (then DELETE it) |
| `shipment-tracking-created-custom.json` | same with `{"custom_tracking_provider":"Acme Freight","custom_tracking_link":"https://acme.test/track/AF123","tracking_number":"AF123",…}` |
| `shipment-trackings.json` | `curl -u $A $T/orders/17/shipment-trackings` with both items above in place |
| `shipment-trackings-no-order.json` | `curl -u $A $T/orders/99999/shipment-trackings` |
| `shipment-tracking-rejected.json` | POST without `tracking_number` (400) |
| `shipment-tracking-gone.json` | `curl -u $A -X DELETE $T/orders/17/shipment-trackings/<id>` a second time (404, recorded 2026-12-15); the first answers 200 with the deleted item, shaped like `shipment-tracking-created.json` |

What the recordings show that the docs don't: a custom provider is read back with `tracking_provider: ""` (the link
stays), so a retry matches items by tracking number; the provider list endpoint stays `[]`; a store without the
plugin answers WordPress's `rest_no_route` 404 (`error-no-route.json`).

## Invoice orders (SPEC-freight, #243)

`invoice-orders.json`: three orders recorded on 2026-11-25 for the `toInvoice` tests, created with
`curl -u $A -X POST -H content-type:application/json -d @<order>.json "$U/orders"`, read back with
`curl -u $A "$U/orders?include=18,19,20&orderby=id&order=asc&dates_are_gmt=true"`, then deleted
(`DELETE $U/orders/<id>?force=true`). The customers are made up.

1. The sample invoice 27031 rebuilt on dev products: two of one line at 110.00 total, `UPS Ground` shipping 25.94, a
   fee line `Courtesy Shipping Discount` of -7.78, no tax, payment title `Visa ending in 2268`. Total 128.16.
2. A positive fee (`Liftgate fee` 75.00), a ship-to that differs from the bill-to, no shipping phone.
3. Three lines, one of them a variation (`Body Lotion - 16oz`), no fees.

The recordings show that a negative fee is how the store's manual discounts arrive (`fee_lines`, not
`coupon_lines`), and that a fee's `amount` comes back as `""` while `total` holds the value.

## Refunds (SPEC-returns, #372)

Recorded on 2026-12-14 from the dev store, on a throwaway order (35: 3 × Lavender Bar Soap, 1 × Vitamin C Serum,
5.00 flat rate, `cod`, Completed) that was deleted afterwards, with both products' stock put back. No tax rates are
set up in the dev store, so `taxes` is empty here; the line `taxes` shape (`[{ id, total, subtotal }]`) is from the
WooCommerce docs and the orders fixtures.

| File | Request |
|---|---|
| `refund-created-restock.json` | `POST $U/orders/35/refunds` with `{"amount":"0.00","reason":"Restock only [Woolrus R35-1/1]","api_refund":false,"restock_items":true,"line_items":[{"id":31,"quantity":2,"refund_total":"0.00","refund_tax":[]}]}` (201) |
| `refund-created.json` | the same with `{"amount":"29.00",…,"restock_items":false,"line_items":[{"id":32,"quantity":1,"refund_total":"24.00","refund_tax":[]},{"id":33,"quantity":0,"refund_total":"5.00","refund_tax":[]}]}` (33 is the shipping line) |
| `refunds.json` | `curl -u $A "$U/orders/35/refunds?per_page=100"` with both refunds above in place |
| `refund-declined.json` | `POST` with `"api_refund":true` on the `cod` order (the gateway can't refund through the API) |

What the recordings show that the docs don't: a refund WooCommerce refuses (a gateway that declines or can't refund
through the API, or `"Invalid refund amount."` for more than what's left) is a **500** with code
`woocommerce_rest_cannot_create_order_refund`, so the adapter reads that code as `rejected` rather than the store
being down. A 0 amount with `restock_items: true` is accepted and raises stock (107 → 109), which SPEC-returns open
question 2 needed. Both were recorded with the wrong flag: wc/v3 reads `api_restock`, not
`restock_items`, and a missing one means restock, so both restocked. Checked on 2026-12-14: a 0-amount refund of one
unit with `"api_restock":false` left stock at 110, and the same with `true` raised it to 111. Shipping is refunded as a `line_items` entry with the shipping line's id and quantity 0. Refund
line items come back with negative quantities and totals, and `refunded_payment` says whether the gateway paid out.
