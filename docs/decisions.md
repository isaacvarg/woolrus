# Woolrus V2 — Decisions

Agreed on 2026-10-14 while planning the rebuild. The SRS (`Woolrus — System Requirements Specification`) is the
functional reference; where this file disagrees with it, this file wins. Change a decision by editing it here
in the same PR as the code.

## Scope

| Decision | Choice | Notes |
| --- | --- | --- |
| Tenancy | One company, one WooCommerce store, one warehouse | No `storeId`/`warehouseId` across the schema. Ship-from address lives in Settings, not env vars. |
| Scope | The whole SRS, delivered in milestones | Returns are modelled now (tables exist) and built later. |
| Clean start | No data or code carried over from v1 | v1 stays at the `v1-legacy` tag. |
| Lumexia (ERP) | Lot traceability + SKU↔item link now; stock sync later | `PackageItem.lotCode/lumexiaLotId`, `Product.lumexiaItemId`. Lumexia exposes scoped API keys and `/api/items`, `/api/lots`. |

## Platform

| Decision | Choice | Why |
| --- | --- | --- |
| Hosting | Self-hosted Docker on the company network | |
| Floor client | Touch-first PWA on rugged Android tablets | Bluetooth scanners in HID (keyboard) mode work in the browser. Offline is not a hard requirement. |
| Native Android | Later, technology undecided | The API is built for it now: OpenAPI spec, bearer tokens, idempotent mutations. |
| Redis | Not used | Postgres covers jobs (pg-boss), pub/sub (LISTEN/NOTIFY) and sessions at this scale; jobs can be enqueued in the same transaction as the data change. |
| Background jobs | pg-boss in `apps/worker`, schema `pgboss` | Queue names and payloads in `@woolrus/core` (`jobs.ts`). `@woolrus/core` depends on pg-boss too: `enqueue(tx, …)` inserts a job on the caller's Prisma transaction, so web can queue work that exists only if its change commits (2026-10-15). |
| Live updates | Postgres LISTEN/NOTIFY → Server-Sent Events | Not built yet (FR-LIST-06). |

## Stack

- **Monorepo:** pnpm workspaces + Turborepo. Internal packages ship TypeScript source (`exports` → `src/*.ts`); Next.js
  transpiles them, the worker bundles them with tsdown.
- **Web:** Next.js 16 (App Router), React 19, TypeScript strict (TS 6.0.x; TS 7 is skipped until Next/Prisma tooling supports it).
- **Database:** Prisma 7 + Postgres 17, `@prisma/adapter-pg`. IDs are UUIDv7.
- **API:** oRPC. The contract in `@woolrus/contracts` is the single source of truth; `apps/web` implements it and
  serves it twice: `/rpc` (typed client for the web app) and `/api/v1` (REST, spec at `/api/openapi.json`).
- **UI:** Tailwind 4 + daisyUI 5 for styling; React Aria Components for anything interactive and complex
  (fields, combobox, menus, dialogs) so keyboard and screen-reader behaviour comes for free (WCAG 2.2 AA).
  Themes: light, dark, high-contrast (`contrast`).
- **Data fetching:** TanStack Query via oRPC's query utils. No Zustand unless a real need appears.
- **i18n:** next-intl, catalogs in `@woolrus/i18n` (en, es). No locale in URLs; a cookie / user preference picks it.
- **Auth:** Better Auth (Prisma adapter), Google + Discord + magic link, `bearer` plugin for Android.
- **Logging:** pino via `@woolrus/logger`; JSON lines with `requestId`, `userId`, `orderId` bindings.
- **Errors:** GlitchTip (self-hosted, Sentry-compatible, all-in-one on Postgres). SDK not wired yet.
- **Tooling:** Biome (lint + format), Vitest, Playwright (desktop + Galaxy Tab profiles), GitHub Actions.

## Rules the code follows

1. **No Next.js server actions.** Every mutation goes through an oRPC procedure. Server components may call
   `@woolrus/core` directly for reads.
