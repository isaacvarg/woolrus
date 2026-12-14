"use client";

import { useMutation } from "@tanstack/react-query";
import { RECEIVABLE_RETURN_STATUSES } from "@woolrus/contracts";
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
 * screen; any other opens its page.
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

  const find = useMutation(
    orpc.returns.find.mutationOptions({
      onSuccess: ({ return: found }, { q }) => {
        if (!found) {
          setMissing(q);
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
