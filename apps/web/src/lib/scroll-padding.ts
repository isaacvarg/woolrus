"use client";

import { type RefObject, useEffect } from "react";

/**
 * Keeps focus scrolling clear of a sticky bar: the document's scroll padding follows where the
 * bar's bottom edge pins (its `top` plus its height), so a field tabbed to under it scrolls into
 * view below it.
 */
export function useScrollPaddingFor(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const observer = new ResizeObserver(() => {
      const top = Number.parseFloat(getComputedStyle(el).top) || 0;
      root.style.scrollPaddingTop = `${top + el.offsetHeight + 8}px`;
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.scrollPaddingTop = "";
    };
  }, [ref]);
}