2. **Routes are thin.** A procedure parses input (the contract does it), calls one `@woolrus/core` function, returns.
   Business rules, permissions, gates and state transitions live in core.
3. **Deny by default.** Every procedure passes the `authed` middleware; every core function takes an `Actor`
   and starts with `assertCan(actor, permission)`. Roles are a set per user; permissions are mapped in
   `core/src/permissions.ts`.
4. **Errors carry message keys, not English.** Core throws `AppError(kind, "errors.…")`; the API returns
   `{ data: { messageKey } }`; clients translate. The keys are the API's error codes.
5. **Creating mutations are idempotent.** They take a client-generated `idempotencyKey`; a replay returns the
   stored result (`withIdempotency`).
6. **Audit everything that changes state** (`recordAudit`), and record workflow transitions in `OrderStageEvent`.
7. **Optimistic locking on orders.** Workflow writes check and bump `Order.version`.

## Data model

Full model in `packages/db/prisma/schema/*.prisma`. Changes from the SRS's section 4:

- **Units:** weights in **ounces**, dimensions in **inches** (`Decimal`), money in **integer cents** + currency.
  Everyone and everything upstream (store, ShipStation, carriers, scales, staff) is imperial, and carriers
  round dimensions *up* to the next inch, so storing metric would create billing errors. FR-SET-06 is reduced
  to a display preference (`lb + oz` vs decimal `lb`).
- **`PackageItem`** holds "how many units of which line are in which box". `OrderItem` is never split or merged.
- **`OrderStageEvent`** replaces the per-stage columns of `OrderWorkflow`; `AuditEvent` covers everything else.
- **Labels are never deleted.** `ShippingLabel.status` tracks `PURCHASING → ACTIVE → VOID_REQUESTED → VOIDED`
  (or `PURCHASE_FAILED`, `VOID_REJECTED`); the `idempotencyKey` is recorded before the purchase call.
