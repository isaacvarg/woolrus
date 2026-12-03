"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { InsertRule, InsertRuleCondition, InsertSaveImpact } from "@woolrus/contracts";
import { useFormatter, useTranslations } from "next-intl";
import { orpc } from "@/lib/orpc";

export function useInvalidateInserts() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: orpc.inserts.key() });
}

/** A save's toast, followed by how many open orders the rule will be decided on, when any. */
export function useImpactMessage() {
  const t = useTranslations();
  return (saved: string, impact: InsertSaveImpact) =>
    impact.willEvaluate === 0 ? saved : `${saved}. ${t("inserts.impact", impact)}`;
}

/** Zone and pick group names, for conditions in words and the editor's choices. */
export function useConditionTargets() {
  const zones = useQuery(orpc.zones.list.queryOptions({ input: { includeArchived: true } }));
  const pickGroups = useQuery(orpc.pickGroups.list.queryOptions());
  return {
    zones: zones.data ?? [],
    pickGroups: pickGroups.data?.groups ?? [],
  };
}

/** A rule's what, conditions, window, chance and caps in words (SPEC-inserts "UI"). */
export function useRuleSummary() {
  const t = useTranslations();
  const format = useFormatter();
  const { zones, pickGroups } = useConditionTargets();
  const money = (cents: number) =>
    format.number(cents / 100, { style: "currency", currency: "USD" });
  const day = (date: Date) => format.dateTime(date, { dateStyle: "medium" });
  const zoneName = (id: string) =>
    zones.find((z) => z.id === id)?.name ?? t("inserts.summary.unknown");

  const condition = (c: InsertRuleCondition): string => {
    switch (c.type) {
      case "lineItem":
        return t("zoneRules.summary.lineItem", { match: c.match, value: c.value });
      case "shippingMethod":
        return t("zoneRules.summary.shippingMethod", { contains: c.contains });
      case "itemQuantity":
        return t("zoneRules.summary.itemQuantity", { min: c.min });
      case "orderWeight":
        return t("zoneRules.summary.orderWeight", { minLb: c.minLb });
      case "orderTotal":
        return c.maxCents === undefined
          ? t("inserts.summary.orderTotal", { min: money(c.minCents) })
          : t("inserts.summary.orderTotalRange", {
              min: money(c.minCents),
              max: money(c.maxCents),
            });
      case "shipToCountry":
        return t("inserts.summary.shipTo", {
          not: String(c.not),
          countries: c.countries.join(", "),
        });
      case "zone":
        if (c.freightMode !== undefined) {
          // `not` inverts: "not freight" is either freightMode false, or true with not.
          return c.freightMode !== c.not
            ? t("inserts.summary.freight")
            : t("inserts.summary.notFreight");
        }
        return t("inserts.summary.zones", {
          not: String(c.not),
          zones: (c.zoneIds ?? []).map(zoneName).join(", "),
        });
      case "pickGroup":
        return t("inserts.summary.pickGroup", {
          name:
            pickGroups.find((g) => g.id === c.pickGroupId)?.name ?? t("inserts.summary.unknown"),
        });
    }
  };

  return {
    what: (rule: InsertRule) =>
      t("inserts.summary.what", { quantity: rule.quantity, name: rule.what.name }),
    which: (rule: InsertRule) => {
      const parts = rule.conditions.map(condition);
      if (parts.length === 0) parts.push(t("inserts.summary.everyOrder"));
      if (rule.firstOrderOnly) parts.push(t("inserts.summary.firstOrderOnly"));
      return parts.join(` ${t("zoneRules.and")} `);
    },
    window: (rule: InsertRule) => {
      if (rule.startsAt && rule.endsAt) {
        return t("inserts.summary.window", { start: day(rule.startsAt), end: day(rule.endsAt) });
      }
      if (rule.startsAt) return t("inserts.summary.from", { start: day(rule.startsAt) });
      if (rule.endsAt) return t("inserts.summary.until", { end: day(rule.endsAt) });
      return t("inserts.summary.always_window");
    },
    chance: (rule: InsertRule) =>
      rule.chancePercent === 100
        ? t("inserts.summary.always")
        : t("inserts.summary.chance", { percent: rule.chancePercent }),
    caps: (rule: InsertRule) => {
      const parts = [
        rule.maxPer24h !== null && t("inserts.summary.per24h", { n: rule.maxPer24h }),
        rule.maxPer7d !== null && t("inserts.summary.per7d", { n: rule.maxPer7d }),
        rule.maxTotal !== null && t("inserts.summary.total", { n: rule.maxTotal }),
        rule.onlyInStock && t("inserts.summary.onlyInStock"),
      ].filter((part): part is string => typeof part === "string");
      return parts.length === 0 ? t("inserts.summary.noCaps") : parts.join(", ");
    },
  };
}
