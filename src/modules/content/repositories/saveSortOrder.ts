export async function saveSortOrder<T extends { sort?: number }>(items: T[], save: (item: T) => Promise<unknown>, first = 1) {
  const updates: Promise<unknown>[] = [];
  for (const [index, item] of items.entries()) {
    const sort = first + index;
    if (item.sort === sort) continue;
    item.sort = sort;
    updates.push(save(item));
  }
  await Promise.all(updates);
}
