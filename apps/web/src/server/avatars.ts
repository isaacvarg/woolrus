import { AppError, getAvatar, StorageError } from "@woolrus/core";
import { db } from "@woolrus/db";
import { createLogger } from "@woolrus/logger";
import { z } from "zod";
import { resolveActor } from "./actor";
import { storage } from "./storage";

const log = createLogger({ module: "avatars" });
const empty = (status: number) => new Response(null, { status });

/**
 * Streams a profile picture through the app (#315), like note attachments: storage stays off the
 * network and only a signed-in caller gets it. The file id is in the URL, so the bytes behind it
 * never change, and a replaced picture's URL is not found.
 */
export async function serveAvatar(request: Request, id: string, fileId: string): Promise<Response> {
  const resolved = await resolveActor(request.headers);
  if (!resolved) return empty(401);
  if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(fileId).success) return empty(404);
  try {
    const avatar = await getAvatar(db, resolved.actor, { id, fileId });
    const object = await storage().get(avatar.key);
    const headers = new Headers({
      "Content-Type": avatar.contentType,
      "Cache-Control": "private, max-age=86400, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    if (object.size !== null) headers.set("Content-Length", String(object.size));
    return new Response(object.body, { status: 200, headers });
  } catch (error) {
    if (error instanceof AppError && error.kind === "NOT_FOUND") return empty(404);
    if (error instanceof StorageError && error.kind === "notFound") return empty(404);
    log.error({ err: error, userId: id }, "avatar fetch failed");
    return empty(503);
  }
}
