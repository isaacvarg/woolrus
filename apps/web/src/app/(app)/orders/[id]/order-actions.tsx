"use client";

import { ORPCError } from "@orpc/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type OrderAction,
  type OrderDetail,
  type OrderView,
  WorkflowStatus,
} from "@woolrus/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { type ReactNode, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { CombinedBadge } from "@/components/combined/combined-badge";
import { SplitDialog } from "@/components/combined/split-dialog";
import { AllVoidedBanner } from "@/components/exceptions/all-voided-banner";
import { ForceStatusLabels } from "@/components/shipping/force-status-labels";
import { SendBackDialog } from "@/components/shipping/send-back-dialog";
import { Dialog, DialogTrigger } from "@/components/ui/dialog";
import { Button, Radio, RadioGroup, TextField } from "@/components/ui/fields";
import { Menu, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { client, orpc } from "@/lib/orpc";
import { useReasonText } from "@/lib/reasons";
import { useScrollPaddingFor } from "@/lib/scroll-padding";
import { CombineDialog } from "./combine-dialog";
import { AddInsertDialog } from "./insert-actions";
import { MoveZoneDialog } from "./move-zone-dialog";

export type Unmet = { messageKey: string; params: Record<string, string | number> };

/** What a refused gate still needs, from the error's `data.unmet` (see AppErrorData). */
export function unmetOf(error: unknown): Unmet[] | null {
  if (!(error instanceof ORPCError)) return null;
  const unmet = (error.data as { unmet?: Unmet[] } | undefined)?.unmet;
  return unmet?.length ? unmet : null;
}

/** What a refused completion still needs, one line per condition. */
export function UnmetList({ unmet }: { unmet: Unmet[] }) {
  const t = useTranslations();
  return (
    <div role="alert" className="alert alert-error flex-col items-start">
      <p className="font-semibold">{t("errors.workflow.gateFailed")}</p>
      <ul className="list-disc ps-6">
        {unmet.map((condition) => (
          <li key={`${condition.messageKey}:${JSON.stringify(condition.params)}`}>
            {t.has(condition.messageKey)
              ? t(condition.messageKey, condition.params as never)
              : t("errors.internal")}
          </li>
        ))}
      </ul>
    </div>
  );
}

type Run = {
  action: OrderAction;
  call: () => Promise<OrderDetail>;
  /** The success toast, from the order as it came back (resume lands on the held-from stage). */
  done: (order: OrderDetail) => string;
};

/** Stage moves that need no dialog. */
const moves = [
  "beginPicking",
  "completePicking",
  "completePacking",
  "completeQa",
  "resume",
] as const;
type Move = (typeof moves)[number];

/** The dialogs the More menu opens, one at a time. */
type MenuDialog =
  | "hold"
  | "cancel"
  | "forceStatus"
  | "reopenShipped"
  | "moveZone"
  | "addInsert"
  | "combine"
  | "split";

const priorityBadge: Record<number, string> = { 1: "badge-warning", 2: "badge-error" };

/** The stage's own screen, where a Picking or Packing order's next step happens. */
function workScreen(order: OrderView) {
  if (order.status === "PICKING")
    return { href: `/pick/${order.id}`, label: "order.openPickScreen" } as const;
  if (order.status === "PACKING")
    return { href: `/pack/${order.id}`, label: "order.openPackScreen" } as const;
  return null;
}

export type PrimaryStep =
  | { kind: "move"; action: Move }
  | {
      kind: "screen";
      href: `/pick/${string}` | `/pack/${string}`;
      label: "order.openPickScreen" | "order.openPackScreen";
    }
  | null;

/**
 * The bar's one primary button and the moves left for the More menu. Resume or Begin Picking when
 * the server allows it; else the pick or pack screen while the order is there; else the stage's
 * Complete. A voided-out order completes nothing.
 */
export function primaryStep(order: OrderView): { primary: PrimaryStep; others: Move[] } {
  const allowed = moves.filter(
    (action) =>
      order.allowedActions.includes(action) && !(order.allVoided && action.startsWith("complete")),
  );
  const screen = workScreen(order);
  const lead = allowed.find((action) => action === "resume" || action === "beginPicking");
  const primary: PrimaryStep = lead
    ? { kind: "move", action: lead }
    : screen
      ? { kind: "screen", ...screen }
      : allowed[0]
        ? { kind: "move", action: allowed[0] }
        : null;
  const others = allowed.filter((action) => primary?.kind !== "move" || action !== primary.action);
  return { primary, others };
}

/** Up to two initials: a stand-in until the shared avatar lands. */
function Initials({ name }: { name: string }) {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => [...word][0]?.toUpperCase())
    .join("");
  return (
    <span
      aria-hidden="true"
      className="grid size-7 shrink-0 place-items-center rounded-full bg-neutral text-xs font-semibold text-neutral-content"
    >
      {letters}
    </span>
  );
}

