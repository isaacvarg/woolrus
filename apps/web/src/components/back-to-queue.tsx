"use client";

import type { QueueStage } from "@woolrus/contracts";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { queues } from "@/lib/queues";
import { useZonePath } from "@/lib/zones";

/** The pick, pack and QA screens' way back to their own queue in the current zone (#311). */
export function BackToQueue({ stage, className }: { stage: QueueStage; className?: string }) {
  const t = useTranslations();
  const inZone = useZonePath();
  const queue = queues.find((q) => q.stage === stage);
  if (!queue) return null;
  return (
    <Link
      href={inZone(`/queue/${queue.slug}`)}
      className={className ?? "btn btn-ghost btn-sm gap-2"}
      data-testid="back-to-queue"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      {t("nav.backToQueue", { queue: t(queue.label) })}
    </Link>
  );
}
