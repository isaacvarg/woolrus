# Development: fresh start

Clears every order, and everything that hangs off one, from a database while keeping its configuration and
its people. Use it to start the floor over (an empty queue, "Batch 1" again) without re-inviting staff or
setting up stations, boxes, zones and carriers again.

## What it keeps and what it deletes

- **Kept:**
  - people: users, sign-in sessions and accounts, invitations;
  - stations, with their setup codes and activations;
  - configuration: settings, boxes and box groups, zones, zone rules, user zones, priority rules, pick groups;
  - products;
  - shipping: provider accounts, carriers and services, freight carriers;
  - Rate Lab, its runs included;
  - `sync_runs`, so the next poll carries on from now instead of importing every open Woo order;
  - service heartbeats;
  - the audit trail for configuration changes.
- **Deleted:**
  - orders and lines;
  - combined orders and combine dismissals;
  - the floor's work: stage events, voids, scan misses, pick batches;
  - packing: packages, package items, lots, check trips;
  - approvals;
  - notes and attachments;
  - quality issues and returns;
  - shipping: rates, rate fetches (not Rate Lab's), labels, manifests, label prints, freight bookings and
    paperwork;
  - inbound webhooks and idempotency keys;
  - the audit rows about any of those.

## Before you run it

1. Stop the web app and the worker.
2. Take a fresh backup (see [runbook-backup-restore.md](runbook-backup-restore.md)).
3. For a dry run, change `COMMIT` to `ROLLBACK` at the bottom. Either way, it prints counts before it ends.

## Run it

Save the SQL below as `fresh-start.sql`, then run it against the V2 dev database (compose project
`woolrus-v2-dev`, port 5442):

```bash
docker exec -i woolrus-v2-dev-postgres-1 sh -c 'psql -U "$POSTGRES_USER" -d woolrus' < fresh-start.sql
```

For another database, change `-d woolrus` to its name. Never point it at v1's containers (compose project
`woolrus`, port 5432).

## The script

Combined orders link both ways, and each link blocks deletes: an order points at its group, and a group
points at its lead order. So the script clears the orders' group links and deletes the groups before it
deletes the orders.

```sql
-- Fresh start: delete every order and everything that hangs off one, keep configuration and people.
--
-- Kept: users, sign-in sessions and accounts, invitations, stations (+ setup codes, activations),
--   settings, boxes and box groups, zones, zone rules, user zones, priority rules, pick groups, products,
--   shipping provider accounts, carriers and services, freight carriers, Rate Lab (runs included),
--   sync_runs (so the next poll carries on from now instead of importing every open Woo order),
--   service heartbeats, and the audit trail for configuration changes.
-- Deleted: orders, combined orders (order groups, combine dismissals), lines, stage events, voids,
--   scan misses, pick batches, packages, package items, lots, check trips, approvals, notes and
--   attachments, quality issues, returns, rates, rate fetches (not Rate Lab's), labels, manifests, label
--   prints, freight bookings and paperwork, inbound webhooks, idempotency keys, and the audit rows about
--   any of those.
--
-- Run it with the web and worker stopped, after a fresh backup. It prints counts before committing;
-- change COMMIT to ROLLBACK at the bottom for a dry run.

\set ON_ERROR_STOP on
BEGIN;

-- Labels first: they hold Restrict links to packages, returns and rate quotes.
DELETE FROM label_prints;
DELETE FROM shipping_labels;
DELETE FROM manifests;
-- Rates hold Restrict links to rate quotes.
DELETE FROM shipping_rates;
DELETE FROM rate_fetches WHERE lab_run_id IS NULL;   -- cascades rate_quotes
DELETE FROM pick_batches;                            -- cascades pick_batch_orders
DELETE FROM approvals;
-- Combined orders: orders and their groups hold Restrict links to each other, so unlink the orders
-- before deleting the groups.
UPDATE orders SET group_id = NULL WHERE group_id IS NOT NULL;
DELETE FROM order_groups;
-- Cascades lines, stage events, voids, scan misses, packages (items, lots, check trips), notes
-- (attachments), quality issues, returns (items), freight bookings and paperwork, combine dismissals.
DELETE FROM orders;
DELETE FROM inbound_webhooks;
DELETE FROM idempotent_requests;
DELETE FROM audit_events
WHERE order_id IS NOT NULL
   OR entity_type IN (
     'Order', 'OrderItem', 'Package', 'PackageItem', 'PackageCheckTrip', 'ShippingLabel', 'Manifest',
     'Note', 'QualityIssue', 'ItemVoid', 'ScanMiss', 'PickBatch', 'Approval', 'FreightBooking',
     'FreightPaperwork'
   );

-- "Batch 1" again.
SELECT setval(pg_get_serial_sequence('pick_batches', 'number'), 1, false);

SELECT 'orders' AS t, count(*) FROM orders
UNION ALL SELECT 'order_groups', count(*) FROM order_groups
UNION ALL SELECT 'packages', count(*) FROM packages
UNION ALL SELECT 'shipping_labels', count(*) FROM shipping_labels
UNION ALL SELECT 'audit_events (kept)', count(*) FROM audit_events
UNION ALL SELECT 'users', count(*) FROM users
UNION ALL SELECT 'stations', count(*) FROM stations
UNION ALL SELECT 'boxes', count(*) FROM boxes
UNION ALL SELECT 'zones', count(*) FROM zones
UNION ALL SELECT 'settings', count(*) FROM settings;

COMMIT;
```
