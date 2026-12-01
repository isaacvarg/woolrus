import { freightTrackingUrl } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import type { ErrorCode } from "@woolrus/i18n";
import type { StoreAdapter } from "../adapters/woocommerce/adapter";
import { StoreError, type StoreErrorKind } from "../adapters/woocommerce/errors";
import { recordAudit } from "../audit";
import { combinedRefs, packageOwner } from "../combine/queries";
import { markNotePushed, type NoteToPush, notesToPush } from "../notes/push";
import { shippingActor } from "../permissions";
import { loadSettings } from "../settings/service";
import { configuredStore } from "../sync/schedule";
import { notifyOrderChanged } from "../workflow/notify";
import { trackingProvider } from "./tracking-provider";

// The `woo.push` job (SPEC-shipping "WooCommerce push", FR-SHIP-06/07/10, SRS §7.1 #8). Tracking
// switched off: one customer note with every package's carrier and number, then every unposted
// note, then status Completed. Each step reads what the store already has before it posts, so a job
// that died after any call, or lost a response, runs again without posting anything twice.
// The local Completed is never undone by a failure here.

// Tracking switched on (Settings.wooTrackingEnabled): one AST tracking item per label instead of the
// note, matched by tracking number so a retry adds nothing twice; the switch is read when the job
// reaches that step.

// Freight (SPEC-freight "Picked up"): a picked-up booking stands in for the labels. Its BOL is the
// tracking number: one AST item when tracking is on and the carrier has an AST provider, otherwise
// one tracking note with the carrier, the BOL and its tracking link.

// Combined orders (SPEC-combined-orders "Shipping and Woo push"): each member pushes on its own, with
// the lead's labels as its tracking and a private note naming the orders it shipped with.

/** Kinds worth another try: the store may be back soon. Everything else needs a person. */
const transientKinds: readonly StoreErrorKind[] = ["unreachable", "rateLimited", "badResponse"];

export type WooPushResult =
  | { outcome: "skipped" }
  | { outcome: "succeeded" }
  | { outcome: "failed"; messageKey: ErrorCode };

/**
 * Runs the push for one order. A transient store failure is recorded on the order and rethrown for
 * pg-boss to retry; a permanent one, or the last attempt, ends the order's push `FAILED` and returns.
 * `store` is null while WooCommerce isn't configured (permanent: `errors.sync.notConfigured`).
 */
export async function pushToWoo(
  db: Db,
  store: StoreAdapter | null,
  { orderId }: { orderId: string },
  { finalAttempt = false }: { finalAttempt?: boolean } = {},
): Promise<WooPushResult> {
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { status: true, wooPushStatus: true },
  });
  if (order?.status !== "COMPLETED" || order.wooPushStatus !== "PENDING") {
    return { outcome: "skipped" };
  }
  await db.order.update({ where: { id: orderId }, data: { wooPushAttempts: { increment: 1 } } });

  try {
    if (!store) throw new StoreError("unauthorized", "WooCommerce isn't configured");
    await push(db, store, orderId);
  } catch (error) {
    // Anything but a store failure is a bug or a database error: retry it, and on the last
    // attempt end FAILED so the order shows up in Push errors with a reason.
    if (!(error instanceof StoreError) && !finalAttempt) throw error;
    const messageKey: ErrorCode =
      error instanceof StoreError ? error.messageKey : "errors.internal";
    const kind = error instanceof StoreError ? error.kind : "internal";
    if (error instanceof StoreError && transientKinds.includes(error.kind) && !finalAttempt) {
      await db.order.update({ where: { id: orderId }, data: { wooPushError: messageKey } });
      throw error;
    }
    await db.$transaction(async (tx) => {
      await tx.order.update({
        where: { id: orderId },
        data: { wooPushStatus: "FAILED", wooPushError: messageKey },
      });
      await recordAudit(tx, shippingActor, {
        entityType: "Order",
        entityId: orderId,
        action: "woo.push.failed",
        orderId,
        after: { error: messageKey, kind },
      });
      await notifyOrderChanged(tx, { id: orderId, status: "COMPLETED" });
    });
    return { outcome: "failed", messageKey };
  }

  await db.$transaction(async (tx) => {
    await tx.order.update({
      where: { id: orderId },
      data: { wooPushStatus: "SUCCEEDED", wooPushedAt: new Date(), wooPushError: null },
    });
    await recordAudit(tx, shippingActor, {
      entityType: "Order",
      entityId: orderId,
      action: "woo.push",
      orderId,
    });
    await notifyOrderChanged(tx, { id: orderId, status: "COMPLETED" });
  });
  return { outcome: "succeeded" };
}