- **Notes** have `visibility` (internal / customer) and remember `wooNoteId` so nothing is posted twice.
- **Stations, PINs, badges:** `Station`, `StationActivation`, `User.pinHash/badgeCode`. Stations auto-lock after
  `Settings.stationIdleLockMinutes` (default 10). **Idle lock per station** (SPEC-identity amendment 4,
  2026-12-02): `Station.idleLockMinutes` is null (follow the setting), 1–120 (its own limit) or 0 (**Never**),
  decoded only in core's `identity/idle-lock.ts`; a CHECK keeps the range. Per station, not per user: the risk of an
  open turn depends on where the device is, and a user exemption would follow the person onto shared tablets.
  Never is allowed for everyone, Admins included, knowing decision 4 (an Admin's open turn is admin powers).
  The limit is read on every request, so a change applies to the open turn at once. **Station-only users** (no email, unlock stations only;
  SPEC-identity amendment 1, 2026-11-10) keep `User.email` required and unique, as Better Auth expects, by
  holding a reserved placeholder, `<random uuid>@station.invalid` (`.invalid` can never receive mail, RFC 2606).
  Chosen over a nullable column, which would touch every Better Auth read and its Prisma adapter for users who
  never have a session. "Station-only" is derived from the address by one core helper, `isStationOnly`, never
  a flag that could disagree, and the placeholder never leaves core (APIs return `email: null`). Station-only
  users can't be **Admin**: that would make a 6-digit PIN the only credential for full admin access.
  An admin can **add an email** to one, which makes them a regular user with the same id. The address is stored
  with `emailVerified: true` (2026-11-10): Better Auth 1.7.8's magic-link verify returns 500 for an existing
  unverified user, because its lock row in `verifications` gets a base64url id unless `generateId` is `"uuid"`,
  and ours is `false` with uuid columns. A station-only user has no accounts or sessions for that step to revoke.
  `generateId` and the schema stay as they are.
  **Station setup codes** (SPEC-identity amendment 3, 2026-11-19): an admin can also make a tablet a station
  without signing in on it. From their own signed-in device they name the station and get a **one-time code**
  (10 Crockford base32 characters, 50 bits, shown `XXXXX-XXXXX`, plus a QR of the setup link); the tablet
  redeems it from `/station/setup`, linked from the sign-in page. Only its SHA-256 is stored
  (`StationSetupCode`). It's a code per device, never a standing secret or env-var bootstrap, so "an admin
  approves every station" stays true. The admin issues and the device redeems (not the reverse), so there's no
  polling, no pending state and no public "create a request" endpoint. **Issuing needs a personal session**: a
  guessed admin PIN on a station shouldn't also mint stations. **10 minutes, at most 5 open codes**, no app rate
  limiter: 300,000 guesses at 100 a second against 2^50 is about a 1-in-4-billion chance. Wrong, used, expired,
  cancelled codes and a code whose issuer was deactivated all give the **same error**. Opening the link only
  pre-fills the code (prefetchers can't burn it); the page sends `Referrer-Policy: no-referrer` and drops the
  code from its URL. **Make this device a station** stays alongside it.
- **Approvals** (SPEC-identity amendment 2, 2026-11-12): some actions need a second person's say-so, given in
  person with their PIN or badge on the requester's screen; the station stays on the requester. It lives in
  `identity` (`core/src/identity/approvals.ts`, one `Approval` table), not a module of its own: it's identity's
  PIN and badge checking plus a row. The credential travels with the action and is checked before the action's
  transaction, so a wrong PIN is counted even though the action fails; the `Approval` row is written inside it,
  so it exists only if the action committed. Nothing is stored ahead, so there's no unused approval to replay.
  **One PIN lockout:** approval PINs and lock-screen PINs share the 5-tries/15-minute counter, so the dialog is
  not a second place to guess PINs. **A PIN or badge is required everywhere:** a personal session never
  approves, so an Admin left signed in at a desk can't be used to approve. **Never your own request**, for every
  kind; a hand-written `CHECK (requested_by_id <> approved_by_id)` enforces it in the database too. Each
  `ApprovalKind` names a permission (`permissions.ts`), never hardcoded names, and the kind's module adds it.
  A reason (1–200 characters) is always required.
- **Box picker groups** (SPEC-packing amendment 2, 2026-11-24, decisions 23–33): an amendment to packing, not
  a module; the columns preference is added to `identity`'s user preferences. **Columns are per user** (1 or 2,
  default 1), saved on the user next to language and theme so they follow the person to any station, and set in
  the account menu rather than toggled in the picker. Two drop to one below 480 px; tablets keep two. **A box
  is in at most one group** (`Box.groupId`), so no box shows twice. **One group order for everyone**, set by an
  Admin with Move up / Move down (keyboard- and tablet-friendly, no drag-and-drop library): it's the floor's
  shared map of the shelves. **Groups are display only**: the suggestion, checks, box barcodes, carriers and QA
  ignore them. Boxes inside a group stay A–Z, with no manual order. **Deleting a group ungroups its boxes**
  (groups hold no history, so no archive). The picker (`arrangeBoxPicker` in `core/src/packing/picker.ts`) shows
  the split/unknown message, then **the suggestion once**, full width with a border and the badge (not colour
  alone) and not repeated in its group, then the groups in order, then the ungrouped boxes under **"Other
  boxes"**. A group with nothing to show (empty, all archived, or only the suggestion) is hidden, and with no
  groups at all the picker has no headings, as before.
- **Moving an order into a pick → QA → pack zone** (SPEC-zones review, 2026-11-25): it lands on the first stage
  of the new zone's order that it hasn't done, and parcel packing never counts as done for freight. So a Standard
  order that is packed, or already in QA, lands in the freight zone's **QA**, not in Packing: QA checks the
  picked lines, and Packing then turns the boxes into pallets. Landing in Packing would skip line QA, since
  nothing between Packing and Ready checks it there. In a pick → pack → QA freight zone it lands in Packing.
  This replaces the spec's first draft ("already packed for parcels → back to Packing"). A claim moves with the
  order only while the order keeps its stage and the claim's holder works in the new zone.
- **Line item rules can match part of a name** (2026-11-30): the `lineItem` condition, shared by zone rules
  and priority rules, gains `match: "nameContains"` (case-insensitive substring) beside exact SKU and exact
  name. Every product has a `Drum` variation, and exact names would need one rule per variation (a rule holds
  at most 5 conditions, all ANDed). Exact `sku` and `name` matching are unchanged.
- **WooCommerce payloads** are stored raw (`rawPayload` jsonb) so fields can be promoted to columns later.
- **Settings** is a single row; secrets are stored AES-GCM-encrypted with `SETTINGS_ENCRYPTION_KEY`.
- **Returns** (`ReturnRequest`, `ReturnItem`), **manifests**, **priority rules**, **webhook inbox** and
  **idempotent requests** have tables already.

Constraints Prisma can't express are hand-written at the end of the init migration: one live label per package,
one selected rate per package, a label belongs to a package *or* a return, a note has at most one narrow target,
positive quantities and dimensions, single-row settings. **Keep them when editing migrations.**

## Integrations

- **WooCommerce:** REST v3 only (no WPGraphQL / WooGraphQL Pro) + `order.created`/`order.updated` webhooks with
  polling as fallback. Auth is basic auth with a consumer key/secret (HTTPS in production).
- **No sync cron endpoint** (2026-10-15): FR-SYNC-08's `POST /api/sync/pull` + `SYNC_SECRET` is replaced by the
  worker's schedule (a 1-minute tick honouring `Settings.syncIntervalMinutes`), the admin's **Sync orders now**
  and `pnpm sync:pull`. No shared secret to leak, and nothing outside the app can start a sync.
- **Integration URL moves clear secrets** (2026-10-15): when `wooStoreUrl` or `lumexiaBaseUrl` changes origin
  (scheme, host or port) or is removed, that integration's saved secrets are cleared in the same update (audited
  `secret.clear`, reason `urlChanged`), so keys never follow a URL to another server. A path-only change, or a
  first URL where there was none, keeps them. Exception (2026-10-27, carriers ship review): Bridge Source has no
  default host, so its first base URL is a move too, and credentials saved before it are cleared.