/**
 * The order page's sticky bar: the number and badges, the claim chip, one primary button for the
 * stage's next step and a More menu with the rest. Under it, the hold, voided and refused-gate
 * notices. Only actions the server listed in `allowedActions` are shown; the server checks each
 * one again.
 */
export function OrderBar({
  order,
  userId,
  canPrintInvoice,
}: {
  order: OrderView;
  userId: string | null;
  canPrintInvoice: boolean;
}) {
  const t = useTranslations();
  const reasonText = useReasonText();
  const format = useFormatter();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [unmet, setUnmet] = useState<Unmet[] | null>(null);
  const [dialog, setDialog] = useState<MenuDialog | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  useScrollPaddingFor(bar);
  const can = (action: OrderAction) => order.allowedActions.includes(action);
  const versioned = { id: order.id, expectedVersion: order.version };

  // One mutation runs every action: only one is in flight, and its button shows as pending.
  const mutation = useMutation({
    mutationFn: ({ call }: Run) => call(),
    onMutate: () => setUnmet(null),
    onSuccess: (result, { action, done }) => {
      toast.success(done(result));
      if (action === "beginPicking") router.push(`/pick/${result.id}`);
      // Claiming a Packing order is starting to pack it (SPEC-packing user story 1).
      if (action === "claim" && result.status === "PACKING") router.push(`/pack/${result.id}`);
    },
    onError: (error) => {
      const missing = unmetOf(error);
      if (missing) setUnmet(missing);
      else toast.error(errorMessage(error));
    },
    // Refetch either way: a stale version means another station moved it.
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
  });
  const pending = (action: OrderAction) =>
    mutation.isPending && mutation.variables?.action === action;
  const moved = (result: OrderDetail) =>
    t("order.moved", { number: result.number, status: t(`status.${result.status}`) });
  /** Runs an action from a dialog, closing it only on success so a refusal can be read. */
  const runAndClose = (run: Run, close: () => void) =>
    mutation.mutateAsync(run).then(close, () => {});
  const runMove = (action: Move) =>
    mutation.mutate({ action, call: () => client.orders[action](versioned), done: moved });
  const closeDialog = () => setDialog(null);
  // Force status refused for live labels on a Completed order: the dialog lists them and what to do,
  // instead of the notice on the page behind it.
  const liveLabels =
    dialog === "forceStatus" &&
    order.status === "COMPLETED" &&
    mutation.variables?.action === "forceStatus" &&
    unmet?.some((c) => c.messageKey === "errors.workflow.gate.packageLiveLabel")
      ? unmet
      : null;
  /** Leaves the force-status dialog; a refusal it dealt with isn't repeated on the page. */
  const leaveForceStatus = (next: MenuDialog | null) => {
    if (liveLabels) setUnmet(null);
    setDialog(next);
  };

  const holder = order.claim;
  const mine = holder !== null && holder.userId === userId;
  const level = Math.min(order.priority, 2) as 0 | 1 | 2;
  const { primary, others } = primaryStep(order);
  const canSplit = can("split") && order.combined !== null;
  const hasMenu =
    others.length > 0 ||
    can("hold") ||
    can("moveZone") ||
    order.canAddInsert ||
    can("combine") ||
    canSplit ||
    can("forceStatus") ||
    can("reopenShipped") ||
    canPrintInvoice ||
    can("cancel");

  return (
    <>
      <div
        ref={bar}
        data-testid="order-bar"
        className="sticky top-0 z-30 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-b-box bg-base-100 px-4 py-3 shadow-sm"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-bold">{t("order.title", { number: order.number })}</h1>
          {order.externalChange && (
            <span
              role="img"
              aria-label={t("queue.externalChange")}
              title={t("queue.externalChange")}
              className="text-xl text-warning"
            >
              ⚠
            </span>
          )}
          {order.combined && (
            <CombinedBadge combined={order.combined} number={order.number} size="lg" />
          )}
          <dl className="flex flex-wrap items-center gap-2">
            <dt className="sr-only">{t("order.status")}</dt>
            <dd>
              <span
                className="badge badge-lg badge-primary"
                title={t("order.status")}
                data-testid="order-status"
              >
                {t(`status.${order.status}`)}
              </span>
              {order.labelsVoided && (
                <span className="badge badge-lg badge-warning ms-2" data-testid="labels-voided">
                  {t("shippedLabels.badge")}
                </span>
              )}
            </dd>
            <dt className="sr-only">{t("order.priority")}</dt>
            <dd>
              <span
                className={`badge badge-lg ${priorityBadge[level] ?? "badge-ghost"}`}
                title={t("order.priority")}
              >
                {t(`queue.priorityLevel.${level}`)}
              </span>
            </dd>
            <dt className="sr-only">{t("order.zone")}</dt>
            <dd>
              <span
                className="badge badge-lg badge-outline"
                title={t("order.zone")}
                data-testid="order-zone"
              >
                {order.zone.name}
              </span>
            </dd>
          </dl>
        </div>

        <div className="ms-auto flex flex-wrap items-center gap-2">
          <div
            data-testid="claim-chip"
            className={`flex min-h-10 items-center gap-2 rounded-full border py-1 ps-1 pe-1 ${
              holder
                ? mine
                  ? "border-info bg-info/10"
                  : "border-warning bg-warning/10"
                : "border-base-300 ps-3"
            }`}
            title={
              holder
                ? t("order.claimedBy", {
                    name: holder.userName,
                    time: format.relativeTime(holder.at, new Date()),
                  })
                : undefined
            }
          >
            {holder ? (
              <>
                <Initials name={holder.userName} />
                <span className="sr-only">{`${t("order.bar.claimedBy")} `}</span>
                <span className="pe-2 text-sm font-semibold">{holder.userName}</span>
              </>
            ) : (
              <span className="pe-1 text-sm opacity-80">{t("order.bar.unclaimed")}</span>
            )}
            {can("claim") && (
              <Button
                className="btn-primary btn-sm rounded-full"
                isPending={pending("claim")}
                onPress={() =>
                  mutation.mutate({
                    action: "claim",
                    call: () => client.orders.claim(versioned),
                    done: (o) => t("order.claimed", { number: o.number }),
                  })
                }
              >
                {t("order.actions.claim")}
              </Button>
            )}
            {can("release") && (
              <Button
                className="btn-ghost btn-sm rounded-full"
                isPending={pending("release")}
                onPress={() =>
                  mutation.mutate({
                    action: "release",
                    call: () => client.orders.release({ id: order.id }),
                    done: (o) => t("order.released", { number: o.number }),
                  })
                }
              >
                {t("order.actions.release")}
              </Button>
            )}
            {can("takeOver") && holder && (
              <DialogTrigger>
                <Button className="btn-warning btn-sm rounded-full">
                  {t("order.actions.takeOver")}
                </Button>
                <Dialog title={t("order.takeOverTitle")}>
                  {(close) => (
                    <>
                      <p>{t("order.takeOverBody", { name: holder.userName })}</p>
                      <div className="modal-action">
                        <Button className="btn-ghost" onPress={close}>
                          {t("order.back")}
                        </Button>
                        <Button
                          className="btn-warning"
                          isPending={pending("takeOver")}
                          onPress={() =>
                            runAndClose(
                              {
                                action: "takeOver",
                                call: () => client.orders.takeOver({ ...versioned, confirm: true }),
                                done: (o) => t("order.tookOver", { number: o.number }),
                              },
                              close,
                            )
                          }
                        >
                          {t("order.actions.takeOver")}
                        </Button>
                      </div>
                    </>
                  )}
                </Dialog>
              </DialogTrigger>
            )}
          </div>

          {primary?.kind === "screen" && (
            <Link href={primary.href} className="btn btn-primary">
              {t(primary.label)}
            </Link>
          )}
          {primary?.kind === "move" && (
            <Button
              className="btn-primary"
              isPending={pending(primary.action)}
              onPress={() => runMove(primary.action)}
            >
              {t(`order.actions.${primary.action}`)}
            </Button>
          )}

          {hasMenu && (
            <Menu
              label={t("order.bar.moreLabel")}
              trigger={
                <>
                  <span aria-hidden="true">⋯</span> {t("order.bar.more")}
                </>
              }
              triggerClassName="btn-outline"
            >
              {others.map((action) => (
                <MenuItem key={action} onAction={() => runMove(action)}>
                  {t(`order.actions.${action}`)}
                </MenuItem>
              ))}
              {can("hold") && (
                <MenuItem onAction={() => setDialog("hold")}>{t("order.actions.hold")}</MenuItem>
              )}
              {can("moveZone") && (
                <MenuItem onAction={() => setDialog("moveZone")}>
                  {t("order.actions.moveZone")}
                </MenuItem>
              )}
              {order.canAddInsert && (
                <MenuItem onAction={() => setDialog("addInsert")}>
                  {t("order.inserts.add")}
                </MenuItem>
              )}
              {can("combine") && (
                <MenuItem onAction={() => setDialog("combine")}>
                  {t("order.actions.combine")}
                </MenuItem>
              )}
              {canSplit && (
                <MenuItem onAction={() => setDialog("split")}>{t("order.actions.split")}</MenuItem>
              )}
              {can("forceStatus") && (
                <MenuItem onAction={() => setDialog("forceStatus")}>
                  {t("order.actions.forceStatus")}
                </MenuItem>
              )}
              {can("reopenShipped") && (
                <MenuItem onAction={() => setDialog("reopenShipped")}>
                  {t("order.actions.reopenShipped")}
                </MenuItem>
              )}
              {canPrintInvoice && (
                // A new tab that opens the print dialog once loaded, like the report pages.
                <MenuItem
                  href={`/print/orders/${order.id}/invoice?print=1`}
                  target="_blank"
                  rel="noopener"
                >
                  {t("invoice.printInvoice")}
                </MenuItem>
              )}
              {can("cancel") && <MenuSeparator />}
              {can("cancel") && (
                <MenuItem onAction={() => setDialog("cancel")}>
                  {t("order.actions.cancel")}
                </MenuItem>
              )}
            </Menu>
          )}
        </div>
      </div>

      {order.status === "ON_HOLD" && order.holdReason && (
        <p className="alert alert-warning">
          {t("order.onHold", {
            status: order.heldFromStatus ? t(`status.${order.heldFromStatus}`) : "—",
            reason: reasonText(order.holdReason),
          })}
        </p>
      )}
      {order.allVoided && <AllVoidedBanner />}
      {unmet && !liveLabels && !order.allVoided && <UnmetList unmet={unmet} />}

      {/* Mounted while open, so each opening starts blank. */}
      {dialog === "hold" && (
        <ReasonDialog
          action="hold"
          title={t("order.holdTitle")}
          buttonClass="btn-warning"
          isPending={pending("hold")}
          onClose={closeDialog}
          onSubmit={(reason, close) =>
            runAndClose(
              {
                action: "hold",
                call: () => client.orders.hold({ ...versioned, reason }),
                done: moved,
              },
              close,
            )
          }
        />
      )}
      {dialog === "cancel" && (
        <ReasonDialog
          action="cancel"
          title={t("order.cancelTitle")}
          buttonClass="btn-error"
          isPending={pending("cancel")}
          onClose={closeDialog}
          onSubmit={(reason, close) =>
            runAndClose(
              {
                action: "cancel",
                call: () => client.orders.cancel({ ...versioned, reason }),
                done: moved,
              },
              close,
            )
          }
        />
      )}
      {dialog === "forceStatus" && (
        <ReasonDialog
          action="forceStatus"
          title={t("order.forceTitle")}
          buttonClass="btn-error btn-outline"
          isPending={pending("forceStatus")}
          current={order.status}
          notice={
            liveLabels && (
              <ForceStatusLabels
                orderId={order.id}
                fallback={<UnmetList unmet={liveLabels} />}
                onSendBack={() => leaveForceStatus("reopenShipped")}
              />
            )
          }
          onClose={() => leaveForceStatus(null)}
          onSubmit={(reason, close, to) =>
            to &&
            runAndClose(
              {
                action: "forceStatus",
                call: () => client.orders.forceStatus({ ...versioned, reason, to }),
                done: moved,
              },
              close,
            )
          }
        />
      )}
      {dialog === "reopenShipped" && <SendBackDialog order={order} onClose={closeDialog} />}
      {dialog === "moveZone" && (
        <MoveZoneDialog
          currentZoneId={order.zone.id}
          isPending={pending("moveZone")}
          onClose={closeDialog}
          onSubmit={({ zoneId, zoneName, reason }, close) =>
            runAndClose(
              {
                action: "moveZone",
                call: () => client.orders.moveZone({ ...versioned, zoneId, reason }),
                done: (o) =>
                  t("order.movedZone", {
                    number: o.number,
                    zone: zoneName,
                    status: t(`status.${o.status}`),
                  }),
              },
              close,
            )
          }
        />
      )}
      {dialog === "addInsert" && <AddInsertDialog order={order} onClose={closeDialog} />}
      {dialog === "combine" && <CombineDialog order={order} onClose={closeDialog} />}
      {dialog === "split" && order.combined && (
        <SplitDialog
          groupId={order.combined.groupId}
          member={{ id: order.id, number: order.number }}
          onClose={closeDialog}
        />
      )}
    </>
  );
}

