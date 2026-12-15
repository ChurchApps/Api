// Freeze the seven-day audit at December 15, 18:29:31 UTC.
export const weekCutoff = "2026-12-08 18:29:31";

// December 15, 16:28:01 UTC minus 30 days. Keep the same eligibility window
// on retries. Any activity since this cutoff still disqualifies the church.
export const monthCutoff = "2026-11-15 16:28:01";
export const monthBaseline = 9209;
export const monthLimit = 3350;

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