- **Samples don't need a lot by default** (2026-11-30, #240; changes SPEC-lumexia decision 3): a product whose SKU
  ends in `S` (the 4oz samples, `BASE1480S` for `BASE1480`) is a sample. With no lot override it never needs a
  lot, whatever its Lumexia types; an override of `true` still turns lots on. Samples link to their full size's
  item, so the type rules alone would demand a lot for every sample. Variations (e.g. a "Pack Size: Sample"
  option) aren't covered: lot rules are per product.
- **Shipping providers** (2026-10-27, SPEC-carriers): labels go through a `ShippingProvider` seam, one adapter per
  provider, each enabled separately with its own encrypted credentials (`ShippingProviderAccount`); only enabled
  providers are queried and their rates are merged, cheapest pre-selected. **ShipStation** API v2 is the first
  (UPS is reached through it, no UPS adapter); **Bridge Source** follows as module `bridge-source`. The ShipStation
  key moves from `Settings` to its provider account.
- **Ship-to fallback never mixes locations** (2026-10-27, carriers review; changes FR-SHIP-03): the street, line 2,
  city, state, postal code and country come from the shipping address as a block, or from billing as a block when
  shipping has none of them. A partial shipping location is `INCOMPLETE`, not filled from billing. Name, company,
  phone and email still fall back field by field. v1 fell back field by field for everything, which could put
  billing's apartment on the shipping street.
- **Lumexia:** its REST API with a scoped API key. **Storage:** S3-compatible (RustFS).
  Each sits behind an adapter interface in core so it can be swapped. Storage is reached with `aws4fetch`-signed
  `fetch` (path-style, `S3_*` env); its bucket is created private if missing when the worker starts and on first use
  in web, and health reports `storage`.