/**
 * Posts notes to one store order, reading what it has first: a note whose text is already there
 * (a run that died after posting, or lost the response) is matched instead of posted again. Notes
 * matched in this run are claimed, so two notes with the same text each get their own.
 */
function notePoster(store: StoreAdapter, wooId: number) {
  const claimed = new Set<number>();
  let existing: Awaited<ReturnType<StoreAdapter["listOrderNotes"]>> | null = null;
  const stored = async () => (existing ??= await store.listOrderNotes(wooId));
  return {
    claim: (id: number) => claimed.add(id),
    post: async (text: string, customerNote: boolean): Promise<number> => {
      const match = (await stored()).find(
        (n) => n.note === text && n.customerNote === customerNote && !claimed.has(n.id),
      );
      const id = match
        ? match.id
        : (await store.addOrderNote(wooId, { note: text, customerNote })).noteId;
      claimed.add(id);
      return id;
    },
  };
}

/** Store calls stay well under this; the lock's transaction outlives them (as manifests do). */
const NOTE_LOCK_TIMEOUT_MS = 120_000;

/**
 * Runs `fn` holding the order's store-notes lock. `woo.push` and an early `woo.pushNotes` both read
 * the store's notes and post what's missing; run at once, each would miss the other's post and
 * the customer would get the note twice. Under the lock the second one finds it pushed.
 */
async function withNotesLock<T>(db: Db, orderId: string, fn: () => Promise<T>): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`woo.notes:${orderId}`}))`;
      return fn();
    },
    { timeout: NOTE_LOCK_TIMEOUT_MS, maxWait: NOTE_LOCK_TIMEOUT_MS },
  );
}

async function push(db: Db, store: StoreAdapter, orderId: string): Promise<void> {
  await withNotesLock(db, orderId, () => pushLocked(db, store, orderId));
}

async function pushLocked(db: Db, store: StoreAdapter, orderId: string): Promise<void> {
  const order = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { wooOrderId: true, wooTrackingNoteId: true },
  });
  const wooId = order.wooOrderId;
  const { post, claim } = notePoster(store, wooId);
  if (order.wooTrackingNoteId !== null) claim(order.wooTrackingNoteId);
  const trackingOn = (await loadSettings(db)).wooTrackingEnabled;
  const freight = await pickedUpBooking(db, orderId);
  if (freight && trackingOn && freight.carrier.astProvider) {
    await pushFreightTrackingItem(store, wooId, freight);
  } else if (!freight && trackingOn) {
    await pushTrackingItems(db, store, orderId, wooId);
  } else if (order.wooTrackingNoteId === null) {
    const text = freight ? freightNoteText(freight) : await trackingNoteText(db, orderId);
    if (text) {
      const noteId = await post(text, true);
      await db.order.update({ where: { id: orderId }, data: { wooTrackingNoteId: noteId } });
    }
  }

  const together = await shippedTogetherText(db, orderId);
  if (together) await post(together, false);

  for (const note of await notesToPush(db, orderId)) {
    const wooNoteId = await post(noteText(note), note.visibility === "CUSTOMER");
    await markNotePushed(db, { noteId: note.id, wooNoteId });
  }

  await store.completeOrder(wooId);
}

/** The private note on a member of a combined order; null for an order shipped alone. */
async function shippedTogetherText(db: Db, orderId: string): Promise<string | null> {
  const ref = (await combinedRefs(db, [orderId])).get(orderId);
  if (!ref) return null;
  const { number } = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { number: true },
  });
  const others = ref.numbers.filter((n) => n !== number).map((n) => `#${n}`);
  if (others.length === 0) return null;
  return `Shipped together with ${others.length === 1 ? "order" : "orders"} ${others.join(", ")}`;
}

