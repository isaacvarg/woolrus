# Spec: `identity`

**Milestone:** M2 · **Depends on:** `settings` · **Used by:** every module (the `Actor`), `picking`/`packing`/`qa`
(station actors on the floor), `operations` (email health) · **State:** done; amendment 1 (station-only users,
2026-11-10) is **done** (tickets #171–#174); amendment 2 (approvals, approved 2026-11-12) is **done** (tickets #179–#180);
amendment 3 (station setup codes, approved 2026-11-19) is **done** (tickets #222–#223); amendment 4
(idle lock per station, approved 2026-12-02) is **done** (ticket #294) · **Issue:**
[#21](https://github.com/isaacvarg/woolrus/issues/21); amendment 1:
[#170](https://github.com/isaacvarg/woolrus/issues/170); amendment 2:
[#177](https://github.com/isaacvarg/woolrus/issues/177); amendment 3:
[#221](https://github.com/isaacvarg/woolrus/issues/221); amendment 4:
[#284](https://github.com/isaacvarg/woolrus/issues/284)

> **Amendment 1 (approved 2026-11-10): station-only users.** Some floor staff have no email address, or shouldn't
> need one to work. An admin can now create a user with just a name, roles and a PIN. That user can only unlock
> stations and never signs in personally, until an admin adds an email for them. Everything marked *(A1)* below
> belongs to this amendment.

> **Amendment 2 (approved 2026-11-12): approvals.** Some actions need a second person's say-so. A QA or Admin user
> approves one action on someone else's screen with their PIN or badge, and the station stays on the person who
> asked. The approval travels with the action, is checked in its transaction and is stored as an `Approval` row.
> It's a general mechanism: each kind of approval names its own permission. The first kind is `packing`
> amendment 1's blocked packing checks. Everything marked *(A2)* below belongs to this amendment.

> **Amendment 3 (approved 2026-11-19): station setup codes.** Today an admin makes a tablet a station by signing in
> on it personally. With no Resend key, that means copying a magic link out of the server log onto the tablet, and
> with Google it means putting the admin's account on a shared device. Now an admin issues a **one-time setup
> code** from their own signed-in device (name the station, get a short code and a QR code), and the tablet
> redeems it from the sign-in page without anyone signing in on it. The code is single use, expires after 10
> minutes and is stored only as a hash. An admin still approves every station; there is no standing secret.
> **Make this device a station** stays. Everything marked *(A3)* below belongs to this amendment.

> **Amendment 4 (approved 2026-12-02, issue [#284](https://github.com/isaacvarg/woolrus/issues/284)): idle lock per
> station.** Some stations shouldn't make their user enter a PIN again every 10 minutes, for example a desk only one
> person works at. An admin can now give a station its own idle-lock time, or set it to **Never**. A station without
> its own time follows `Settings.stationIdleLockMinutes` as before. The setting belongs to the station, not the
> user: the risk of an open turn depends on where the device is and who can walk up to it. Lock, switching user,
> revoking the station and deactivating the user still end a turn on every station. Everything marked *(A4)* below
> belongs to this amendment.

Project-wide commands, structure, code style, testing levels and boundaries are in [`../../SPEC.md`](../../SPEC.md);
this spec only adds what is specific to `identity`.

## Objective

Decide who can get in and who is acting. Admins invite people and give them roles. Floor staff share rugged tablets
("stations") and switch onto any of them in seconds with a PIN or a badge scan, without a Google or email sign-in
on the tablet. Every action is attributed to the right person and station.

- **SRS:** FR-SET-04 (invite users, assign roles, deactivate), NFR-SEC-02 (sign-in limited to invited users),
  FR-SET-03 (language, theme, sidebar, log out, persisted per user), §7.1 defect #3 (any account gets full access).
- **decisions.md:** stations, PINs and badges with idle lock after `Settings.stationIdleLockMinutes`; the email
  provider open item, decided here as **Resend** (2026-10-20).
- **Users:** Admins manage users, invitations and stations. Everyone signs in personally on their own device or
  desktop, or unlocks a shared station.
- **Why now:** M2 puts real staff on the floor. `picking` and `packing` need many people on a few shared
  tablets, with each tap attributed to the right person.

### Two ways to act

| | Personal sign-in | Station |
|---|---|---|
| Device | Your own desktop or phone | A shared tablet registered by an admin |
| How | Google, Discord or magic link (Better Auth session) | Tap your name + PIN, or scan your badge |
| Lasts | Better Auth session lifetime | Until idle lock, manual lock, or the next person unlocks |
| Actor | `{ userId, roles, stationId: null }` | `{ userId, roles, stationId }` |
| Permissions | The user's roles | **The same:** the user's roles, nothing added or removed (decided 2026-10-20) |

Any user can unlock any active station. The station only says *where* the action happened.

**Station-only users (A1)** have only the right-hand column: no email, no personal sign-in, no Better Auth
session. They unlock a station with their PIN or badge like anyone else. Since a station has to be registered by an
admin first, they can only work on devices the admin set up, which keeps NFR-SEC-02 ("sign-in limited to invited
or allow-listed users") intact: they can't sign in anywhere, only unlock.

### User stories

1. As an admin, I invite `ana@…` as Picker + Packer. She gets an email, signs in with Google or a magic link, and
   lands in the app with exactly those roles. Someone without an invitation can't sign in at all.
2. As an admin, I change a user's roles, or deactivate someone who left. A deactivated user is signed out
   everywhere at once, dropped from any station, and can't sign back in.
3. As an admin, I set a user's 6-digit PIN and issue them a badge, which I print.
4. As an admin, I sign in on a new tablet, choose **Make this a station**, and name it "Pack 2". My personal session
   on that tablet ends, and the tablet now shows the station lock screen.
5. As a packer, I walk up to any station, tap my name and enter my PIN, or scan my badge. I'm working as myself in
   two seconds, and my actions record me and "Pack 2".
6. As a packer, I leave the tablet. After the idle-lock time it locks itself. If I come back sooner, the next person
   can still switch onto it, which locks me out.
7. As anyone, I pick English or Spanish, light/dark/high-contrast, and collapse the sidebar. My choices follow me
   to every device and station.
8. As an admin, I see every station, who is on it now and when it was last used, and I can rename or revoke it.
9. *(A1)* As an admin, I choose **Add station user**, enter "Luis", tick Picker, and type or generate a PIN. Luis
   now has a tile on every station and can unlock with that PIN right away. Nobody gets an email. I can issue
   him a badge, change his roles, reset his PIN, or deactivate him, the same as anyone else.
10. *(A1)* As an admin, I can't give a station-only user the Admin role: admin powers need a person who can also
    sign in personally.
11. *(A1)* As an admin, Luis now has an email address. I choose **Add email** on his row and enter it. He gets an
    email telling him he can now sign in, and signs in with a magic link. He's the same user, with the same
    history, PIN and badge, and he can now sign in personally like anyone else.
12. *(A2)* As a packer, I try to complete an order that needs approval. A dialog lists what's being approved,
    shows tiles for the people who may approve it (never me), and asks for a reason. Maria (QA) taps her tile and
    enters her PIN, or scans her badge, and types "pail is in the large box, rate checked". The order moves on. The
    station is still mine, and the record shows that I asked, Maria approved, on "Pack 2", and why.
13. *(A2)* As an approver, five wrong PINs in the approval dialog lock my PIN for 15 minutes, the same as five wrong
    PINs on the lock screen. A wrong PIN never completes the action.
14. *(A2)* As an admin at my desk, I can approve too, but only once I have a PIN or badge. Being signed in isn't
    enough.
15. *(A3)* As an admin on my phone or desktop, I open **Stations**, choose **Add station**, and name it "Pack 3". I
    get a code like `7KQ4M-XD2RA`, a QR code and a 10-minute countdown. On the new tablet I tap **Set up this
    device as a station** on the sign-in page and type the code, or scan the QR code with the tablet's camera.
    The tablet shows the "Pack 3" lock screen. Nobody signed in on the tablet, and my dialog says "Pack 3 is set
    up".
16. *(A3)* As an admin, a code I issued but haven't used is listed under the stations with its name and time left,
    and I can cancel it. Once used, expired or cancelled, it does nothing.
17. *(A3)* As someone who found or guessed a code, a wrong, used, expired or cancelled code all give the same
    "That code doesn't work" message, so I can't tell which codes once existed.
18. *(A4)* As an admin, the shipping desk is only ever used by Ana. I open **Stations**, choose **Idle lock…** on
    its row and pick **Never**. Ana unlocks it once in the morning and doesn't enter her PIN again until she
    presses Lock. The packing tablets still lock after the default 10 minutes.
19. *(A4)* As an admin, I give the QA bench 30 minutes, so long checks don't lock it, and later set it back to
    **Use the default**.

## Scope

**In:**
- Users admin: list, change roles, deactivate/reactivate, set/clear PIN, issue/revoke badge.
- Invitations: create, resend, revoke, list. Sent by email.
- Sign-in hardening: refuse deactivated users; only send magic links to known or invited addresses; translated
  sign-in page with Google, Discord (when configured) and magic link.
- Stations: register this device, rename, revoke, list. Lock screen, unlock by PIN or badge, switch user, manual
  lock, idle lock enforced on the server.
- Resolving the actor from either a personal session or a station.
- Email: `EmailSender` adapter, Resend implementation, log implementation for dev, email settings + a "Send test
  email" action, invitation and magic-link templates in en/es, an `email` entry in `/api/health`.
- User preferences (FR-SET-03) and log out.
- *(A1)* Station-only users: create one with name + roles + PIN; the same admin actions as for any other user;
  marked "Station only" in the users list; no email, personal sign-in or Admin role.
- *(A1)* Adding an email to a station-only user, which makes them a regular user.
- *(A2)* Approvals: checking an approver's PIN or badge against the shared lockout, the rules every approval
  follows, the `Approval` table, the approver tiles read, and a reusable approval dialog in `apps/web`.
- *(A3)* Station setup codes: issue (name + code + QR), list open ones, cancel, and redeem on the device from a
  `/station/setup` page linked from the sign-in page.

**Out (owned elsewhere or later):**
- *(A2)* Deciding which actions need an approval, and their permission. Each kind belongs to the module whose
  action it guards (the first is `packing` A1).
- *(A2)* Approvals that wait for someone, such as a request queue, notifications, or approving later from another
  device. An approval is only ever given in person, at the moment the action runs.
- *(A2)* An approvals report or screen. Rows are written now; reading them waits for `reporting`.
- *(A3)* A standing station secret, an env-var bootstrap, or any way to make a station that no admin approved
  for that one device (decision 24).
- *(A3)* Re-pairing a revoked station's row to a new device: issue a new code for a new station instead.
- *(A3)* App-level rate limiting of redemption. The code's 50 bits make guessing pointless within 10 minutes;
  per-IP limits stay the deploy concern listed below.
- *(A1)* Going the other way: removing a regular user's email to make them station-only.
- *(A1)* Bulk import of station users (CSV).
- Native Android station auth (bearer device token). The design keeps it possible: the station token is opaque and
  could later travel in a header.
- Password sign-in, 2FA, SSO beyond Google/Discord.
- Per-station role restrictions (e.g. "this tablet is packing only").
- Releasing a locked user's order claims: claims expire lazily (`workflow`).
- Email for anything other than invitations and sign-in (customer notifications are SRS §7.2).
- The client-IP rate-limit config for production (deploy concern, tracked for go-live).

## Design

### Actor resolution (`apps/web/src/server/actor.ts`)

`resolveActor(headers)` becomes the one rule for both modes, in this order:

1. **Better Auth session** (cookie or bearer) for an active user → personal actor, `stationId: null`.
2. Else a **station cookie** (`woolrus_station`, httpOnly, Secure outside dev, SameSite=Lax, 400-day max age) whose
   SHA-256 matches an active `Station.tokenHash` → look up the station's open activation:
   - none, or the user is inactive → **locked**;
   - `lastActivityAt + stationIdleLockMinutes < now` → end it (`IDLE`) and return **locked** (lazy, like claims;
     no job). *(A4)* The limit is the station's own `idleLockMinutes` when it has one; a station set to **Never**
     skips this step;
   - else → station actor `{ userId, roles, stationId }`, and `Station.lastSeenAt` is updated (at most once a
     minute).
3. Else → signed out.

The `authed` middleware returns `UNAUTHORIZED` with `errors.station.locked` (vs `errors.unauthenticated`) so the
client knows to show the lock screen rather than the sign-in page. Station-only procedures (unlock, status) use a
separate `stationDevice` middleware that requires a valid station cookie but no unlocked user.

A device with a station cookie never shows the personal sign-in page: `(app)` routes redirect to `/station` when
locked. If a personal session and a station cookie are both present (an admin signed in on a station), the personal
session wins for that request. Registering a station signs out the session, so this only happens if someone signs
in on purpose, and unlocking the station by PIN or badge signs it out too, so the worker who unlocks is the one
acting (ship review, 2026-10-20).

### Services (`packages/core/src/identity/`)

| Function | Permission | Notes |
|---|---|---|
| `listUsers(db, actor, { search?, page, pageSize })` | `user.manage` | Name order, 50 a page (max 100), search by name or email. Name, email, roles, active, `hasPin`, `hasBadge`, `pinLockedUntil`, last activity. Never `pinHash` or badge hash. *(A1)* `email` is `null` and `stationOnly: true` for station-only users; search never matches their placeholder |
| *(A1)* `createStationUser(db, actor, { name, roles, pin, idempotencyKey })` | `user.manage` | Below |
| *(A1)* `addUserEmail(db, actor, { id, email, idempotencyKey })` | `user.manage` | Below |
| `updateUserRoles(db, actor, { userId, roles })` | `user.manage` | ≥ 1 role. Audited with before/after. *(A1)* Refuses `ADMIN` for a station-only user (`errors.users.stationOnlyAdmin`) |
| `deactivateUser(db, actor, { userId })` | `user.manage` | `active=false`, delete their Better Auth sessions, end their open activations (`MANUAL`), audited. Idempotent |
| `reactivateUser(db, actor, { userId })` | `user.manage` | Audited |
| `setPin(db, actor, { userId, pin })` | `user.manage` | Hash with scrypt (Node `crypto`, per-user salt), reset failed attempts/lock. Audited as `user.pin.set`, never the PIN |
| `clearPin(db, actor, { userId })` | `user.manage` | Audited |
| `issueBadge(db, actor, { userId })` | `user.manage` | New random code, `WRB-` + 20 Crockford base32 chars. Stores **SHA-256 of it** in `badgeCode`, so a DB read can't make badges. Returns the code **once** for printing. Replaces any old badge |
| `revokeBadge(db, actor, { userId })` | `user.manage` | Audited |
| `listInvitations` / `createInvitation` / `resendInvitation` / `revokeInvitation` | `user.manage` | Below |
| `listStations` / `registerStation` / `renameStation` / `revokeStation` | `station.manage` | Below |
| `stationStatus(db, station)` | station device | Station name, active user (if any), and the unlock tiles: active users with a PIN, name + initials only |
| `unlockWithPin(db, station, { userId, pin })` / `unlockWithBadge(db, station, { code })` | station device | Below |
| `lockStation(db, actor)` / `touchStation(db, actor)` | station actor | Manual lock; activity ping |
| `getPreferences` / `updatePreferences(db, actor, patch)` | any signed-in user | `locale`, `theme`, `sidebarCollapsed` |

**Last-admin guard:** `updateUserRoles` and `deactivateUser` refuse (`CONFLICT`, `errors.users.lastAdmin`) any change
that would leave no active Admin. An admin can't deactivate themselves or remove their own Admin role
(`errors.users.self`). `ADMIN_EMAILS` still bootstraps an admin on first sign-in.

### Station-only users (A1)

- **Storage:** no schema change. `User.email` stays required and unique, as Better Auth expects. A station-only
  user gets a reserved placeholder, `<random uuid>@station.invalid`. `.invalid` is reserved (RFC 2606), so the
  address can never exist or receive mail. `emailVerified` stays `false`. One core helper,
  `isStationOnly(email)`, is the only place that knows the domain. Every rule below goes through it, and the
  placeholder never leaves core: contracts return `email: null` + `stationOnly: true`.
- **`createStationUser({ name, roles, pin, idempotencyKey })`:** `name` 1–80 chars, trimmed. ≥ 1 role, never
  `ADMIN` (`errors.users.stationOnlyAdmin`). `pin` follows the PIN rules (the dialog can **Generate** one, as for
  Set PIN). In one transaction: create the user with the placeholder email, `active: true`, the PIN hashed as in
  `setPin` (hashed before the transaction), and audit `user.create` with `{ stationOnly: true, roles }`. Never the
  PIN. Returns the `UserSummary`. Names needn't be unique, as for invited users: the dialog warns when an
  active user already has the same name (case-insensitive, trimmed) but doesn't block it (decision 13).
- **`addUserEmail({ id, email, idempotencyKey })`:** only for a station-only user (otherwise `CONFLICT`,
  `errors.users.notStationOnly`) who is active (otherwise `CONFLICT`, `errors.users.addEmailInactive`: a
  deactivated user can't sign in, and reactivating doesn't resend the email, so reactivate first). The email is lowercased and can't use the reserved domain. Refused with
  `CONFLICT` if another user has it (`errors.users.alreadyExists`) or it has an open invitation
  (`errors.users.invitationPending`: revoke it first, so one address never leads to two accounts). In one
  transaction: replace the placeholder, set `emailVerified: true` (decision 15), audit `user.email.add` with
  the address, and enqueue an `email.send` job with a new **`accountEnabled`** template ("<admin> set up sign-in
  for you", linking to `/sign-in?email=<address>`, no expiry line, English like invitations). From then on the user is regular:
  `stationOnly` is `false`, and Admin can be given. The user keeps their `id`, roles, PIN, badge and history.
  - **First sign-in** is by the magic link in the `accountEnabled` email, through the existing "existing active
    user" path. `sendMagicLink` and `mayStartSession` let them in once the placeholder is gone.
  - **Google and Discord** (checked in Better Auth 1.7.8's `handleOAuthUserInfo`, #174): we set no
    `account.accountLinking`, so linking is on, no provider is trusted, and `requireLocalEmailVerified` is
    `true`. An existing user with no linked account is linked implicitly only when the provider reports the
    address as verified *and* our user is `emailVerified`. Because `addUserEmail` sets `emailVerified: true`,
    Google (`email_verified`) and Discord (`verified`) sign the user in straight away, linked to the same
    `userId`, even before any magic link. A Discord account whose email isn't verified there is refused with
    `account_not_linked`, which the sign-in page shows as the generic sign-in failure. The magic link always
    works.
  - A typo sends the email to the wrong address, the same risk as an invitation. The dialog asks for the address
    twice.
- **No personal sign-in, enforced in core** (`sign-in.ts`), so the web hooks stay thin:
  - `mayCreateAccount` refuses a station-only address, even if it appears in `ADMIN_EMAILS`.
  - `sendMagicLink` sends nothing to a station-only address, the same silent path as for an unknown address.
  - `session.create.before` refuses a session for a station-only user, whatever the method. This is what stops an
    OAuth provider or account linking from reaching the row.
  - `createInvitation` refuses the `station.invalid` domain (`errors.invitations.reservedEmail`). The check is in
    core, not the contract, so `station-only.ts` stays the only code that knows the domain.
- **Everything else is unchanged:** deactivate/reactivate, set/clear PIN, issue/revoke badge, preferences, PIN
  lockout, idle lock and attribution work the same, since they already go by `userId`. Clearing the PIN of a
  user with no badge leaves them with no way in. The PIN dialog warns about it but allows it.
- **Last-admin guard** is unaffected: station-only users are never admins.

### Approvals (A2) (`packages/core/src/identity/approvals.ts`)

An action that may need approval takes an optional `approval: { credential, reason }` in its input, where
`credential` is `{ userId, pin }` or `{ badgeCode }` (contracts: `ApprovalInput`, reusing the lock screen's credential shapes). Nothing is
stored before the action runs, so there is no "approved but not used yet" state to replay or let go stale (decision 16).

Two core functions, used by the action that needs approval:

1. **`verifyApprover(db, actor, { credential, permission, now })`** runs **before** the action's transaction, in its
   own transaction, so a failed attempt is counted even though the action then fails. It returns `{ approverId }`
   or throws:
   - The PIN path shares the lock screen's code. The attempt check is pulled out of `unlockWithPin` into one helper
     (`checkPin(tx, userId, pin, now)`: the row lock, a decoy hash for unknown or PIN-less users, the
     5-tries/15-minute lock, and the reset on success). Both callers use it, so the lock screen and the dialog share one
     counter (decision 18). Errors are the lock screen's: `errors.station.badPin`, `errors.station.pinLocked`
     with the unlock time.
   - Badge: SHA-256 of the code matched against `badgeCode`, as for unlock. An unknown badge gives
     `errors.station.badBadge`.
   - The approver must be active and hold `permission` by their roles (`can`). Otherwise `FORBIDDEN` /
     `errors.approval.notPermitted`.
   - The approver must not be `actor.userId` (`CONFLICT` / `errors.approval.self`, decision 20). This applies to
     every kind of approval.
2. **`recordApproval(tx, actor, { approverId, kind, entityType, entityId, reason, details, now })`** runs
   **inside** the action's transaction, after the action's own checks have passed:
   - It re-reads the approver and re-checks that they are active and hold the permission, so a deactivation between
     the two steps counts.
   - `reason` is trimmed to 1–200 characters (`errors.approval.reasonRequired`).
   - It writes the `Approval` row and audits `approval.grant` (actor = the requester, `after` = `{ approvalId,
     kind, approverId, entityType, entityId }`).
   - It returns the row's id so the action can point at it.

   If the action then fails, the row rolls back with it.

Neither function knows what is being approved: `kind` is an enum value, and `details` is a JSON copy the caller
supplies, such as the list of tripped checks. An approval through `/api/v1` works the same way: the credential is in
the request body.

**Approver tiles:** `listApprovers(db, actor, { permission })` (any signed-in or station actor) returns the active users who
hold `permission` and have a PIN, excluding the actor, sorted by name. It returns name and initials only
(every tile has a PIN by construction), the same exposure as the station lock tiles. A badge works for anyone who has one, whether or not they
appear on a tile.

**No PIN, no approving (decision 19):** a personal session alone never approves. An Admin at a desktop sets a PIN
or gets a badge first, through the Users page like anyone else.

### Invitations

- `createInvitation({ email, roles, idempotencyKey })`: email is lowercased; ≥ 1 role; expires after **7 days**.
  Refused with `CONFLICT` if a user with that email exists (`errors.users.alreadyExists`). The `email` column is
  unique, so re-inviting a revoked or expired address reuses the row: roles, inviter and expiry are reset, and
  `revokedAt`/`acceptedAt` are cleared. In the same transaction it enqueues an `email.send` job (`enqueue(tx, …)`),
  so the email exists only if the invitation commits.
- `resendInvitation({ id })`: open or expired invitations only; extends expiry 7 days and enqueues another email.
- `revokeInvitation({ id })`: sets `revokedAt`; the sign-in hook then refuses that email.
- Status in the list is derived: `pending` / `expired` / `accepted` / `revoked`.
- Acceptance stays in the existing Better Auth `user.create` hooks (roles copied, `acceptedAt` set).
- The email says who invited them and links to `/sign-in?email=<address>`, which pre-fills the magic-link field.

### Sign-in hardening (`apps/web/src/server/auth.ts`)

- `session.create.before`: refuse when the user is inactive (`errors.auth.deactivated` shown on the sign-in page).
- `sendMagicLink` sends only to an existing active user, an open invitation, or an `ADMIN_EMAILS` address.
  Otherwise it does nothing and logs at `info`. The page always says "check your email" so it doesn't reveal
  who has an account. This stops our Resend account being used to email arbitrary addresses.
- Magic links are sent right after the response (Next's `after()`), not as a job, through the same
  `EmailSender`: the response time is then the same whether or not anything is sent, so it can't reveal who
  has an account either (ship review, 2026-10-20).
- `user.create.before` also needs a verified email: Better Auth creates OAuth accounts with whatever the
  provider reports, and Discord reports unverified addresses, so an invitation or the `ADMIN_EMAILS`
  bootstrap could otherwise be claimed by naming the address. Magic-link sign-ups are verified (ship review,
  2026-10-20).
- The sign-in page moves to `@woolrus/i18n` strings and shows Discord when it's configured.

### Stations

- **Register** (`registerStation({ name })`, personal session with `station.manage` only): creates the `Station`
  with a random 32-byte token (stores the SHA-256), sets the station cookie on the response, signs out the
  caller's personal session, and redirects to `/station`. Names are unique, 1–40 chars.
- **Unlock with PIN:** the user must be active and have a PIN that isn't locked. A wrong PIN increments
  `pinFailedAttempts`; at **5** the PIN is locked for **15 minutes** (`errors.station.pinLocked`, with the unlock
  time). The right PIN resets the count. Wrong-PIN and unknown-user responses are the same
  `errors.station.badPin` so the tiles can't be used to probe.
- **Unlock with badge:** hash the scanned code, match `badgeCode`, and the user must be active. Unknown badge →
  `errors.station.badBadge`. The lock screen keeps a focused input for HID scanners (code + Enter).
- **On unlock:** in one transaction, end the station's open activation (`SWITCHED_USER` if a different user, else
  just keep it), open a new one with `method`, set `lastActivityAt = now`, and audit `station.unlock`.
- **Idle lock:** the server enforces it as described above. The client tracks pointer/key/scan input, calls
  `station.touch` at most once a minute while there is input, and shows the lock screen at the deadline it got from
  the last response. Background refetches and SSE don't count as activity.
- *(A4)* **Idle lock per station:** `Station.idleLockMinutes` is `null` (follow `Settings.stationIdleLockMinutes`),
  `1`–`120` (this station's own limit, the same range as the setting) or `0` (**Never**). One core module,
  `identity/idle-lock.ts`, decodes it: `stationIdleLimit(station, settings)` gives minutes or `null` for never, and
  `toIdleLock`/`fromIdleLock` map it to the contract's `default` / `minutes` / `never`. Nothing else decodes the column.
  The limit is read on every request, so a change applies at once to the open turn: setting a **Never** station back
  to 10 minutes ends a turn whose last input is older than that on its next request (`IDLE`, at last input + 10).
  With **Never**, `idleLockAt` is `null` in `me.get` and `station.touch`, and the client sets no timer, but it still
  calls `touch` on input, so `lastActivityAt` stays true for that case. `stations.setIdleLock` (`station.manage`)
  audits `station.idleLock` with before and after.
- **Manual lock:** a **Lock** button in the nav ends the activation (`MANUAL`). On a station it replaces **Log out**.
- **Revoke:** `active=false`, ends the open activation (`STATION_REVOKED`). The device's next request finds no
  station, so it clears the cookie and shows the personal sign-in page.
- Every mutation by a station actor already records `stationId` in `AuditEvent` and `OrderStageEvent`.

### Station setup codes (A3) (`packages/core/src/identity/station-setup.ts`)

A setup code is an admin's approval for one future station, waiting to be redeemed by whichever device presents it
first. It carries the station's name, so the device needs nothing else.

- **Code format:** 10 random Crockford base32 characters (50 bits), shown as `XXXXX-XXXXX`. Only its SHA-256 is
  stored, like badges and station tokens. Redemption normalizes what was typed: uppercase, drop spaces and dashes,
  read `I`/`L` as `1` and `O` as `0` (Crockford), so a misread character still works.
- **`issueStationSetupCode(db, actor, { name })`** (`station.manage`, **personal session only**:
  `errors.stations.personalOnly` from a station actor, decision 26). The name follows the station name rules and
  must not be taken by a station or by another open code (`errors.stations.nameTaken`). At most **5 open codes**
  at once (`CONFLICT`, `errors.stations.tooManySetupCodes`). In one transaction: create the `StationSetupCode` row
  with `expiresAt = now + 10 minutes` and audit `station.setupCode.issue` with `{ name, expiresAt }` (never the
  code). Returns `{ id, name, code, expiresAt, qrSvg }` **once**. `qrSvg` is the QR of
  `<app origin>/station/setup?code=<code>`, made by the same server-side `qrcode` helper as badges (level Q). The
  origin is the one magic links use.
- **`listStationSetupCodes(db, actor)`** (`station.manage`): open codes only (not used, cancelled or expired),
  newest first: id, name, `expiresAt`, who issued it. Never the code or its hash.
- **`cancelStationSetupCode(db, actor, { id })`** (`station.manage`): sets `cancelledAt`, audits
  `station.setupCode.cancel`. Idempotent; cancelling a used or expired code is a no-op.
- **`redeemStationSetupCode(db, { code, now })`** (no actor; the device has no session): normalize and hash the
  code, then in one transaction claim the row with a conditional update (`usedAt IS NULL AND cancelledAt IS NULL
  AND expiresAt > now`), so two devices racing on one code give one winner. Then create the `Station` exactly as
  `registerStation` does (new 32-byte token, `registeredById` = the issuing admin), set `stationId` on the code row,
  and audit `station.register` with the issuing admin as actor and `after: { name, via: "setupCode", setupCodeId }`.
  Returns `{ station, token }`. Wrong, used, cancelled and expired codes all throw the same
  `UNAUTHORIZED` / `errors.stations.badSetupCode`, with no other difference in the response. If the issuing admin
  was deactivated after issuing, the code fails the same way (their approval no longer stands). If the name was
  taken since (an admin registered a station by hand), it fails with `errors.stations.nameTaken` and the code stays
  unused.
- **The web side** (`station.redeemSetupCode`, public, no `authed` middleware): sets the station cookie from the
  token, signs out any personal session on the device (as Register does), and the page goes to `/station`. A
  device that already has an active station cookie never sees `/station/setup` (it redirects to `/station`), and
  the procedure refuses it too (`CONFLICT`, `errors.stations.alreadyStation`) before the code is used; to
  re-pair it, revoke its station first. Having no cookie for `SameSite` to protect, the procedure accepts only
  same-origin browser requests (`Sec-Fetch-Site`, else `Origin` against the app origin; review, 2026-11-19), so
  a cross-site form can't pair a device.
- **No auto-redeem from a link:** `GET /station/setup?code=…` only pre-fills the field. Redemption is the
  page's `POST`, so link scanners and prefetchers can't burn a code. The page sends `Referrer-Policy: no-referrer`
  and replaces its URL after loading, so the code doesn't sit in history or leak in a referrer.

### PIN rules (contracts)

Exactly 6 digits. Reject all-same (`000000`) and straight runs (`123456`, `654321`). The admin form can type one or
**Generate** a random valid PIN, shown once for the admin to hand over.

### Email (`packages/core/src/adapters/email/`)

- `EmailSender { send({ to, subject, html, text, idempotencyKey }): Promise<void> }`.
- `ResendEmailSender`: `fetch` `POST https://api.resend.com/emails` with `Authorization: Bearer <key>` and
  `Idempotency-Key`. **No SDK dependency.** 4xx → permanent failure (logged, not retried); 429/5xx → throw so
  pg-boss retries (3 attempts, exponential backoff).
- `LogEmailSender`: logs recipient + subject (and the link in dev) at `warn`. Used whenever Resend isn't configured.
  Health reports `email: "unconfigured"` then, which is fine in dev and a go-live blocker in production.
- `getEmailSender(db)` picks one from Settings: `emailFrom` (e.g. `Woolrus <no-reply@example.com>`) + secret
  `resendApiKey`.
- Templates live in core (`identity/emails.ts`), plain HTML + text with strings from `@woolrus/i18n` in the
  recipient's locale (the user's `locale`, or `en` for invitations).
- Worker job `email.send` with payload `{ to, template, params, locale, idempotencyKey }`. The payload never holds
  a magic-link URL (those are sent directly, never queued).
- Settings → Integrations gets an **Email** card: `emailFrom`, the `resendApiKey` secret (Set / Not set, as for the
  others) and **Send test email** to the admin's own address (`settings.manage`).

### API (oRPC)

| Procedure | Route |
|---|---|
| `users.list` / `users.updateRoles` / `users.deactivate` / `users.reactivate` | `GET /users`, `PUT /users/{id}/roles`, `POST /users/{id}/deactivate`, `…/reactivate` |
| *(A1)* `users.createStationUser` | `POST /users` (idempotent via `Idempotency-Key`, like other creates) |
| *(A1)* `users.addEmail` | `PUT /users/{id}/email` |
| `users.setPin` / `users.clearPin` | `PUT /users/{id}/pin`, `DELETE /users/{id}/pin` |
| `users.issueBadge` / `users.revokeBadge` | `POST /users/{id}/badge`, `DELETE /users/{id}/badge` |
| `invitations.list` / `create` / `resend` / `revoke` | `GET/POST /invitations`, `POST /invitations/{id}/resend`, `DELETE /invitations/{id}` |
| `stations.list` / `register` / `rename` / `revoke` | `GET/POST /stations`, `PATCH /stations/{id}`, `DELETE /stations/{id}` |
| *(A4)* `stations.setIdleLock` (input `idleLock`: `{ kind: "default" }`, `{ kind: "minutes", minutes }` or `{ kind: "never" }`) | `PUT /stations/{id}/idle-lock` |
| `station.status` / `unlockPin` / `unlockBadge` / `lock` / `touch` | `GET /station`, `POST /station/unlock/pin`, `…/unlock/badge`, `POST /station/lock`, `POST /station/touch` |
| `me.get` (adds `stationName`, `idleLockAt`; *(A4)* `null` on a **Never** station) / `me.updatePreferences` | `GET /me`, `PATCH /me/preferences` |
| `settings.sendTestEmail` | `POST /settings/email/test` |
| *(A2)* `approvers.list` (input `permission`) | `GET /approvers?permission=…` |
| *(A3)* `stations.setupCodes.list` / `issue` / `cancel` | `GET/POST /stations/setup-codes`, `DELETE /stations/setup-codes/{id}` |
| *(A3)* `station.redeemSetupCode` (public) | `POST /station/setup` |

*(A2)* No procedure approves on its own. Each action that takes an approval documents its `approval` field in its own module's
spec.

No output schema has a field for a PIN, a PIN hash, a badge hash or a station token. `issueBadge` returns the
badge code once. `register` sets the cookie and never returns the token in the body. *(A3)* `setupCodes.issue`
returns the setup code once; `redeemSetupCode` sets the cookie and never returns the token in the body.

### UI

- `/users` (nav: **Users**, `user.manage`): users table with role chips and status, a row menu (Edit roles,
  Set PIN, Issue badge, Deactivate/Reactivate), and an Invitations tab with **Invite user**. **Issue badge**
  opens a print view: name, a QR code of the badge code, and the code as text (decision 5).
  *(A1)* The Users tab gets **Add station user** (name, role checkboxes without Admin, PIN with **Generate**).
  Station-only rows show a "Station only" chip in place of the email, and Edit roles leaves out Admin for them.
  After creating a user, the dialog offers **Issue badge** for them. The dialog shows the duplicate-name warning
  inline. Station-only rows get **Add email** in the row menu (address + confirm).
- `/stations` (nav: **Stations**, `station.manage`): list with name, current user, last seen, active. Rename,
  Revoke, and **Make this device a station**.
  *(A3)* **Add station** (name) opens a dialog with the QR code, the code in large monospace text, and a
  countdown. The dialog refetches the stations list while open and switches to "<name> is set up" once a station
  with that name appears; at zero it says the code expired and offers a new one. Open codes are listed under the
  stations table (name, time left, issued by) with **Cancel**.
  *(A4)* An **Idle lock** column: "Default (10 min)" with the setting's current value, "30 min", or "Never". The
  row menu gets **Idle lock…**, a dialog with three choices: **Use the default**, **Custom** (minutes, 1–120) and
  **Never**. Choosing Never shows a warning that anyone at the device acts as whoever unlocked it until someone
  presses Lock or another person unlocks. The idle-lock field in Settings → General gets a hint that stations can
  override it on the Stations page.
- *(A3)* `/sign-in`: a quiet **Set up this device as a station** link under the sign-in options.
- *(A3)* `/station/setup`: full-screen and touch-first like the lock screen. One large code field (pre-filled
  from `?code=`, forgiving of case, spaces and dashes) and a **Set up** button. Shows
  `errors.stations.badSetupCode` in place; on success goes to `/station`.
- `/station`: full-screen, touch-first lock screen. Large name tiles (sorted by most recent use on this station),
  a PIN pad, and an always-focused badge input. Shows the station name. Tablet-sized targets (≥ 48 px).
- Nav footer: current user, station name when on one, a preferences menu (language, theme), sidebar collapse, and
  Log out or Lock. Preferences save to the user and set the `locale` cookie; theme sets `data-theme` on `<html>`.
- All strings in en + es; React Aria primitives from `components/ui`.
- *(A2)* **`ApprovalDialog`** (`apps/web/src/components/approval-dialog.tsx`), a React Aria modal any screen can
  open with:
  - a title;
  - the list of what is being approved (passed in by the caller);
  - the permission, used to load the tiles.

  The dialog contains:
  - approver tiles and a PIN pad, laid out like the lock screen and reusing its PIN pad component;
  - an always-focused badge input;
  - a reason field. A scan typed into it (the scanner's fast burst ending in Enter, `lib/scanner.ts`) is taken
    out of the text and used as the badge, so a badge code is never saved as a reason.

  On submit it calls the caller's `onApprove({ credential, reason })`, which sends the action. It shows the
  action's error in place (bad PIN, locked, not permitted) and keeps the reason the user typed. It closes only on
  success. Targets are ≥ 48 px.

### Schema changes (ask-first: listed here for approval)

- `Settings.emailFrom String?` and `Settings.resendApiKeyEnc String?`, plus `resendApiKey` in the `SecretName` enum.
- `StationActivation.lastActivityAt DateTime` (timestamptz, default now()).
- `User.badgeCode` keeps its column and unique index but now holds a SHA-256 hex digest (comment updated; no data
  to migrate).

One new dependency: `qrcode` (+ `@types/qrcode`) in `apps/web`, for badge QR codes (decision 5).

*(A1)* No schema change, migration or dependency.

*(A2)* One migration in `auth.prisma`, no dependency:

```prisma
enum ApprovalKind {
  PACKING_CHECKS // packing A1: completing packing past blocked checks
  @@map("approval_kind")
}

/// A second person's say-so for one action, given in person with a PIN or badge (SPEC-identity A2).
model Approval {
  id            String       @id @default(uuid(7)) @db.Uuid
  kind          ApprovalKind
  entityType    String       @map("entity_type")
  entityId      String       @map("entity_id") @db.Uuid
  requestedById String       @map("requested_by_id") @db.Uuid
  approvedById  String       @map("approved_by_id") @db.Uuid
  stationId     String?      @map("station_id") @db.Uuid
  reason        String
  /// What was approved, as the caller described it (e.g. the tripped checks).
  details       Json         @default("{}")
  createdAt     DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  // relations to User (×2) and Station; index on (entityType, entityId)
  @@map("approvals")
}
```

The migration adds a hand-written `CHECK (requested_by_id <> approved_by_id)`, so self-approval is refused by
the database as well as by core.

*(A3)* One migration in `auth.prisma`, no dependency (`qrcode` is already in `apps/web`):

```prisma
/// An admin's one-time approval for one future station (SPEC-identity A3). Only the code's SHA-256 is stored.
model StationSetupCode {
  id          String    @id @default(uuid(7)) @db.Uuid
  codeHash    String    @unique @map("code_hash")
  name        String
  createdById String    @map("created_by_id") @db.Uuid
  expiresAt   DateTime  @map("expires_at") @db.Timestamptz(3)
  usedAt      DateTime? @map("used_at") @db.Timestamptz(3)
  cancelledAt DateTime? @map("cancelled_at") @db.Timestamptz(3)
  /// The station it made, once used.
  stationId   String?   @unique @map("station_id") @db.Uuid
  createdAt   DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)
  // relations to User (createdBy, onDelete: Cascade) and Station (onDelete: SetNull)
  @@map("station_setup_codes")
}
```

Rows are kept after use for the audit trail; they're small and few.

*(A4)* One migration in `auth.prisma`, no dependency:

```prisma
model Station {
  // …
  /// Idle lock for this station (SPEC-identity A4): null follows Settings.stationIdleLockMinutes,
  /// 0 is Never, 1–120 is minutes. Decoded only in core/src/identity/idle-lock.ts.
  idleLockMinutes Int? @map("idle_lock_minutes")
}
```

The migration adds a hand-written `CHECK (idle_lock_minutes IS NULL OR idle_lock_minutes BETWEEN 0 AND 120)`.
Existing stations get `null`, so nothing changes until an admin sets one.

### Files expected to change

*(A4)* `packages/core/src/identity/{station-session,stations}.ts` (+ tests), `packages/contracts/src/{stations,me}.ts`,
`apps/web/src/server/router.ts`, `apps/web/src/app/(app)/{layout,station-idle-lock}.tsx`,
`apps/web/src/app/(app)/stations/**`, `apps/web/src/app/(app)/settings/general-form.tsx` (the hint),
`packages/db/prisma/schema/auth.prisma` + one migration, `packages/i18n/src/messages/{en,es}.json`,
`apps/web/e2e/stations.spec.ts`, `docs/decisions.md`.

*(A3)* `packages/core/src/identity/{station-setup,stations}.ts` (+ tests, and the no-secrets test),
`packages/core/src/index.ts`, `packages/contracts/src/stations.ts`, `apps/web/src/server/{router,badge}.ts` (the QR
helper generalized), `apps/web/src/app/(app)/stations/**`, `apps/web/src/app/sign-in/**`,
`apps/web/src/app/station/setup/**`, `packages/db/prisma/schema/auth.prisma` + one migration,
`packages/i18n/src/messages/{en,es}.json`, `apps/web/e2e/stations.spec.ts`, `docs/decisions.md`.

*(A2)* `packages/core/src/identity/{approvals,station-session}.ts` (+ tests), `packages/core/src/index.ts`,
`packages/contracts/src/{approvals,index}.ts`, `apps/web/src/server/router.ts`,
`apps/web/src/components/approval-dialog.tsx` (+ the PIN pad pulled out of `apps/web/src/app/station/`),
`packages/db/prisma/schema/auth.prisma` + one migration, `packages/i18n/src/messages/{en,es}.json`,
`docs/decisions.md`.

*(A1)* `packages/core/src/identity/{users,sign-in,emails}.ts` (+ tests), `packages/contracts/src/{users,invitations}.ts`,
`apps/web/src/server/{auth,router}.ts`, `apps/web/src/app/(app)/users/**`, `packages/i18n/src/messages/{en,es}.json`,
`apps/web/e2e/identity.spec.ts` (or a new `station-users.spec.ts`), `docs/decisions.md`.

Original scope: `packages/core/src/identity/**` (+ tests), `packages/core/src/adapters/email/**`, `packages/core/src/jobs.ts`,
`packages/core/src/settings/{service,integration}.ts`, `packages/core/src/index.ts`,
`packages/contracts/src/{users,invitations,stations,me,settings,index}.ts`, `packages/db/prisma/schema/{auth,system}.prisma`
+ a migration, `apps/web/src/server/{actor,auth,orpc,router}.ts`, `apps/web/src/app/{sign-in,station}/**`,
`apps/web/src/app/(app)/{users,stations,layout}.tsx` and related, `apps/web/src/app/(app)/settings/**` (Email card),
`apps/web/src/app/api/health/route.ts`, `apps/worker/src/**` (email job), `packages/i18n/src/messages/{en,es}.json`,
`apps/web/e2e/{users,stations}.spec.ts`, `docs/decisions.md` (email provider = Resend).

## Success criteria

1. **Invite-only:** an email with no open invitation (and not in `ADMIN_EMAILS`) can't create an account, and no
   magic-link email is sent for it. A revoked or expired invitation behaves the same. An accepted invitation gives
   exactly its roles.
2. **Deactivation:** after `users.deactivate`, the user's existing session cookie and bearer token get
   `UNAUTHORIZED` on the next request, their station activation is ended, and signing in again is refused.
3. **Last admin:** demoting or deactivating the only active Admin fails with `errors.users.lastAdmin`; acting on
   yourself fails with `errors.users.self`.
4. Every `users.*`, `invitations.*` and `stations.*` procedure succeeds for Admin and fails with `FORBIDDEN` for
   Picker, Packer, QA and Shipper (allowed + forbidden test each).
5. **Station actor:** after a PIN unlock, mutations carry `stationId` in `AuditEvent` and `OrderStageEvent`, and the
   actor has exactly the user's role permissions (a Picker can't pack; an Admin can open settings).
6. **Switching:** unlocking as B while A is active ends A's activation with `SWITCHED_USER`; A's next request from
   that station acts as B, never as A.
7. **Idle lock:** with `lastActivityAt` older than the idle limit, the next request returns `errors.station.locked`
   and the activation ends with `IDLE`; `station.touch` within the limit keeps it open; a background read doesn't
   extend it. Uses a fake clock, no sleeps.
8. **PIN lockout:** 5 wrong PINs lock that user's PIN for 15 minutes on every station; wrong PIN and unknown user
   give the same error; a correct PIN resets the counter.
9. **No secrets out:** a test serializes every response and audit row from a session that sets a PIN, issues a
   badge, registers a station and sets the Resend key. It finds no PIN, no PIN hash, no badge hash and no station
   token, and the badge code appears only in the `issueBadge` response.
10. **Revoked station:** after `stations.revoke`, the device's next request finds no station and gets the
    sign-in page; its activation ended with `STATION_REVOKED`.
11. **Email:** creating an invitation enqueues exactly one `email.send` job in the same transaction (rolled back
    with it). The Resend adapter sends the right request and idempotency key (recorded fixture). 429/5xx retry and
    4xx doesn't. With no key, the log sender is used and health shows `email: "unconfigured"`.
12. **Preferences:** changing language and theme persists on the user, and survives sign-out and a different
    device or station.
13. **E2E (desktop):** an admin invites a user; the test reads the invitation, signs in as the invitee via the
    logged magic link, and sees only their role's nav. The admin deactivates them and their open page bounces to
    sign-in.
14. **E2E (tablet):** an admin issues a badge and the print view shows a QR code and the text code; the admin
    registers the device as a station; the lock screen shows; a packer unlocks with a PIN
    and then switches to another user via badge scan (typed into the input); the clock advances past the idle
    limit and the lock screen returns.
15. Green: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`, plus the Playwright suite.

*(A1)*

16. **Create:** `users.createStationUser` with a name, Picker and a valid PIN creates an active user who shows
    up in `station.status` tiles and can unlock with that PIN. It writes one `user.create` audit with no PIN or
    hash in it. The same idempotency key twice creates one user. Admin allowed; Picker, Packer, QA, Shipper
    `FORBIDDEN`.
17. **No Admin:** creating with `ADMIN`, or `updateUserRoles` adding `ADMIN` to a station-only user, fails with
    `errors.users.stationOnlyAdmin`.
18. **No personal sign-in:** for a station-only user's placeholder, `sendMagicLink` sends nothing,
    `mayCreateAccount` refuses even when the address is in `ADMIN_EMAILS`, and `session.create.before` refuses a
    session for the user. `invitations.create` rejects any `@station.invalid` address.
19. **Never leaks:** no `users.*` output contains the placeholder (`email` is `null`, `stationOnly` is `true`), and
    searching `users.list` for "station.invalid" finds nobody. Added to the no-secrets test.
20. **E2E (tablet):** an admin adds a station user with a generated PIN and registers the device as a station.
    The new user's tile is on the lock screen, they unlock with the PIN, and their pick is attributed to them and
    the station.
21. **Add email:** `users.addEmail` on a station-only user replaces the placeholder, and from then on
    `stationOnly` is `false` and Admin can be given. It enqueues exactly one `accountEnabled` email in the same
    transaction, and a magic link to the new address then signs in that same `userId`. It's refused for a regular
    user, for an address another user has, for an address with an open invitation, and for the reserved domain.
    Admin allowed; other roles `FORBIDDEN`.
22. **Duplicate-name warning:** the Add station user dialog shows the warning for an active user's name in a
    different case and still lets the admin create the user (component or E2E test).

*(A2)* Tested through a throwaway test-only action that takes an approval, so the mechanism is proven without
`packing`:

23. **Happy path:** a QA user's PIN with a reason passes `verifyApprover`, and `recordApproval` writes one
    `Approval` row (kind, entity, requester, approver, station, reason, details) and one `approval.grant` audit. The
    approval works from a station actor and from a desktop session. A badge works the same as a PIN.
24. **Shared lockout:** four wrong PINs in approvals and one wrong PIN on the lock screen lock the PIN for 15
    minutes on both, and the action fails each time without moving anything. A correct approval PIN resets the
    count. Wrong PIN and unknown user give the same error.
25. **Refusals:** an approver who lacks the permission, is deactivated, is the requester, or gives an empty or
    201-character reason is refused, and nothing is written (no `Approval` row and no audit). A database insert with
    the same requester and approver fails on the CHECK.
26. **Atomic:** when the action fails after `recordApproval` (for example a stale `expectedVersion`), the
    `Approval` row rolls back with it.
27. **Tiles:** `approvers.list` returns active users with the permission and a PIN, without the caller, as name and
    initials only. Added to the no-secrets test, along with the `Approval` row and its audit.
28. **Dialog (component test):** a bad PIN shows the error and keeps the reason; success calls `onApprove` once
    with the credential and reason; the badge input is focused on open; a scan into the reason field approves
    with the badge and leaves the code out of the reason.

*(A3)*

29. **Issue and redeem:** an admin's `setupCodes.issue` returns a code once; `redeemSetupCode` with it (typed in
    lowercase, with spaces, `O` for `0`) creates an active station with that name and `registeredById` = the admin,
    sets the station cookie, and the device's next request resolves to that station. One `station.register` audit
    with `via: "setupCode"`. Admin allowed; Picker, Packer, QA, Shipper `FORBIDDEN` on issue, list and cancel.
30. **Single use, short-lived:** a second redeem of the same code, a redeem after 10 minutes (fake clock), and a
    redeem after cancel all fail with `errors.stations.badSetupCode`, the same as a random code, and create
    nothing. Two concurrent redeems of one code create exactly one station.
31. **Admin approval required:** issuing from a station actor (even an unlocked Admin) fails with
    `errors.stations.personalOnly`. A code whose issuer was deactivated fails like a wrong code. A sixth open code
    fails with `errors.stations.tooManySetupCodes`. A name taken by a station or an open code fails with
    `errors.stations.nameTaken`.
32. **No secrets out:** the setup code appears only in the `issue` response (and its QR). It's never in `list`,
    an audit row, a log line or the redeem response, and the station token never leaves the cookie. Added to the
    no-secrets test.
33. **No auto-redeem:** loading `/station/setup?code=<valid>` leaves the code unused until **Set up** is pressed.
34. **E2E (tablet):** an admin in one browser context issues a code; a second, signed-out context goes from
    `/sign-in` to **Set up this device as a station**, enters the code, lands on the lock screen, and a packer
    unlocks with a PIN. The admin's dialog shows "<name> is set up".

*(A4)*

35. **Own limit:** with the setting at 10, a station set to 30 minutes is still unlocked 11 minutes after the last
    input and locks (`IDLE`) after 30; `me.get` and `station.touch` return its 30-minute deadline. Another station
    still locks after 10.
36. **Default follows the setting:** a station with no limit of its own follows a change to
    `Settings.stationIdleLockMinutes`, as today.
37. **Never:** a turn on a **Never** station is still open days later (fake clock), with `idleLockAt` `null` in
    `me.get` and `touch`; `touch` still moves `lastActivityAt`. Lock (`MANUAL`), another user unlocking
    (`SWITCHED_USER`), revoking the station (`STATION_REVOKED`) and deactivating the user still end it.
38. **Changes apply at once:** setting a **Never** station to 10 minutes ends, on its next request, a turn whose
    last input was 11 minutes ago, with `endedAt` at last input + 10. Setting a station from 10 to **Never** keeps a
    turn open past its old deadline if it hadn't ended yet.
39. **Rules:** `setIdleLock` with 0, 121 or 1.5 minutes is rejected; Admin allowed, Picker, Packer, QA, Shipper
    `FORBIDDEN`; one `station.idleLock` audit with before and after. A database write of -1 or 121 fails on the
    CHECK.
40. **E2E (tablet):** an admin sets a station to **Never** from `/stations` (the column shows "Never"); a packer
    unlocks it, the clock moves past the default limit, and the packer is still unlocked and can act. Set back to
    **Use the default**, the next action after the limit shows the lock screen.

## Decisions (2026-10-20)

1. **Email provider:** Resend, through its HTTP API (no SDK). Recorded in `docs/decisions.md` when this ships.
2. **Unlock:** tap your name + PIN, or scan your badge alone. PINs needn't be unique.
3. **PIN and badge are admin-managed.** Users can't set or change their own PIN.
4. **Station permissions = the user's roles**, including Admin. The station only adds `stationId`.
   Reconfirmed at the ship review (2026-10-20) knowing the risk: a photographed admin badge or a guessed admin
   PIN gives full admin powers on any station. Not requiring a personal session for admin actions is deliberate.
5. **Badges are QR codes**, rendered server-side as SVG with the `qrcode` package (new dependency, approved with
   this spec), error correction level **Q** (~25% of the code can be damaged and still scan). The badge code's
   characters (uppercase Crockford base32 + `-`) fit QR's compact alphanumeric mode. The text code is printed
   under the QR as a fallback.
6. **Idle lock is global** (`Settings.stationIdleLockMinutes`), the same for Admins as for everyone else.
   *(A4: a station can now have its own limit or Never; see decisions 31–35.)*
7. **Personal sessions** keep Better Auth's default: 7 days, extended with use.
8. **Invitation emails are in English.** No language picker.

### Amendment 1 (approved 2026-11-10)

9. **Placeholder email, not a nullable column.** Better Auth's user model requires an email, and making it
   nullable would affect every Better Auth read and its Prisma adapter for a user who never has a session. A
   reserved `.invalid` address keeps the schema and Better Auth untouched. It's also derived, not flagged: no
   `stationOnly` column that could disagree with the email.
10. **No Admin role for station-only users.** Decision 4 accepts admin powers from a PIN or badge for people who
    also have a personal account. Station-only Admins would make a 6-digit PIN the only credential for full admin
    access. Not allowed.
11. **A PIN is required at creation.** A user with no way in is useless; a badge can be added after.
12. Recorded in `docs/decisions.md` (data model, stations bullet) in the same PR as the code, per that file's rule.
13. **Duplicate names warn, don't block.** Two people really can share a name. The warning stops an admin from
    creating the same person twice by mistake.
14. **Adding an email is in scope, one way only.** It keeps the same `userId`, so history, PIN and badge carry
    over. It uses its own `accountEnabled` email rather than the invitation template, since there's nothing to
    expire or accept.
15. **An added email is stored verified** (#174, 2026-11-10). The amendment first kept `emailVerified: false`
    until the first magic link proved the address. Better Auth 1.7.8 can't do that here: for an existing
    unverified user its magic-link verify runs `revokeUnprovenAccountAccess`, which reserves a `verifications`
    row with a base64url id (a uuid only when `generateId` is `"uuid"`; ours is `false` with uuid columns), so
    verify returns 500. A station-only user has no accounts or sessions for that step to revoke, so nothing is
    lost. The cost: Google/Discord sign them in before any magic link, which a typo'd address already allows
    through the magic link itself. `generateId` and the schema stay unchanged.

### Amendment 2 (approved 2026-11-12, from the packing-checks grilling)

16. **Approve and act in one call.** The credential travels with the action. Credential checks happen before
    the action's transaction (so failures count). The `Approval` row is written inside it (so it lives or dies
    with the action). There is never a stored approval waiting to be used.
17. **Approvals live in identity, not a new module.** It's the PIN and badge checking identity already owns, plus
    one table. A module of its own would add a roadmap node for one service.
18. **One PIN lockout.** Wrong PINs in the approval dialog and on the lock screen share one counter, so the dialog
    can't become a second place to guess PINs.
19. **An approver needs a PIN or badge, everywhere.** One way to approve. A personal session doesn't count, so an
    Admin left signed in on a desktop can't be used to approve.
20. **Never your own request.** It's a rule of the mechanism, not of each kind, and the database enforces it too.
    `Settings.qaMustDifferFromPacker` is unrelated and unchanged.
21. **Each kind names a permission.** Who may approve is decided by roles through `permissions.ts`, never
    hardcoded. The kind's module adds the permission.
22. **A reason is always required** (1–200 characters), as for every other override in the app.
23. Recorded in `docs/decisions.md` (data model) in the same PR as the code.

### Amendment 3 (approved 2026-11-19)

24. **A one-time code per device, not a standing secret.** A PIN is only 6 digits; it's acceptable because only
    devices an admin set up can ask for one (the same argument that keeps station-only users within NFR-SEC-02). A
    shared secret or hidden endpoint would let anyone who saw it once make stations anywhere, forever, and see
    every user's tile. A code that one admin issues for one named station, usable once within 10 minutes, keeps
    "an admin approves every station" true.
25. **The admin issues, the device redeems** (not the device showing a code for the admin to approve). The device
    then needs no polling, no pending state and no unauthenticated "create a request" endpoint, and the QR code
    makes it one scan on a tablet with a camera.
26. **Issuing needs a personal session.** A guessed or photographed admin PIN already gives admin powers on a
    station (decision 4); it shouldn't also let someone mint stations to take off-site.
27. **50 bits, 10 minutes, 5 open codes.** At a generous 100 guesses a second, five open codes give about a
    1-in-4-billion chance of a hit over their whole life (300,000 guesses against 2^50), without any rate limiter. Ten characters is still quick
    to type from the screen when there's no camera.
28. **Same error for every failure.** Wrong, used, expired and cancelled codes are indistinguishable.
29. Recorded in `docs/decisions.md` (data model, stations bullet) in the same PR as the code.

30. **Codes last 10 minutes and Make this device a station stays** (open questions settled at approval,
    2026-11-19). Several tablets get one code each, issued up front.

### Amendment 4 (approved 2026-12-02, issue #284)

31. **Per station, not per user.** How long a turn may stay open depends on where the device is and who can walk
    up to it, which is a property of the station. A per-user exemption would follow the person onto shared floor
    tablets, where anyone could then act as them; a per-user and per-station mix would need a rule for which wins.
    Replaces decision 6 for stations that have their own limit.
32. **Never is allowed, for everyone.** Chosen over a 12-hour cap (2026-12-02). With decision 4, an Admin who
    unlocks a **Never** station and walks away leaves an admin terminal open until someone presses Lock or
    another person unlocks. Accepted knowing that: it's an admin's choice per station, and the dialog says so.
33. **Custom limits use the setting's range** (1–120 minutes). Longer than two hours is what Never is for.
34. **One nullable column, `0` for Never, decoded in one module.** No second column that could disagree with
    the first; the contract exposes `default` / `minutes` / `never` so nothing outside core sees the `0`. A CHECK
    keeps the range in the database.
35. Recorded in `docs/decisions.md` (data model, stations bullet) in the same PR as the code.

## Open questions

None.
