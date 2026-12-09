import { type Actor, can } from "@woolrus/core";
import type { MessageKey } from "@woolrus/i18n";
import {
  Activity,
  Boxes,
  Container,
  Gift,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Map as MapIcon,
  Monitor,
  Package,
  ScrollText,
  Settings,
  Tags,
  Truck,
  Users,
} from "lucide-react";
import type { Route } from "next";

export type ConfigLink = {
  href: Route;
  label: Extract<MessageKey, `nav.${string}`>;
  hint: Extract<MessageKey, `configs.hints.${string}`>;
  icon: LucideIcon;
};

/**
 * Every configuration page, narrowed to what this actor may open. The sidebar shows one Configs
 * link when this is not empty; the `/configs` page shows a card for each.
 */
export function configLinks(actor: Actor): ConfigLink[] {
  const settings = can(actor, "settings.manage");
  const links: (ConfigLink & { show: boolean })[] = [
    { href: "/boxes", label: "nav.boxes", hint: "configs.hints.boxes", icon: Package, show: true },
    {
      href: "/users",
      label: "nav.users",
      hint: "configs.hints.users",
      icon: Users,
      show: can(actor, "user.manage"),
    },
    {
      href: "/stations",
      label: "nav.stations",
      hint: "configs.hints.stations",
      icon: Monitor,
      show: can(actor, "station.manage"),
    },
    {
      href: "/settings",
      label: "nav.settings",
      hint: "configs.hints.settings",
      icon: Settings,
      show: settings,
    },
    {
      href: "/settings/zones",
      label: "nav.zones",
      hint: "configs.hints.zones",
      icon: MapIcon,
      show: can(actor, "zone.manage"),
    },
    {
      href: "/settings/kits",
      label: "nav.kits",
      hint: "configs.hints.kits",
      icon: Boxes,
      show: can(actor, "kit.manage"),
    },
    {
      href: "/settings/inserts",
      label: "nav.inserts",
      hint: "configs.hints.inserts",
      icon: Gift,
      show: can(actor, "insert.manage"),
    },
    {
      href: "/settings/freight",
      label: "nav.freightSettings",
      hint: "configs.hints.freight",
      icon: Container,
      show: can(actor, "freight.manage"),
    },
    {
      href: "/settings/priority-rules",
      label: "nav.priorityRules",
      hint: "configs.hints.priorityRules",
      icon: ListOrdered,
      show: settings,
    },
    {
      href: "/settings/shipping",
      label: "nav.shippingSettings",
      hint: "configs.hints.shipping",
      icon: Truck,
      show: settings,
    },
    {
      href: "/settings/packing-checks",
      label: "nav.packingChecks",
      hint: "configs.hints.packingChecks",
      icon: ListChecks,
      show: settings,
    },
    {
      href: "/settings/activity",
      label: "nav.activityVisibility",
      hint: "configs.hints.activity",
      icon: Activity,
      show: settings,
    },
    {
      href: "/settings/customs",
      label: "nav.customs",
      hint: "configs.hints.customs",
      icon: ScrollText,
      show: can(actor, "product.manage"),
    },
    {
      href: "/lumexia",
      label: "nav.lumexiaItems",
      hint: "configs.hints.lumexia",
      icon: Tags,
      show: can(actor, "lumexia.manage"),
    },
  ];
  return links.filter((link) => link.show).map(({ show: _, ...link }) => link);
}
