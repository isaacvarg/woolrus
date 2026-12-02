"use client";

import { useTranslations } from "next-intl";
import { useCallback, useSyncExternalStore } from "react";
import { ToggleButton, ToggleButtonGroup } from "react-aria-components";

// The Pending queue's **Suggested batches | Groups** switch (SPEC-picking A2, "UI"). Kept per
// device in localStorage, not per user: tablets are shared, so a user setting would follow whoever
// signed in last (A2 decision 7).

export type PendingView = "suggestions" | "groups";

const STORAGE_KEY = "woolrus.pendingView";
const DEFAULT_VIEW: PendingView = "suggestions";
const listeners = new Set<() => void>();

function read(): PendingView {
  try {
    return localStorage.getItem(STORAGE_KEY) === "groups" ? "groups" : DEFAULT_VIEW;
  } catch {
    return DEFAULT_VIEW;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/**
 * The device's last view. Null on the server render and the first paint, which can't read
 * localStorage: rendering neither view then avoids flashing (and fetching) the other one.
 */
export function usePendingView(): [PendingView | null, (view: PendingView) => void] {
  const view = useSyncExternalStore(subscribe, read, () => null);
  const set = useCallback((next: PendingView) => {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Private mode or storage full: the switch still works for this page.
    }
    for (const listener of listeners) listener();
  }, []);
  return [view, set];
}

export function PendingViewSwitch({
  view,
  onChange,
}: {
  view: PendingView | null;
  onChange: (view: PendingView) => void;
}) {
  const t = useTranslations("queue");
  return (
    <ToggleButtonGroup
      aria-label={t("view.label")}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={view ? [view] : []}
      onSelectionChange={(keys) => {
        const next = [...keys][0];
        if (next === "suggestions" || next === "groups") onChange(next);
      }}
      className="join"
    >
      {(["suggestions", "groups"] as const).map((id) => (
        <ToggleButton
          key={id}
          id={id}
          className={({ isSelected }) =>
            `btn join-item min-h-11 ${isSelected ? "btn-primary" : "btn-outline"}`
          }
        >
          {t(`view.${id}`)}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}
