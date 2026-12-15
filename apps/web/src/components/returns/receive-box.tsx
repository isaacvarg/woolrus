"use client";

import { useMutation } from "@tanstack/react-query";
import { type FoundOrder, RECEIVABLE_RETURN_STATUSES } from "@woolrus/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, TextField } from "@/components/ui/fields";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";

/**
 * **Receive** on the Returns page (SPEC-returns "UI"): a box a scanner types the parcel's RMA number
 * into (with or without the R, any case). A return still waiting for its parcel opens the receive
 * screen; any other opens its page. A parcel without an RMA number is found by its order's number,
 * the customer's name or email, or the tracking number we shipped it with: the matching Completed
 * orders are listed, and one opens the unannounced screen.
 */
export function ReceiveBox() {
  const t = useTranslations();
  return (
    <DialogTrigger>
      <Button className="btn-primary min-h-12">{t("returns.receive.open")}</Button>
      <Dialog title={t("returns.receive.findTitle")}>{() => <FindForm />}</Dialog>
    </DialogTrigger>
  );
}

function FindForm() {
  const t = useTranslations();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const [query, setQuery] = useState("");
  const [missing, setMissing] = useState<string | null>(null);
  const [orders, setOrders] = useState<FoundOrder[]>([]);

  const find = useMutation(
    orpc.returns.find.mutationOptions({
      onSuccess: ({ return: found, orders: matches }, { q }) => {
        setOrders(matches);
        if (!found) {
          if (matches.length === 0) setMissing(q);
          return;
        }
        const receivable = RECEIVABLE_RETURN_STATUSES.includes(found.status);
        router.push(receivable ? `/returns/${found.id}/receive` : `/returns/${found.id}`);
      },
    }),
  );

  return (
    <Form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        const q = query.trim();
        if (!q) return;
        setMissing(null);
        setOrders([]);
        find.mutate({ q });
      }}
    >
      <TextField
        label={t("returns.receive.query")}
        description={t("returns.receive.queryHint")}
        value={query}
        onChange={setQuery}
        autoFocus
        isRequired
        autoComplete="off"
        maxLength={100}
      />
      {missing && (
        <p role="alert" className="text-error">
          {t("returns.receive.notFound", { query: missing })}
        </p>
      )}
      {orders.length > 0 && <OrderMatches orders={orders} />}
      {find.error && (
        <p role="alert" className="text-error">
          {errorMessage(find.error)}
        </p>
      )}
      <div className="modal-action">
        <Button type="submit" className="btn-primary min-h-12" isPending={find.isPending}>
          {t("returns.receive.find")}
        </Button>
      </div>
    </Form>
  );
}

/** Completed orders the parcel may have come from; one opens the unannounced screen. */
function OrderMatches({ orders }: { orders: FoundOrder[] }) {
  const t = useTranslations();
  return (
    <section aria-labelledby="receive-orders" className="space-y-2">
      <h3 id="receive-orders" className="font-semibold">
        {t("returns.unannounced.matches")}
      </h3>
      <p className="text-sm opacity-70">{t("returns.unannounced.matchesHint")}</p>
      <ul className="space-y-2">
        {orders.map((order) => (
          <li key={order.id}>
            <Link
              href={`/returns/unannounced/${order.id}`}
              prefetch={false}
              className="btn btn-outline min-h-12 h-auto w-full justify-between py-2 text-left"
            >
              <span>
                <span className="font-mono font-semibold">
                  {t("returns.page.order", { number: order.number })}
                </span>{" "}
                · {order.customerName}
              </span>
              {order.customerEmail && (
                <span className="text-sm font-normal opacity-70">{order.customerEmail}</span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
