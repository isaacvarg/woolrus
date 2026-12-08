import { AVATAR_MAX_BYTES } from "@woolrus/contracts";
import type { Db } from "@woolrus/db";
import sharp from "sharp";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createActor, resetDb, testDb } from "../../test/db";
import { createMemoryStorage, type MemoryStorage } from "../adapters/storage/memory";
import { queues } from "../jobs";
import { fileOf, solidImage } from "../notes/test-files";
import { avatarUrl, getAvatar, removeAvatar, setAvatar } from "./avatars";

const db: Db = testDb();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  // resetDb leaves the pgboss schema alone: clear deletions queued by earlier files on this worker.
  await db.$executeRaw`DELETE FROM pgboss.job WHERE name = ${queues.storageDelete}`;
});
let storage: MemoryStorage;
beforeEach(() => {
  storage = createMemoryStorage();
});

const png = async (w = 800, h = 600) =>
  fileOf(await solidImage(w, h, "png"), "me.png", "image/png");
const keyOf = async (id: string) =>
  (await db.user.findUniqueOrThrow({ where: { id }, select: { avatarKey: true } })).avatarKey;
const rejects = (promise: Promise<unknown>, kind: string, messageKey: string) =>
  expect(promise).rejects.toMatchObject({ kind, messageKey });

describe("avatars", () => {
  it("uploads a square WebP, replaces it, and removes it, deleting the old file each time", async () => {
    const me = await createActor(db, ["PICKER"]);

    const first = await setAvatar(db, storage, me, { id: me.userId, file: await png() });
    const firstKey = await keyOf(me.userId);
    expect(firstKey).toMatch(new RegExp(`^avatars/${me.userId}/[0-9a-f-]{36}\\.webp$`));
    expect(first.avatarUrl).toBe(avatarUrl({ id: me.userId, avatarKey: firstKey }));
    const stored = await storage.get(firstKey as string);
    const bytes = new Uint8Array(await new Response(stored.body).arrayBuffer());
    const meta = await sharp(bytes).metadata();
    expect(meta).toMatchObject({ format: "webp", width: 256, height: 256 });

    const second = await setAvatar(db, storage, me, { id: me.userId, file: await png(100, 300) });
    const secondKey = await keyOf(me.userId);
    expect(secondKey).not.toBe(firstKey);
    expect(second.avatarUrl).not.toBe(first.avatarUrl);
    const jobs = await db.$queryRaw<{ data: { keys: string[] } }[]>`
      SELECT data FROM pgboss.job WHERE name = 'storage.delete'`;
    expect(jobs.map((j) => j.data.keys)).toEqual([[firstKey]]);

    expect(await removeAvatar(db, me, { id: me.userId })).toEqual({ avatarUrl: null });
    expect(await keyOf(me.userId)).toBeNull();
    const audits = await db.auditEvent.findMany({
      where: { entityType: "User", entityId: me.userId },
      orderBy: { at: "asc" },
      select: { action: true },
    });
    expect(audits.map((a) => a.action)).toEqual([
      "user.avatar.set",
      "user.avatar.set",
      "user.avatar.remove",
    ]);
  });

  it("refuses a file that isn't an image by its content, whatever its name or type", async () => {
    const me = await createActor(db, ["PICKER"]);
    const pdf = fileOf(new TextEncoder().encode("%PDF-1.7"), "me.jpg", "image/jpeg");
    await rejects(
      setAvatar(db, storage, me, { id: me.userId, file: pdf }),
      "BAD_REQUEST",
      "errors.avatar.fileType",
    );
    const svg = fileOf(new TextEncoder().encode("<svg/>"), "me.svg", "image/svg+xml");
    await rejects(
      setAvatar(db, storage, me, { id: me.userId, file: svg }),
      "BAD_REQUEST",
      "errors.avatar.fileType",
    );
    expect(storage.keys()).toEqual([]);
    expect(await keyOf(me.userId)).toBeNull();
  });

  it("refuses a file over the size limit before reading it", async () => {
    const me = await createActor(db, ["PICKER"]);
    const big = fileOf(new Uint8Array(AVATAR_MAX_BYTES + 1), "big.png", "image/png");
    await rejects(
      setAvatar(db, storage, me, { id: me.userId, file: big }),
      "BAD_REQUEST",
      "errors.avatar.fileTooLarge",
    );
    expect(storage.keys()).toEqual([]);
  });

  it("lets an Admin change someone else's picture, and nobody else", async () => {
    const admin = await createActor(db, ["ADMIN"]);
    const picker = await createActor(db, ["PICKER"]);
    const other = await createActor(db, ["PACKER"]);

    await rejects(
      setAvatar(db, storage, other, { id: picker.userId, file: await png() }),
      "FORBIDDEN",
      "errors.forbidden",
    );
    await rejects(removeAvatar(db, other, { id: picker.userId }), "FORBIDDEN", "errors.forbidden");

    const set = await setAvatar(db, storage, admin, { id: picker.userId, file: await png() });
    expect(set.avatarUrl).not.toBeNull();
    expect(await removeAvatar(db, admin, { id: picker.userId })).toEqual({ avatarUrl: null });
  });

  it("serves the current picture to any signed-in user, and not a replaced one", async () => {
    const me = await createActor(db, ["PICKER"]);
    const viewer = await createActor(db, ["QA"]);
    await setAvatar(db, storage, me, { id: me.userId, file: await png() });
    const oldKey = (await keyOf(me.userId)) as string;
    const fileId = (k: string) => k.split("/")[2]?.replace(".webp", "") as string;

    expect(await getAvatar(db, viewer, { id: me.userId, fileId: fileId(oldKey) })).toEqual({
      key: oldKey,
      contentType: "image/webp",
    });
    await setAvatar(db, storage, me, { id: me.userId, file: await png() });
    await rejects(
      getAvatar(db, viewer, { id: me.userId, fileId: fileId(oldKey) }),
      "NOT_FOUND",
      "errors.notFound",
    );
  });

  it("has no URL without an uploaded picture, whatever Better Auth's image says", () => {
    expect(avatarUrl({ id: "u1", avatarKey: null })).toBeNull();
    expect(avatarUrl({ id: "u1", avatarKey: "notes/x/y.webp" })).toBeNull();
  });
});