/** WooCommerce emails a customer note without stripping markup, so staff text goes as plain text. */
const plain = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const targetWord = { item: "Line", package: "Package", issue: "Issue", order: "Order" } as const;

export function noteText(note: NoteToPush): string {
  if (note.visibility === "CUSTOMER") return plain(note.content);
  const { photos, voice } = note.attachments;
  const attached = [
    photos > 0 ? `${photos} ${photos === 1 ? "photo" : "photos"}` : null,
    voice > 0 ? `${voice} voice ${voice === 1 ? "memo" : "memos"}` : null,
  ].filter(Boolean);
  const head = `[${note.authorName ?? "Former user"} · ${targetWord[note.target.kind]}: ${note.target.label}]`;
  const tail = attached.length > 0 ? `\n(${attached.join(", ")} in Woolrus)` : "";
  return `${head} ${plain(note.content)}${tail}`;
}

/**
 * The order's active labels that have a number, in package order: in a combined order, the lead's,
 * which every member shares.
 */
async function numberedLabels(db: Db, orderId: string) {
  return db.shippingLabel.findMany({
    where: {
      status: "ACTIVE",
      trackingNumber: { not: null },
      package: { orderId: await packageOwner(db, orderId), discardedAt: null },
    },
    include: {
      package: { select: { number: true } },
      carrier: { select: { name: true, label: true } },
    },
    orderBy: [{ package: { number: "asc" } }, { createdAt: "asc" }],
  });
}

const providerOf = (label: Awaited<ReturnType<typeof numberedLabels>>[number]) =>
  trackingProvider(
    label.carrierCode,
    label.carrier?.label ?? label.carrier?.name ?? null,
    label.trackingNumber ?? "",
  );

/**
 * One AST item per label that has none stored. The order's items are listed once, so a label whose
 * add succeeded but whose response was lost is matched by its number instead of added again.
 * A label stores one item id, its owner's: a combined order's other members match by number only.
 */
async function pushTrackingItems(
  db: Db,
  store: StoreAdapter,
  orderId: string,
  wooId: number,
): Promise<void> {
  const owner = (await packageOwner(db, orderId)) === orderId;
  const pending = (await numberedLabels(db, orderId)).filter(
    (l) => !owner || l.wooTrackingId === null,
  );
  if (pending.length === 0) return;
  const items = await store.listShipmentTrackings(wooId);
  const taken = new Set<string>();
  for (const label of pending) {
    const number = label.trackingNumber ?? "";
    const match = items.find((i) => i.trackingNumber === number && !taken.has(i.trackingId));
    let trackingId = match?.trackingId;
    if (trackingId === undefined) {
      const provider = providerOf(label);
      trackingId = (
        await store.addShipmentTracking(wooId, {
          trackingNumber: number,
          dateShipped: label.createdAt.toISOString().slice(0, 10),
          provider: provider.custom
            ? { name: provider.name, custom: true, link: provider.link }
            : { name: provider.name, custom: false },
        })
      ).trackingId;
    }
    taken.add(trackingId);
    if (owner) {
      await db.shippingLabel.update({
        where: { id: label.id },
        data: { wooTrackingId: trackingId },
      });
    }
  }
}

/** One line per active label, in package order; null when the order has no label with a number. */
async function trackingNoteText(db: Db, orderId: string): Promise<string | null> {
  const labels = await numberedLabels(db, orderId);
  if (labels.length === 0) return null;
  const lines = labels.map((label) => {
    const provider = providerOf(label);
    return `Package ${label.package?.number}: ${provider.name} ${label.trackingNumber}${provider.link ? `, ${provider.link}` : ""}`;
  });
  return `Your order has shipped:\n${lines.join("\n")}`;
}

type PickedUpBooking = {
  bolNumber: string;
  pickedUpAt: Date;
  carrier: { name: string; trackingUrl: string | null; astProvider: string | null };
};

