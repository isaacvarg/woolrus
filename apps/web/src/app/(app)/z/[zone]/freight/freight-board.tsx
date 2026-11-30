"use client";

import { useQuery } from "@tanstack/react-query";
import type { FreightBoardRow } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { money } from "@/lib/money";
import { orpc } from "@/lib/orpc";
import { BookingDialog } from "./booking-dialog";
import { useFreightUnits } from "./units";

/** The board's rows and, collapsed, the last week's pickups. Live: it follows order events. */
export function FreightBoardScreen({
  zoneId,
  canPickUp = false,
}: {
  zoneId: string;
  /** `freight.pickup`: the dialog offers **Picked up** on a booked order. */
  canPickUp?: boolean;
}) {
  const t = useTranslations("freightBoard");
  const errorMessage = useErrorMessage();
  const board = useQuery(orpc.freight.board.queryOptions({ input: { zoneId } }));
  const [openId, setOpenId] = useState<string | null>(null);
  const open = board.data?.rows.find((row) => row.orderId === openId) ?? null;

  if (board.isPending) return <p>{t("loading")}</p>;
  if (board.error) {
    return (
      <p role="alert" className="alert alert-error">
        {errorMessage(board.error)}
      </p>
    );
  }
  return (
    <>
      {board.data.rows.length === 0 ? (
        <p className="text-base-content/70">{t("empty")}</p>
      ) : (
        <BoardTable rows={board.data.rows} label={t("title")} onOpen={setOpenId} />
      )}
      <details className="collapse-arrow collapse bg-base-100 shadow-sm">
        <summary className="collapse-title font-semibold">
          {t("recentlyPickedUp", { count: board.data.recentlyPickedUp.length })}
        </summary>
        <div className="collapse-content">
          {board.data.recentlyPickedUp.length === 0 ? (
            <p className="text-base-content/70">{t("noneRecently")}</p>
          ) : (
            <BoardTable rows={board.data.recentlyPickedUp} label={t("recentlyPickedUpTable")} />
          )}
        </div>
      </details>
      {open && (
        <BookingDialog
          row={open}
          noteMode={board.data.noteMode}
          canPickUp={canPickUp}
          onClose={() => setOpenId(null)}
        />
      )}
    </>
  );
}

function StatusBadge({ row }: { row: FreightBoardRow }) {
  const t = useTranslations("freightBoard");
  if (row.booking.requoteNeeded) {
    return <span className="badge badge-error whitespace-nowrap">{t("status.REQUOTE")}</span>;
  }
  const style = {
    NEEDS_QUOTE: "badge-warning",
    BOOKED: "badge-success",
    PICKED_UP: "badge-ghost",
    CANCELLED: "badge-ghost",
  }[row.booking.status];
  return (
    <span className={`badge whitespace-nowrap ${style}`}>{t(`status.${row.booking.status}`)}</span>
  );
}

/** Rows open the booking dialog when `onOpen` is given; the pickups table is read-only. */
function BoardTable({
  rows,
  label,
  onOpen,
}: {
  rows: FreightBoardRow[];
  label: string;
  onOpen?: (orderId: string) => void;
}) {
  const t = useTranslations("freightBoard");
  const format = useFormatter();
  const { pounds, dims } = useFreightUnits();

  return (
    <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
      <table className="table" aria-label={label}>
        <thead>
          <tr>
            <th>{t("order")}</th>
            <th>{t("customer")}</th>
            <th>{t("shipTo")}</th>
            <th>{t("pallets")}</th>
            <th>{t("totalWeight")}</th>
            <th>{t("statusLabel")}</th>
            <th>{t("carrier")}</th>
            <th>{t("cost")}</th>
            <th>{t("bol")}</th>
            <th>{t("pickupDate")}</th>
            <th>{t("paperwork")}</th>
            <th>{t("note")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.orderId} data-testid="freight-row">
              <td>
                {onOpen ? (
                  <Button
                    className="btn-link btn-sm px-0"
                    aria-label={t("open", { number: row.number })}
                    onPress={() => onOpen(row.orderId)}
                  >
                    #{row.number}
                  </Button>
                ) : (
                  <Link href={`/orders/${row.orderId}`} className="link">
                    #{row.number}
                  </Link>
                )}
              </td>
              <td>
                <p>{row.customerName}</p>
                {row.company && <p className="text-sm text-base-content/70">{row.company}</p>}
              </td>
              <td>{[row.city, row.state].filter(Boolean).join(", ")}</td>
              <td className="text-sm">
                <p className="font-medium">{t("palletCount", { count: row.pallets.length })}</p>
                <ul>
                  {row.pallets.map((p) => (
                    <li key={p.id} className="whitespace-nowrap text-base-content/70">
                      {dims(p)} · {pounds(p.weightOz)}
                    </li>
                  ))}
                </ul>
              </td>
              <td className="whitespace-nowrap">{pounds(row.totalWeightOz)}</td>
              <td>
                <StatusBadge row={row} />
              </td>
              <td>{row.booking.carrier?.name ?? "—"}</td>
              <td className="whitespace-nowrap">
                {row.booking.costCents === null
                  ? "—"
                  : money(format, row.booking.costCents, row.booking.currency)}
              </td>
              <td className="break-all">{row.booking.bolNumber ?? "—"}</td>
              <td className="whitespace-nowrap">
                {row.booking.pickupDate
                  ? format.dateTime(new Date(`${row.booking.pickupDate}T12:00:00`), {
                      dateStyle: "medium",
                    })
                  : "—"}
              </td>
              <td className="whitespace-nowrap">
                {row.paperworkPrintedAt
                  ? format.dateTime(row.paperworkPrintedAt, { dateStyle: "medium" })
                  : t("paperworkWaiting")}
              </td>
              <td>{t(`noteStatus.${row.noteStatus}`)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
