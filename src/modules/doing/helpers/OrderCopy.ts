// Copying an order into an existing plan must never retain the source plan's IDs.
// Only map unambiguous names. Two services called "Worship" need manual review.
export function matchOrderReferences<T extends { id?: string }>(from: T[], to: T[], key: (item: T) => string) {
  const result = new Map<string, string>();
  for (const source of from) {
    const name = key(source);
    if (!source.id || !name || from.filter(item => key(item) === name).length !== 1) continue;
    const matches = to.filter(item => key(item) === name);
    if (matches.length === 1 && matches[0].id) result.set(source.id, matches[0].id);
  }
  return result;
}
