"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CombinedHistory,
  CombinedOrderMember,
  CombinedOrderView as Group,
  OrderDetail,
  WooPushView,
} from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useId } from "react";
import { useOrderNumbers } from "@/components/combined/combined-badge";
import { SharedPackages } from "@/components/combined/shared-packages";
import { SplitDialog } from "@/components/combined/split-dialog";
import { InsertHeading } from "@/components/inserts/insert-heading";
import { Button } from "@/components/ui/fields";
import { toast } from "@/components/ui/toast";
import { useErrorMessage } from "@/lib/errors";
import { isSoldAs, sectionLines } from "@/lib/kit-lines";
import { client, orpc } from "@/lib/orpc";
import { useReasonText } from "@/lib/reasons";
import { Entry } from "../../[id]/activity-panel";
import { CombineDialog } from "../../[id]/combine-dialog";
import { ReasonDialog } from "../../[id]/order-actions";

/**
 * One combined order (SPEC-combined-orders "UI"): its status, its members, lead first, with their
 * open issues and Woo push, the shared boxes and labels, each member's items, and every member's
 * history merged. Hold and resume act on the lead, which holds or resumes the whole group; an Admin
 * also adds orders, splits one out or splits them all. A dissolved group's page is read-only.
 */
export function CombinedOrderView({
  groupId,
  canCombine,
}: {
  groupId: string;
  canCombine: boolean;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const list = useOrderNumbers();
  const errorMessage = useErrorMessage();
  const reasonText = useReasonText();
  const group = useQuery(orpc.combine.get.queryOptions({ input: { groupId } }));

  if (group.isPending) return <p>{t("common.loading")}</p>;
  if (group.error) {
    return (
      <p role="alert" className="alert alert-error">
        {errorMessage(group.error)}
      </p>
    );
  }
  const { members, dissolvedAt, createdBy, createdAt, leadOrderId, packages, version } = group.data;
  const lead = members.find((m) => m.id === leadOrderId);
  const leadNumber = lead?.number ?? "";
  // A dissolved group is history: nothing on it can change.
  const editable = canCombine && dissolvedAt === null;
  return (
    <section className="mx-auto max-w-6xl space-y-6">
      <header className="space-y-2">
        <h1 className="text-3xl font-bold">
          {t("combined.pageTitle", { numbers: list(members.map((m) => m.number)) })}
        </h1>
        {dissolvedAt === null && (
          <p>
            <span className="badge badge-lg badge-primary" data-testid="combined-status">
              {t(`status.${group.data.status}`)}
            </span>
          </p>
        )}
        {createdBy && (
          <p className="opacity-70">
            {t("combined.createdBy", {
              name: createdBy.name,
              time: format.relativeTime(createdAt),
            })}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {lead && <GroupActions group={group.data} lead={lead} />}
          {editable && (
            <>
              <CombineDialog group={{ id: groupId, version, size: members.length }} />
              <SplitDialog groupId={groupId} version={version} />
            </>
          )}
        </div>
      </header>
      {dissolvedAt && (
        <p role="status" className="alert alert-warning">
          {t("combined.dissolved", { time: format.relativeTime(dissolvedAt) })}
        </p>
      )}
      {dissolvedAt === null && group.data.status === "ON_HOLD" && group.data.holdReason && (
        <p className="alert alert-warning">
          {t("order.onHold", {
            status: group.data.heldFromStatus ? t(`status.${group.data.heldFromStatus}`) : "—",
            reason: reasonText(group.data.holdReason),
          })}
        </p>
      )}

      <section className="space-y-2">
        <h2 className="text-xl font-semibold">{t("combined.members")}</h2>
        <p className="text-sm opacity-70">{t("combined.leadHint")}</p>
        <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
          <table className="table text-base" data-testid="combined-members">
            <thead>
              <tr>
                <th>{t("combined.number")}</th>
                <th>{t("queue.customer")}</th>
                <th>{t("orders.status")}</th>
                <th>{t("combined.items")}</th>
                <th>{t("order.tabs.issues")}</th>
                <th>{t("wooPush.title")}</th>
                {editable && <th className="sr-only">{t("combined.actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {members.map((member) => (
                <tr key={member.id} className="h-14">
                  <td className="font-semibold whitespace-nowrap">
                    <Link href={`/orders/${member.id}`} className="link link-hover">
                      #{member.number}
                    </Link>
                    {member.id === leadOrderId && (
                      <span className="badge badge-primary ms-2">{t("combined.lead")}</span>
                    )}
                  </td>
                  <td>
                    {member.piiRedacted ? (
                      <span className="italic opacity-70">{t("order.customerRemoved")}</span>
                    ) : (
                      member.customerName
                    )}
                  </td>
                  <td>{t(`status.${member.status}`)}</td>
                  <td className="tabular-nums">{member.itemCount}</td>
                  <td>
                    <MemberIssues member={member} />
                  </td>
                  <td>
                    <PushBadge push={member.wooPush} />
                  </td>
                  {editable && (
                    <td className="text-end">
                      <SplitDialog
                        groupId={groupId}
                        version={version}
                        member={{ id: member.id, number: member.number }}
                        className="btn-outline btn-sm"
                      />
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <SharedPackages packages={packages} leadNumber={leadNumber} />

      {members.map((member) => (
        <MemberItems key={member.id} member={member} />
      ))}

      {group.data.history && <MergedHistory history={group.data.history} />}
    </section>
  );
}

/**
 * Hold and resume for the whole group, offered as the server's `allowedActions` say. They run the
 * order page's own procedures on the lead: holding any member holds the group.
 */
function GroupActions({ group, lead }: { group: Group; lead: CombinedOrderMember }) {
  const t = useTranslations();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const can = (action: "hold" | "resume") => group.allowedActions.includes(action);
  const versioned = { id: lead.id, expectedVersion: lead.version };
  const mutation = useMutation({
    mutationFn: (run: { action: "hold" | "resume"; call: () => Promise<OrderDetail> }) =>
      run.call(),
    onSuccess: (result) =>
      toast.success(
        t("combined.moved", {
          numbers: group.members.map((m) => `#${m.number}`).join(", "),
          status: t(`status.${result.status}`),
        }),
      ),
    onError: (error) => toast.error(errorMessage(error)),
    // Refetch either way: a stale version means another station moved it.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.combine.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.orders.key() }),
      ]),
  });
  const pending = (action: "hold" | "resume") =>
    mutation.isPending && mutation.variables?.action === action;
  return (
    <>
      {can("resume") && (
        <Button
          className="btn-primary btn-lg"
          isPending={pending("resume")}
          onPress={() =>
            mutation.mutate({ action: "resume", call: () => client.orders.resume(versioned) })
          }
        >
          {t("order.actions.resume")}
        </Button>
      )}
      {can("hold") && (
        <ReasonDialog
          action="hold"
          title={t("combined.holdTitle")}
          buttonClass="btn-warning"
          isPending={pending("hold")}
          onSubmit={(reason, close) =>
            mutation
              .mutateAsync({
                action: "hold",
                call: () => client.orders.hold({ ...versioned, reason }),
              })
              .then(close, () => {})
          }
        />
      )}
    </>
  );
}

function MemberIssues({ member }: { member: CombinedOrderMember }) {
  const t = useTranslations();
  const { open, critical } = member.issues;
  if (open === 0) return <span className="opacity-70">{t("combined.noIssues")}</span>;
  return (
    <Link
      href={`/orders/${member.id}?tab=issues`}
      className={`badge ${critical ? "badge-error" : "badge-warning"}`}
    >
      {t(critical ? "order.tabs.openIssuesCritical" : "order.tabs.openIssues", { count: open })}
    </Link>
  );
}

const pushBadge: Record<WooPushView["status"], string> = {
  NOT_NEEDED: "badge-ghost",
  PENDING: "badge-warning",
  SUCCEEDED: "badge-success",
  FAILED: "badge-error",
};

/** A member's Woo push, as the order's Shipping tab words it; retries stay on the order page. */
function PushBadge({ push }: { push: WooPushView }) {
  const t = useTranslations();
  return (
    <span className={`badge whitespace-nowrap ${pushBadge[push.status]}`}>
      {t(`wooPush.status.${push.status}`)}
    </span>
  );
}

/** Every member's history, newest first, each entry tagged with its order. */
function MergedHistory({ history }: { history: CombinedHistory }) {
  const t = useTranslations();
  const headingId = useId();
  // A viewer whose roles may see no part gets no section (SPEC-order-activity "Visibility").
  if (!history.entries) return null;
  return (
    <section aria-labelledby={headingId} className="space-y-3" data-testid="combined-history">
      <h2 id={headingId} className="text-xl font-semibold">
        {t("activity.title")}
      </h2>
      {history.entries.length === 0 && <p>{t("activity.empty")}</p>}
      <ol className="space-y-2">
        {history.entries.map((entry) => (
          <li key={`${entry.order.id}:${entry.id}`} className="space-y-1">
            <Link href={`/orders/${entry.order.id}?tab=history`} className="badge badge-outline">
              {t("combined.entryOrder", { number: entry.order.number })}
            </Link>
            <ol>
              <Entry entry={entry} orderId={entry.order.id} />
            </ol>
          </li>
        ))}
      </ol>
      {history.truncated && (
        <p className="text-sm opacity-70">
          {t("activity.truncated", { count: history.entries.length })}
        </p>
      )}
    </section>
  );
}

/** One member's lines, as the order page lists them. */
function MemberItems({ member }: { member: CombinedOrderMember }) {
  const t = useTranslations();
  return (
    <section className="space-y-2" aria-labelledby={`items-${member.id}`}>
      <h2 id={`items-${member.id}`} className="text-xl font-semibold">
        {t("combined.itemsOf", { number: member.number })}
      </h2>
      <div className="overflow-x-auto rounded-box bg-base-100 shadow-sm">
        <table className="table text-base">
          <thead>
            <tr>
              <th>{t("order.line")}</th>
              <th>{t("order.sku")}</th>
              <th>{t("order.quantity")}</th>
              <th>{t("order.activeQuantity")}</th>
            </tr>
          </thead>
          <tbody>
            {sectionLines(member.lines).flatMap((section) => [
              section.insert && (
                <InsertHeading
                  key={`insert-${section.insert.ruleId}`}
                  insert={section.insert}
                  colSpan={4}
                />
              ),
              ...section.rows.map(({ line, component }) => (
                <tr key={line.id} data-testid={component ? "component-line" : "order-line"}>
                  <td className={component ? "ps-10" : undefined}>
                    {line.name}
                    {isSoldAs(line)
                      ? line.insert === null && (
                          <span className="badge badge-info badge-sm ms-2">
                            {t("order.boughtAsPack")}
                          </span>
                        )
                      : !line.floor && (
                          <span className="ms-2 text-sm opacity-70">{t("order.notPhysical")}</span>
                        )}
                  </td>
                  <td>{line.sku ?? "—"}</td>
                  <td className="tabular-nums">{line.quantity}</td>
                  <td className="tabular-nums">{line.activeQuantity}</td>
                </tr>
              )),
            ])}
          </tbody>
        </table>
      </div>
    </section>
  );
}
