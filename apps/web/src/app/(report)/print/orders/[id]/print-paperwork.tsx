"use client";

import type { MarkPaperworkPrintedInput } from "@woolrus/contracts";
import { useCallback, useState } from "react";
import { useErrorMessage } from "@/lib/errors";
import { client } from "@/lib/orpc";

/**
 * Opens the print dialog. With `record` (a page opened from Pallet paperwork) the print is
 * recorded first (SPEC-freight "Pallet paperwork"), and a refusal, such as pallets that changed
 * since the page loaded, is shown instead of printing out-of-date paper.
 */
export function usePrintPaperwork(record: MarkPaperworkPrintedInput | null) {
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string | null>(null);
  // Stable across renders while the input is the same, so an auto-print effect runs once.
  const key = record ? JSON.stringify(record) : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for `record`'s contents
  const print = useCallback(async () => {
    if (record) {
      try {
        await client.freightPaperwork.markPrinted(record);
        setError(null);
      } catch (cause) {
        setError(errorMessage(cause));
        return;
      }
    }
    window.print();
  }, [key]);

  return { print, error };
}

/** Why the print didn't go ahead. Not printed. */
export function PrintError({ message }: { message: string }) {
  return (
    <p role="alert" className="alert alert-error print:hidden">
      {message}
    </p>
  );
}
