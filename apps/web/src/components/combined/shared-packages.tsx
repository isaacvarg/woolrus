"use client";

import type { CombinedPackage } from "@woolrus/contracts";
import { useTranslations } from "next-intl";
import { OrderChip } from "./order-chip";

/**
 * A combined order's boxes and labels, read-only (SPEC-combined-orders "UI"): the lead owns them and
 * every member's items share them, so each line shows its order.
 */
export function SharedPackages({
  packages,
  leadNumber,
}: {
  packages: readonly CombinedPackage[];
  leadNumber: string;
}) {
  const t = useTranslations();
  return (
    <section className="space-y-2" aria-labelledby="shared-packages" data-testid="shared-packages">
      <h2 id="shared-packages" className="text-xl font-semibold">
        {t("combined.sharedPackages")}
      </h2>
      <p className="text-sm opacity-70">
        {t("combined.sharedPackagesHint", { number: leadNumber })}
      </p>
      {packages.length === 0 ? (
        <p className="opacity-70">{t("combined.noSharedPackages")}</p>
      ) : (
        packages.map((pkg) => <SharedPackage key={pkg.id} pkg={pkg} />)
      )}
    </section>
  );
}

function SharedPackage({ pkg }: { pkg: CombinedPackage }) {
  const t = useTranslations();
  const { label } = pkg;
  return (
    <div className="rounded-box bg-base-100 p-4 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">
          {t("combined.packageTitle", { number: pkg.number })}
          {pkg.boxName && <span className="ms-2 font-normal opacity-70">{pkg.boxName}</span>}
        </h3>
        <span className="grow" />
        {label ? (
          <span className="flex flex-wrap items-center gap-2">
            <span className="badge badge-outline">{t(`combined.labelStatus.${label.status}`)}</span>
            {label.trackingNumber && (
              <span className="font-mono text-sm">
                {t("combined.tracking", { number: label.trackingNumber })}
              </span>
            )}
          </span>
        ) : (
          <span className="opacity-70">{t("combined.noLabel")}</span>
        )}
      </div>
      <table className="table mt-2 text-base">
        <thead>
          <tr>
            <th>{t("combined.line")}</th>
            <th>{t("combined.quantity")}</th>
            <th>{t("combined.order")}</th>
          </tr>
        </thead>
        <tbody>
          {pkg.items.map((item) => (
            <tr key={item.orderItemId}>
              <td>{item.name}</td>
              <td className="tabular-nums">{item.quantity}</td>
              <td>
                <OrderChip number={item.orderNumber} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
