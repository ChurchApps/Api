// Checks ids a few at a time and stops after the first batch where any check is true.
// Every id in that batch has finished, so no read is left running.
export async function anyInBatches(ids: string[], size: number, check: (id: string) => Promise<unknown>): Promise<boolean> {
  for (let i = 0; i < ids.length; i += size) {
    const results = await Promise.all(ids.slice(i, i + size).map(check));
    if (results.some(Boolean)) return true;
  }
  return false;
}
