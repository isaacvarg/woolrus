/** Matches a floor URL inside any zone's area: `inZone("/queue/pending")` → `/z/<id>/queue/pending`. */
export function inZone(path: string): RegExp {
  const literal = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`/z/[0-9a-f-]{36}${literal}$`);
}
