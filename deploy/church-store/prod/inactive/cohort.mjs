// Freeze the seven-day audit at December 15, 18:29:31 UTC.
export const weekCutoff = "2026-12-08 18:29:31";

// The baseline counts completed migrations only. Each limit comes from
// the corresponding read-only audit and also applies on a retry.
export const cohorts = {
  month: { cutoff: "2026-11-15 16:28:01", baseline: 9209, limit: 3350 },
  week: { cutoff: weekCutoff, baseline: 12559, limit: 863 },
};

// Keep a large church out of a batch of small churches. The estimates only
// control scheduling. The transfer validates every table again before commit.
export function batches(ids, sizes, pilot) {
  const groups = [];
  let current = [],
    rows = 0;
  for (const id of ids) {
    const n = sizes?.[id] ?? 0;
    if (current.length && (current.length >= (pilot && !groups.length ? 5 : 100) || rows + n > 55000)) {
      groups.push(current);
      current = [];
      rows = 0;
    }
    current.push(id);
    rows += n;
  }
  if (current.length) groups.push(current);
  return groups;
}
