import {
  RETURNS_CLOSED_DAYS,
  type ReturnListInput,
  type ReturnListPage,
  type ReturnListTab,
} from "@woolrus/contracts";
import type { Db, DbTx, Prisma } from "@woolrus/db";
import { AppError } from "../errors";
import { uuid } from "../exceptions/search";
import { type Actor, assertCan } from "../permissions";

// The Returns page (SPEC-returns "Reads"). Receivers work Expected and To inspect; the money tabs
// (Ready to refund, Closed) need `return.manage`. Working tabs list the oldest first, as a queue;
// Closed lists the newest closed first.

const DAY_MS = 24 * 60 * 60 * 1000;

const managerTabs: ReadonlySet<ReturnListTab> = new Set(["refund", "closed"]);

function tabFilter(tab: ReturnListTab, now: Date): Prisma.ReturnRequestWhereInput {
  switch (tab) {
    case "expected":
      return { status: { in: ["APPROVED", "LABEL_SENT"] } };
    case "inspect":
      return { status: "RECEIVED" };
    case "refund":
      return {
        OR: [
          { status: { in: ["INSPECTED", "UNANNOUNCED"] } },
          { refunds: { some: { status: "FAILED" } } },
        ],
      };
    case "closed":
      return {
        status: { in: ["CLOSED", "REJECTED"] },
        closedAt: { gte: new Date(now.getTime() - RETURNS_CLOSED_DAYS * DAY_MS) },
      };
  }
}

/** RMA number or order-number prefix (a leading `#` ignored), or part of the customer's name. */
function searchFilter(search: string | undefined): Prisma.ReturnRequestWhereInput {
  const text = search?.trim().replace(/^#/, "").trim();
  if (!text) return {};
  return {
    OR: [
      { rmaNumber: { startsWith: text, mode: "insensitive" } },
      { order: { number: { startsWith: text } } },
      { order: { customerName: { contains: text, mode: "insensitive" } } },
    ],
  };
}

type Cursor = { at: Date; id: string };

const encodeCursor = ({ at, id }: Cursor) =>
  Buffer.from(JSON.stringify([at.toISOString(), id])).toString("base64url");

function decodeCursor(cursor: string): Cursor {
  try {
    const [iso, id] = JSON.parse(Buffer.from(cursor, "base64url").toString());
    const at = new Date(iso);
    if (!Number.isNaN(at.getTime()) && uuid.test(id)) return { at, id };
  } catch {
    // Falls through to the refusal below.
  }
  throw new AppError("BAD_REQUEST", "errors.validation", { cursor: "errors.field.invalid" });
}

export async function listReturns(
  db: Db | DbTx,
  actor: Actor,
  { tab = "expected", search, cursor, limit = 50 }: Partial<ReturnListInput>,
  now: Date = new Date(),
): Promise<ReturnListPage> {
  assertCan(actor, managerTabs.has(tab) ? "return.manage" : "return.receive");
  const size = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const after = cursor ? decodeCursor(cursor) : null;
  const closed = tab === "closed";
  const key = closed ? "closedAt" : "createdAt";
  const beyond = closed ? "lt" : "gt";

  const rows = await db.returnRequest.findMany({
    where: {
      AND: [
        tabFilter(tab, now),
        searchFilter(search),
        after
          ? {
              OR: [
                { [key]: { [beyond]: after.at } },
                { [key]: after.at, id: { [beyond]: after.id } },
              ],
            }
          : {},
      ],
    },
    orderBy: [{ [key]: closed ? "desc" : "asc" }, { id: closed ? "desc" : "asc" }],
    take: size + 1,
    select: {
      id: true,
      rmaNumber: true,
      status: true,
      orderId: true,
      prepaidLabel: true,
      createdAt: true,
      closedAt: true,
      order: { select: { number: true, customerName: true } },
      items: {
        orderBy: { id: "asc" },
        select: { quantity: true, orderItem: { select: { name: true } } },
      },
      labels: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true } },
      refunds: { where: { status: "FAILED" }, take: 1, select: { id: true } },
    },
  });

  const page = rows.slice(0, size);
  const last = page.at(-1);
  const lastAt = last && (closed ? last.closedAt : last.createdAt);
  return {
    rows: page.map(({ order, items, labels, refunds, ...row }) => ({
      ...row,
      orderNumber: order.number,
      customerName: order.customerName,
      lines: items.map((item) => ({ name: item.orderItem.name, quantity: item.quantity })),
      labelState: labels[0]?.status ?? null,
      refundFailed: refunds.length > 0,
    })),
    nextCursor:
      rows.length > size && last && lastAt ? encodeCursor({ at: lastAt, id: last.id }) : null,
  };
}
