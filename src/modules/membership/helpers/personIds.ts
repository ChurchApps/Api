export function personIdSet(values: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(values)) return ids;
  for (const value of values) {
    if (typeof value !== "string") continue;
    const id = value.trim();
    if (id) ids.add(id);
  }
  return ids;
}
