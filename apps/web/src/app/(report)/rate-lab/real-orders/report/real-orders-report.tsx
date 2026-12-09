"use client";

import { useQuery } from "@tanstack/react-query";
import type { RealOrders, RealOrdersInput } from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import {
  CarrierChart,
  LaneChart,
  laneName,
  ReasonChart,
  ServiceTable,
  Summary,
  useFigures,
  usePackageSize,
} from "@/app/(app)/rate-lab/real-orders/real-orders-dashboard";
import { useChartColors } from "@/components/charts/theme";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { PageSection, ReportShell } from "../../../report-shell";

/** The packages table's cap: the most `alternativesLimit` allows. */
const REPORT_PACKAGES = 500;

/**
 * The Real orders report (SPEC-rate-lab "Exports"): headline numbers, charts, the service table,
 * and each package with its size, weight and bought rate.
 */
export function RealOrdersReport({
  input,
  autoPrint,
}: {
  input: RealOrdersInput;
  autoPrint: boolean;
}) {
  const t = useTranslations("rateLab.report");
  const format = useFormatter();
  const errorMessage = useErrorMessage();
  // The packages table lists the newest packages, up to the most one request reads.
  const query = useQuery(
    orpc.rateLab.realOrders.queryOptions({
      input: { ...input, alternativesLimit: REPORT_PACKAGES },
    }),
  );
  const data = query.data;
  // `to` is exclusive (a midnight, or now): the range reads as the days it covers, in UTC.
  const day = (at: Date) => format.dateTime(at, { dateStyle: "medium", timeZone: "UTC" });

  return (
    <ReportShell
      title={t("realOrdersTitle")}
      subtitle={
        data
          ? t("range", { from: day(data.from), to: day(new Date(data.to.getTime() - 1)) })
          : undefined
      }
      ready={Boolean(data)}
      error={query.error ? errorMessage(query.error) : undefined}
      autoPrint={autoPrint}
    >
      {data && <Loaded data={data} />}
    </ReportShell>
  );
}

function Loaded({ data }: { data: RealOrders }) {
  const t = useTranslations("rateLab.report");
  const tr = useTranslations("rateLab.realOrders");
  const colors = useChartColors();
  const { cents, percent } = useFigures();
  if (data.byCarrier.length === 0) return <p>{tr("empty")}</p>;
  return (
    <>
      <Summary data={data} narrow />
      <PageSection title={t("realOrdersCharts")}>
        <ReasonChart data={data} colors={colors} cents={cents} />
        <CarrierChart data={data} colors={colors} cents={cents} percent={percent} />
        <LaneChart lanes={data.laneCost} colors={colors} cents={cents} />
      </PageSection>
      <div className="print:break-before-page">
        <ServiceTable data={data} cents={cents} percent={percent} />
      </div>
      {data.alternatives.packages.length > 0 && <PackagesTable data={data} cents={cents} />}
    </>
  );
}

/** Each package: its box, size as quoted (outer inches), weight and the rate bought. */
function PackagesTable({ data, cents }: { data: RealOrders; cents: (value: number) => string }) {
  const t = useTranslations("rateLab.report");
  const tr = useTranslations("rateLab.realOrders");
  const format = useFormatter();
  const size = usePackageSize();
  const { packages, total } = data.alternatives;
  return (
    <PageSection
      title={t("packagesTitle")}
      hint={
        total > packages.length
          ? tr("alternativesNote", { shown: packages.length, total })
          : undefined
      }
    >
      <table className="table table-xs" aria-label={t("packagesTitle")}>
        <thead>
          <tr>
            <th>{tr("columns.package")}</th>
            <th>{tr("columns.purchased")}</th>
            <th>{tr("columns.lane")}</th>
            <th>{tr("columns.box")}</th>
            <th>{tr("columns.size")}</th>
            <th className="text-end">{tr("columns.weight")}</th>
            <th>{tr("columns.rate")}</th>
            <th className="text-end">{tr("columns.cost")}</th>
          </tr>
        </thead>
        <tbody>
          {packages.map((p) => {
            const bought = p.quotes.find((q) => q.bought);
            const { dimensions, weight } = size(p);
            return (
              <tr key={p.labelId} className="break-inside-avoid">
                <td>
                  {tr("packageOf", {
                    order: p.orderNumber,
                    number: p.packageNumbers.join("+"),
                    count: p.packageNumbers.length,
                  })}
                </td>
                <td>{format.dateTime(p.purchasedAt, { dateStyle: "medium" })}</td>
                <td>{laneName(p)}</td>
                <td>{p.boxName ?? "—"}</td>
                <td>{dimensions}</td>
                <td className="text-end">{weight}</td>
                <td>{bought ? `${bought.carrierName} ${bought.serviceName}` : "—"}</td>
                <td className="text-end">{bought ? cents(bought.amountCents) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </PageSection>
  );
}
