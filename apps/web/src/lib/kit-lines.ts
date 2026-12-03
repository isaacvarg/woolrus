// Kits on the order and combined order pages (SPEC-kits "UI"): the sold-as line reads "bought as a
// pack", with its component lines indented beneath it. Pick, pack and QA never show the pack.

type KitLine = { id: string; soldAsId: string | null };

/** The lines in display order, each sold-as line followed by its components. */
export function nestKitLines<L extends KitLine>(
  lines: readonly L[],
): { line: L; component: boolean }[] {
  const ids = new Set(lines.map((l) => l.id));
  const isTop = (l: L) => l.soldAsId === null || !ids.has(l.soldAsId);
  return lines
    .filter(isTop)
    .flatMap((line) => [
      { line, component: line.soldAsId !== null },
      ...lines.filter((c) => c.soldAsId === line.id).map((c) => ({ line: c, component: true })),
    ]);
}

/** A kit's sold-as line: shown as bought, never picked, voided or noted itself. */
export const isSoldAs = (line: { kit: unknown }) => line.kit !== null;
