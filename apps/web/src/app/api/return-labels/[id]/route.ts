import { AppError, returnLabelPdf, StorageError } from "@woolrus/core";
import { db } from "@woolrus/db";
import { createLogger } from "@woolrus/logger";
import { z } from "zod";
import { resolveActor } from "@/server/actor";
import { storage } from "@/server/storage";

const log = createLogger({ module: "return-labels" });
const empty = (status: number) => new Response(null, { status });

/**
 * A prepaid return label's PDF (SPEC-returns "Return labels"), for the admin to email to the
 * customer: `return.manage` is checked on every request, and only return labels are served.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/return-labels/[id]">) {
  const resolved = await resolveActor(request.headers);
  if (!resolved) return empty(401);
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) return empty(404);
  try {
    const pdf = await returnLabelPdf(db, resolved.actor, storage(), id);
    return new Response(Buffer.from(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="return-label-${id}.pdf"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  } catch (error) {
    if (error instanceof AppError) {
      if (error.kind === "FORBIDDEN") return empty(403);
      if (error.kind === "NOT_FOUND") return empty(404);
    }
    if (error instanceof StorageError && error.kind === "notFound") return empty(404);
    log.error({ err: error, labelId: id }, "return label download failed");
    return empty(503);
  }
}
