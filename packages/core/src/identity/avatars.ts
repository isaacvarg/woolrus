// Profile pictures (#315). Checked like note photos (size, type by content, pixel count), then
// cropped square, re-encoded as WebP without metadata, and served through the app like note
// attachments: storage stays off the network. `User.image` belongs to Better Auth (an OAuth
// provider's photo URL) and is never shown; only an uploaded picture is.
import { AVATAR_MAX_BYTES, type AvatarResult } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import sharp from "sharp";
import type { ObjectStorage } from "../adapters/storage/storage";
import { recordAudit } from "../audit";
import { enqueue } from "../enqueue";
import { AppError, notFound } from "../errors";
import { uuidv7 } from "../ids";
import { queues } from "../jobs";
import { checkImage, discardUploads, NOTE_FILE_LIMITS } from "../notes/media";
import { type Actor, can } from "../permissions";

/** Stored at twice the largest size shown (128 px), for high-density screens. */
const AVATAR_EDGE = 256;
const WEBP_QUALITY = 82;
const CONTENT_TYPE = "image/webp";

const avatarKey = (userId: string, fileId: string) => `avatars/${userId}/${fileId}.webp`;
const KEY = /^avatars\/([0-9a-f-]{36})\/([0-9a-f-]{36})\.webp$/;

/**
 * The picture's URL, or null for the initials avatar. The file id is in it, so a new picture gets a
 * new URL and the old one can be cached forever.
 */
export function avatarUrl(user: { id: string; avatarKey: string | null }): string | null {
  const match = user.avatarKey ? KEY.exec(user.avatarKey) : null;
  if (!match || match[1] !== user.id) return null;
  return `/api/users/${user.id}/avatar/${match[2]}`;
}

/** Your own picture, or anyone's with `user.manage` (an Admin). */
function assertCanEdit(actor: Actor, userId: string): void {
  if (actor.userId === userId || can(actor, "user.manage")) return;
  throw new AppError("FORBIDDEN", "errors.forbidden");
}

async function processAvatar(file: File): Promise<Uint8Array> {
  const bytes = await checkImage(file, "file", {
    maxBytes: AVATAR_MAX_BYTES,
    errors: {
      tooLarge: "errors.avatar.fileTooLarge",
      type: "errors.avatar.fileType",
      pixels: "errors.avatar.imageTooLarge",
    },
  });
  // The header check can't see a body that's cut off or corrupt; decoding can.
  return sharp(bytes, { limitInputPixels: NOTE_FILE_LIMITS.imagePixels })
    .rotate()
    .resize(AVATAR_EDGE, AVATAR_EDGE, { fit: "cover", position: "attention" })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer()
    .then((buffer) => new Uint8Array(buffer))
    .catch(() => {
      throw new AppError("BAD_REQUEST", "errors.avatar.fileType", {
        file: "errors.avatar.fileType",
      });
    });
}

/**
 * Uploads or replaces a user's picture. The file goes up first; the row changes in a transaction
 * that also queues the old file's deletion, so a rollback keeps the old picture and drops the new.
 */
export async function setAvatar(
  db: Db,
  storage: ObjectStorage,
  actor: Actor,
  { id, file }: { id: string; file: File },
): Promise<AvatarResult> {
  assertCanEdit(actor, id);
  if (!(await db.user.findUnique({ where: { id }, select: { id: true } }))) throw notFound();
  const body = await processAvatar(file);
  const key = avatarKey(id, uuidv7());
  await storage.put(key, body, CONTENT_TYPE);
  try {
    return await db.$transaction(async (tx) => {
      const [before] = await tx.$queryRaw<{ avatar_key: string | null }[]>`
        SELECT avatar_key FROM users WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
      if (!before) throw notFound();
      await tx.user.update({ where: { id }, data: { avatarKey: key } });
      if (before.avatar_key) {
        await enqueue(tx, queues.storageDelete, { keys: [before.avatar_key] });
      }
      await recordAudit(tx, actor, {
        entityType: "User",
        entityId: id,
        action: "user.avatar.set",
        before: { avatarKey: before.avatar_key },
        after: { avatarKey: key },
      });
      return { avatarUrl: avatarUrl({ id, avatarKey: key }) };
    });
  } catch (error) {
    await discardUploads(storage, [key]);
    throw error;
  }
}

/** Back to initials. The file is deleted by a job queued in the same transaction. */
export async function removeAvatar(
  db: Db,
  actor: Actor,
  { id }: { id: string },
): Promise<AvatarResult> {
  assertCanEdit(actor, id);
  return db.$transaction(async (tx) => {
    const [before] = await tx.$queryRaw<{ avatar_key: string | null }[]>`
      SELECT avatar_key FROM users WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    if (!before) throw notFound();
    if (before.avatar_key) {
      await tx.user.update({ where: { id }, data: { avatarKey: null } });
      await enqueue(tx, queues.storageDelete, { keys: [before.avatar_key] });
      await recordAudit(tx, actor, {
        entityType: "User",
        entityId: id,
        action: "user.avatar.remove",
        before: { avatarKey: before.avatar_key },
        after: { avatarKey: null },
      });
    }
    return { avatarUrl: null };
  });
}

/**
 * For the app's avatar route: any signed-in user may see anyone's current picture. A replaced or
 * removed picture's URL is not found, even before its file is deleted.
 */
export async function getAvatar(
  db: Db,
  _actor: Actor,
  { id, fileId }: { id: string; fileId: string },
): Promise<{ key: string; contentType: string }> {
  const user = await db.user.findUnique({ where: { id }, select: { avatarKey: true } });
  const key = avatarKey(id, fileId);
  if (!user || user.avatarKey !== key) throw notFound();
  return { key, contentType: CONTENT_TYPE };
}
