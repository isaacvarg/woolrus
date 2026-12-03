"use client";

import type { OrderLine, UserRef } from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { Button, Dialog, DialogTrigger, Heading, Popover } from "react-aria-components";
import { Avatar } from "@/components/ui/avatar";

type Stage = "PICK" | "PACK" | "QA";
type Work = { stage: Stage; user: UserRef; at: Date; quantity: number };

/** Every stage's work on the line, in floor order: pick, then pack, then QA (#316). */
export function lineWork(line: OrderLine): Work[] {
  if (!line.physical) return [];
  const pick: Work[] =
    line.pickStatus !== "PENDING" && line.pickedBy && line.pickedAt
      ? [{ stage: "PICK", user: line.pickedBy, at: line.pickedAt, quantity: line.pickedQuantity }]
      : [];
  return [
    ...pick,
    ...line.packedBy.map((w) => ({ stage: "PACK" as const, ...w })),
    ...line.qaBy.map((w) => ({ stage: "QA" as const, ...w })),
  ];
}

/**
 * The items table's "Worked by" cell: stacked avatars of who picked, packed and QA'd the line, and a
 * popover with each one's stage, time and units. Empty until someone has worked the line, and for
 * lines nobody handles on the floor.
 */
export function LineWorkers({ line }: { line: OrderLine }) {
  const t = useTranslations();
  const format = useFormatter();
  const work = lineWork(line);
  const exception = line.physical && line.pickStatus !== "PENDING" && line.pickStatus !== "PICKED";
  if (work.length === 0 && !exception) return null;
  const label = t("order.workedByLabel", { name: line.name });

  return (
    <div className="flex items-center gap-2">
      {work.length > 0 && (
        <DialogTrigger>
          <Button
            aria-label={label}
            className="btn btn-ghost btn-sm min-h-12 px-1 outline-offset-2 data-focus-visible:outline-2"
          >
            <span className="flex -space-x-1.5">
              {work.map((w, i) => (
                <Avatar
                  // biome-ignore lint/suspicious/noArrayIndexKey: one person can work several stages
                  key={i}
                  user={w.user}
                  size="sm"
                  className="ring-2 ring-base-100"
                />
              ))}
            </span>
          </Button>
          <Popover className="w-72 max-w-[calc(100vw-2rem)] rounded-box border border-base-300 bg-base-100 shadow-lg">
            <Dialog aria-label={label} className="p-3 outline-none">
              <Heading slot="title" className="sr-only">
                {label}
              </Heading>
              <ul className="space-y-2">
                {work.map((w, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed order; entries can repeat
                  <li key={i} className="flex items-center gap-3">
                    <Avatar user={w.user} size="md" />
                    <div className="min-w-0 text-sm">
                      <div>
                        <span data-part="stage" className="font-semibold">
                          {t(`order.workStage.${w.stage}`)}
                        </span>{" "}
                        <span data-part="count" className="tabular-nums opacity-70">
                          {t("order.picked", { picked: w.quantity, expected: line.activeQuantity })}
                        </span>
                      </div>
                      <div data-part="name" className="truncate">
                        {w.user.name}
                      </div>
                      <div data-part="time" className="opacity-70">
                        {format.dateTime(w.at, { dateStyle: "short", timeStyle: "short" })}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </Dialog>
          </Popover>
        </DialogTrigger>
      )}
      {exception && <span className="text-sm">{t(`order.pickStatus.${line.pickStatus}`)}</span>}
    </div>
  );
}
