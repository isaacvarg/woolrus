"use client";

import { useQuery } from "@tanstack/react-query";
import type { CombinedOrderMember } from "@woolrus/contracts";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useOrderNumbers } from "@/components/combined/combined-badge";
import { SharedPackages } from "@/components/combined/shared-packages";
import { SplitDialog } from "@/components/combined/split-dialog";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { CombineDialog } from "../../[id]/combine-dialog";

/**
 * One combined order: its members, lead first, the shared boxes and labels, and each member's
 * items. An Admin adds orders, splits one out or splits them all; a dissolved group's page is
 * read-only. The merged history comes with a later ticket.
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
  const leadNumber = members.find((m) => m.id === leadOrderId)?.number ?? "";
  // A dissolved group is history: nothing on it can change.
  const editable = canCombine && dissolvedAt === null;
  return (
    <section className="mx-auto max-w-6xl space-y-6">
      <header className="space-y-2">
        <h1 className="text-3xl font-bold">
          {t("combined.pageTitle", { numbers: list(members.map((m) => m.number)) })}
        </h1>
        {createdBy && (
          <p className="opacity-70">
            {t("combined.createdBy", {
              name: createdBy.name,
              time: format.relativeTime(createdAt),
            })}
          </p>
        )}
        {editable && (
          <div className="flex flex-wrap gap-2">
            <CombineDialog group={{ id: groupId, version, size: members.length }} />
            <SplitDialog groupId={groupId} version={version} />
          </div>
        )}
      </header>
      {dissolvedAt && (
        <p role="status" className="alert alert-warning">
          {t("combined.dissolved", { time: format.relativeTime(dissolvedAt) })}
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
            {member.lines.map((line) => (
              <tr key={line.id}>
                <td>
                  {line.name}
                  {!line.physical && (
                    <span className="ms-2 text-sm opacity-70">{t("order.notPhysical")}</span>
                  )}
                </td>
                <td>{line.sku ?? "—"}</td>
                <td className="tabular-nums">{line.quantity}</td>
                <td className="tabular-nums">{line.activeQuantity}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
