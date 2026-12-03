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

// Inserts on the same pages (SPEC-inserts "UI"): lines a rule added sit under "Added by *rule*"
// (or "Added by *person*: *reason*"),
// after the lines the customer bought, a kit insert's components nested as for a pack.

type InsertLine = KitLine & { insert: { ruleId: string | null; ruleName: string | null } | null };

export type LineSection<L extends InsertLine> = {
  /** Unique among the sections: "bought", the rule's id, or a hand-added line's id. */
  key: string;
  /** Null for the lines the customer bought. */
  insert: NonNullable<L["insert"]> | null;
  rows: { line: L; component: boolean }[];
};

/**
 * The lines in display order (`nestKitLines`), split into the bought lines, then one section per
 * rule that added lines, and one per line added by hand. A component goes with its sold-as line.
 */
export function sectionLines<L extends InsertLine>(lines: readonly L[]): LineSection<L>[] {
  const bought: LineSection<L> = { key: "bought", insert: null, rows: [] };
  const byRule = new Map<string, LineSection<L>>();
  const sectionOf = (line: L) => {
    if (line.insert === null) return bought;
    // Each hand-added line has its own person and reason, so its own heading.
    const key = line.insert.ruleId ? `rule:${line.insert.ruleId}` : `line:${line.id}`;
    const section = byRule.get(key) ?? { key, insert: line.insert, rows: [] };
    byRule.set(key, section);
    return section;
  };
  // `nestKitLines` puts each component right after its sold-as line, so it joins that section.
  const ids = new Set(lines.map((l) => l.id));
  let current = bought;
  for (const row of nestKitLines(lines)) {
    const parent = row.line.soldAsId;
    if (parent === null || !ids.has(parent)) current = sectionOf(row.line);
    current.rows.push(row);
  }
  return [bought, ...byRule.values()].filter((s) => s.rows.length > 0);
}