/** The order's picked-up freight booking with its carrier and BOL; null for a parcel order. */
async function pickedUpBooking(db: Db, orderId: string): Promise<PickedUpBooking | null> {
  const booking = await db.freightBooking.findUnique({
    where: { orderId },
    select: {
      status: true,
      bolNumber: true,
      pickedUpAt: true,
      carrier: { select: { name: true, trackingUrl: true, astProvider: true } },
    },
  });
  if (booking?.status !== "PICKED_UP" || !booking.carrier || !booking.bolNumber) return null;
  return {
    bolNumber: booking.bolNumber,
    pickedUpAt: booking.pickedUpAt ?? new Date(),
    carrier: booking.carrier,
  };
}

/**
 * One AST item for the BOL under the carrier's provider. The store is read first, so an add whose
 * response was lost is found by its number and not added again.
 */
async function pushFreightTrackingItem(
  store: StoreAdapter,
  wooId: number,
  booking: PickedUpBooking,
): Promise<void> {
  const items = await store.listShipmentTrackings(wooId);
  if (items.some((i) => i.trackingNumber === booking.bolNumber)) return;
  await store.addShipmentTracking(wooId, {
    trackingNumber: booking.bolNumber,
    dateShipped: booking.pickedUpAt.toISOString().slice(0, 10),
    provider: { name: booking.carrier.astProvider ?? booking.carrier.name, custom: false },
  });
}

/** The freight tracking note: carrier, BOL and the carrier's tracking link when it has one. */
function freightNoteText({ carrier, bolNumber }: PickedUpBooking): string {
  const link = carrier.trackingUrl ? `, ${freightTrackingUrl(carrier.trackingUrl, bolNumber)}` : "";
  // The BOL is free text a Scheduler typed: plain text, as staff notes go (`plain`).
  return plain(`Your order has shipped by freight:\n${carrier.name}, BOL ${bolNumber}${link}`);
}

/**
 * The `woo.pushNotes` job (SPEC-freight "Send early"): posts one freight customer note before the
 * order completes. A transient store failure is rethrown for pg-boss to retry. Anything else, or
 * the last attempt, leaves the note unposted, and the order's `woo.push` at pickup posts it.
 */
export async function pushNoteEarly(
  db: Db,
  store: StoreAdapter | null,
  { orderId, noteId }: { orderId: string; noteId: string },
  { finalAttempt = false }: { finalAttempt?: boolean } = {},
): Promise<WooPushResult> {
  try {
    const posted = await withNotesLock(db, orderId, async () => {
      // Read under the lock: pickup's woo.push may have posted it meanwhile.
      const note = (await notesToPush(db, orderId)).find((n) => n.id === noteId);
      if (!note) return false;
      if (!store) throw new StoreError("unauthorized", "WooCommerce isn't configured");
      const { wooOrderId } = await db.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { wooOrderId: true },
      });
      const wooNoteId = await notePoster(store, wooOrderId).post(
        noteText(note),
        note.visibility === "CUSTOMER",
      );
      await markNotePushed(db, { noteId, wooNoteId });
      return true;
    });
    if (!posted) return { outcome: "skipped" };
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    if (transientKinds.includes(error.kind) && !finalAttempt) throw error;
    return { outcome: "failed", messageKey: error.messageKey };
  }
  return { outcome: "succeeded" };
}

/** The `woo.pushNotes` handler: the configured store, then `pushNoteEarly`. */
export async function runWooPushNotesJob(
  db: Db,
  payload: { orderId: string; noteId: string },
  options: { finalAttempt?: boolean } = {},
): Promise<WooPushResult> {
  return pushNoteEarly(db, await configuredStore(db), payload, options);
}

/** The worker's handler: the configured store, then `pushToWoo`. */
export async function runWooPushJob(
  db: Db,
  payload: { orderId: string },
  options: { finalAttempt?: boolean } = {},
): Promise<WooPushResult> {
  return pushToWoo(db, await configuredStore(db), payload, options);
}