/**
 * A button opening a dialog that asks for a reason (hold, cancel), and for force also the status
 * to move to: any status but the current one. With `onClose` it is the dialog alone, open while
 * mounted (opened from a menu).
 */
export function ReasonDialog({
  action,
  title,
  buttonClass,
  isPending,
  current,
  notice,
  onClose,
  onSubmit,
}: {
  action: "hold" | "cancel" | "forceStatus" | "dismissExternalChange";
  title: string;
  buttonClass: string;
  isPending: boolean;
  /** Force only: the order's status, left out of the choices. */
  current?: WorkflowStatus;
  /** Shown above the form, such as why the action was just refused. */
  notice?: ReactNode;
  /** Renders the open dialog without its button; called when it closes. */
  onClose?: () => void;
  onSubmit: (reason: string, close: () => void, to?: WorkflowStatus) => void;
}) {
  const t = useTranslations();
  const [reason, setReason] = useState("");
  const [to, setTo] = useState<WorkflowStatus | null>(null);
  const label = t(`order.actions.${action}`);

  const dialog = (
    <Dialog
      title={title}
      {...(onClose && { isOpen: true, onOpenChange: (open: boolean) => !open && onClose() })}
    >
      {(close) => (
        <>
          {notice}
          <Form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit(reason.trim(), close, to ?? undefined);
            }}
          >
            {current && (
              <>
                <p className="text-sm">{t("order.forceHint")}</p>
                <RadioGroup
                  label={t("order.newStatus")}
                  name="to"
                  isRequired
                  value={to}
                  onChange={(value) => setTo(value as WorkflowStatus)}
                >
                  {WorkflowStatus.options
                    .filter((status) => status !== current)
                    .map((status) => (
                      <Radio key={status} value={status}>
                        {t(`status.${status}`)}
                      </Radio>
                    ))}
                </RadioGroup>
              </>
            )}
            <TextField
              label={t("order.reason")}
              name="reason"
              isRequired
              maxLength={500}
              // Whitespace alone is no reason; the server trims and refuses it too.
              validate={(value) => (value.trim() ? null : t("errors.field.required"))}
              value={reason}
              onChange={setReason}
              autoFocus
            />
            <div className="modal-action">
              <Button className="btn-ghost" onPress={close}>
                {t("order.back")}
              </Button>
              <Button type="submit" className={buttonClass} isPending={isPending}>
                {label}
              </Button>
            </div>
          </Form>
        </>
      )}
    </Dialog>
  );
  if (onClose) return dialog;
  return (
    <DialogTrigger
      onOpenChange={(open) => {
        if (open) return;
        setReason("");
        setTo(null);
      }}
    >
      <Button className={`${buttonClass} btn-lg`}>{label}</Button>
      {dialog}
    </DialogTrigger>
  );
}
