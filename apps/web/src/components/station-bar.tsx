"use client";

import { useRef } from "react";
import { useScrollPaddingFor } from "@/lib/scroll-padding";

/**
 * The order header of the pick, pack, QA and batch pick screens (issue #310): pinned under the
 * app's top bar while the lines scroll beneath it. Its `data-station-bar` also pins the top bar
 * itself (see the app layout). `--app-bar` is the top bar's height where it shows, else 0.
 */
export function StationBar({ children }: { children: React.ReactNode }) {
  const bar = useRef<HTMLElement>(null);
  useScrollPaddingFor(bar);
  return (
    <header
      ref={bar}
      data-station-bar
      data-testid="station-bar"
      className="sticky top-(--app-bar,0px) z-30 space-y-2 rounded-b-box bg-base-100 px-4 py-3 shadow-sm"
    >
      {children}
    </header>
  );
}
