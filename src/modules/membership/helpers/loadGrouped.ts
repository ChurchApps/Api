const batchSize = 500;

export async function loadGrouped<T>(ids: string[], load: (batch: string[]) => Promise<T[]>, key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += batchSize) {
    const rows = await load(unique.slice(start, start + batchSize));
    for (const row of rows) {
      const id = key(row);
      const group = groups.get(id);
      if (group) group.push(row);
      else groups.set(id, [row]);
    }
  }
  return groups;
}