- **Note attachments are served through the app, not signed URLs** (2026-10-20, SPEC-notes decision 1; deviation
  from FR-NOTE-03). `GET /api/attachments/{id}` and `/thumb` resolve the actor, check `order.read` on every
  request and stream from storage (`Cache-Control: private, max-age=3600, immutable`, `nosniff`, inline). Storage
  stays off the floor network, no URL grants access by itself (NFR-SEC-05), and listing notes signs nothing
  (NFR-PERF-03). Photos are stored only as the processed WebP (2048 px, metadata stripped) plus a 400 px thumbnail.
- **Email provider: Resend** (2026-10-20, SPEC-identity decision 1), through its HTTP API with `fetch`, no SDK:
  `POST https://api.resend.com/emails` with `Idempotency-Key`. Behind the `EmailSender` adapter in
  `packages/core/src/adapters/email/`; configured by `Settings.emailFrom` and the `resendApiKey` secret. Without a
  key the log sender is used and health reports `email: "unconfigured"` (a go-live blocker in production). 4xx is a
  permanent failure; 429/5xx retry through pg-boss. Magic links are sent right after the response (never queued), invitations by the `email.send` job.

## Deployment

- CI builds four images from `docker/Dockerfile` — `web`, `worker`, `migrate`, `backup` — and pushes them to
  GHCR (`ghcr.io/isaacvarg/woolrus-*`, public, so the host pulls without a login).
- The host runs `docker/compose.prod.yml`: `migrate` runs and exits, then `web` and `worker` start.
- **Self-contained compose** (2026-11-19): the prod compose file plus a `.env` beside it is the whole deploy, so it
  can be pasted into Arcane. No bind-mounted repo files: the backup script is baked into the `backup` image
  (superseding "no new image" in `SPEC-operations.md`), the Postgres init SQL is an inline `configs:` entry, and
  dumps go to a named volume unless `BACKUP_PATH` names a host folder. The env file is `.env`, not `.env.prod`,
  because compose only reads `.env` for `${...}` substitution.
  Upgrade with `docker compose -f compose.prod.yml pull && docker compose -f compose.prod.yml up -d`.
- **Releases don't depend on Actions** (2026-12-02): `scripts/release.sh <main|vX.Y.Z>` publishes the same images
  from a workstation during an Actions outage, and `release.yml` runs its `plan` mode so both follow one set of
  rules: an image already pushed for a commit is re-tagged, not rebuilt; a run for a commit that is no longer
  main's head does nothing; `:latest` only moves to the newest `vX.Y.Z`. The host pins `WOOLRUS_VERSION`.

## Open items

- **WooCommerce plugins:** pull real orders from the production store and check `meta_data` for ACF fields and
  bundle/composite line items before modelling them (we don't know yet whether ACF matters for orders).
- **Google / Discord OAuth apps** need creating; redirect URI `https://<host>/api/auth/callback/<provider>`.
- **GHCR visibility:** the images are public. If the repo goes private, the host needs a GHCR login with a
  `read:packages` token.
- **Note upload memory** (notes review, 2026-10-21): a full note upload (10 photos at the 15 MB limit, 160 MB
  request cap) peaks around 300 MB in web: the parsed multipart body plus `preparePhotos`' copies, which are all
  checked before any is processed. Decoding one 40-megapixel photo with sharp adds about 160 MB. Three full uploads
  at once could exhaust a small host. Real tablet photos are 3–5 MB, so this is unlikely today. Before production:
  size the web container for it, or limit concurrent note uploads, or check each photo from its header and drop
  its bytes before the next is read.
- **Voice memo checks** (notes ship review, 2026-10-21): a voice memo is accepted by its container's magic bytes
  and stored as uploaded, up to 15 MB; `durationMs` comes from the client and is only range-checked. So any
  signed-in user can store arbitrary bytes behind an audio header (an MP4 video passes as `audio/mp4`), and
  nothing limits uploads per user. Served as `audio/*` with `nosniff` and a sandbox CSP, so it can't run in the
  browser. Before production: a per-user upload rate limit and byte budget, refusing memos far larger than
  their duration allows (about 40 bytes per ms), refusing MP4s with a video track, and tracking bucket size.
