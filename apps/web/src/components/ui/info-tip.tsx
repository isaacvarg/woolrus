"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";

/**
 * An ⓘ button with a hint under it, for text that would clutter a form. It opens on mouse hover, on
 * keyboard focus and on tap (a second tap, a tap elsewhere or Escape closes it).
 *
 * The hint stays in the page while closed, under `id`, so the control it explains can keep it as its
 * description (`aria-describedby={id}`). React Aria's Tooltip doesn't open on touch, which tablets need.
 */
export function InfoTip({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = !dismissed && (hovered || focused || pinned);
  // Whether it was open when the press began: a tap focuses the button (opening it) before the click.
  const openAtPress = useRef<boolean | null>(null);
  const root = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!pinned) return;
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setPinned(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [pinned]);

  return (
    <span ref={root} className="relative inline-flex">
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        className="btn btn-ghost btn-circle btn-sm min-h-12 min-w-12"
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse") return;
          setHovered(true);
          setDismissed(false);
        }}
        onPointerLeave={(event) => event.pointerType === "mouse" && setHovered(false)}
        onPointerDown={() => {
          openAtPress.current = open;
        }}
        onFocus={() => {
          setFocused(true);
          setDismissed(false);
        }}
        onBlur={() => {
          setFocused(false);
          setPinned(false);
        }}
        onClick={() => {
          const wasOpen = openAtPress.current ?? open;
          openAtPress.current = null;
          setPinned(!wasOpen);
          setDismissed(wasOpen);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !open) return;
          event.stopPropagation(); // Close the tip, not the dialog it's in.
          setPinned(false);
          setDismissed(true);
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-5" fill="currentColor">
          <path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-3.25a1 1 0 1 1 0-2 1 1 0 0 1 0 2ZM7.25 7a.75.75 0 0 1 1.5 0v4.25a.75.75 0 0 1-1.5 0V7Z" />
        </svg>
      </button>
      <span
        id={id}
        role="tooltip"
        hidden={!open}
        className="absolute top-full left-1/2 z-20 mt-1 w-64 max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-box bg-neutral p-3 text-sm text-neutral-content shadow-lg"
      >
        {children}
      </span>
    </span>
  );
}
