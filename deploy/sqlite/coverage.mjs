// Compare exact IDs on the private runner. No S3 object reads, identifiers,
// timestamps, raw directory rows or keys are returned to the caller.
export function coverage(churches, listings, prefix) {
  if (!["demo", "production"].includes(prefix) || !churches.length) throw Error("Invalid inventory scope");
  const slots = {};
  for (const name of ["churches", "weekly", "biweekly", "archive"]) {
    const path = prefix + "/" + name + "/";
    const page = listings[name];
    if (!page || page.IsTruncated || page.NextToken || page.NextContinuationToken)
      throw Error("Incomplete backup listing");
    const ids = new Set();
    for (const item of page.Contents ?? []) {
      if (!(item.Size > 0) || !item.ChecksumAlgorithm?.includes("SHA256") ||
          !item.Key?.startsWith(path) || !item.Key.endsWith(".sqlite")) continue;
      const id = item.Key.slice(path.length, -7);
      if (id && !id.includes("/")) ids.add(id);
    }
    slots[name] = ids;
  }
  const known = new Set();
  let missingCurrent = 0, missingWeekly = 0, missingBiweekly = 0, missingArchive = 0, missingAll = 0, archived = 0;
  for (const { id, cold } of churches) {
    if (typeof id !== "string" || !id || known.has(id) || ![0,1].includes(cold))
      throw Error("Invalid directory inventory");
    known.add(id);
    const current = slots.churches.has(id);
    const weekly = slots.weekly.has(id);
    const archive = cold && slots.archive.has(id);
    if (cold) archived++;
    if (!current) missingCurrent++;
    if (!weekly) missingWeekly++;
    // Informational. A church has no two-week copy before its first rotation.
    if (!slots.biweekly.has(id)) missingBiweekly++;
    if (cold && !archive) missingArchive++;
    if (!current && !weekly && !archive) missingAll++;
  }
  const extras = [...slots.churches].filter(id => !known.has(id));
  // A prefix match is evidence only. It must never authorize deleting a file.
  const testPattern = /^(?:ARC[A-Za-z0-9_-]{8}|IDX16[A-Za-z0-9_-]{6})$/;
  return { registered: known.size, archived, missingCurrent, missingWeekly, missingBiweekly, missingArchive, missingAll,
    extraCurrent: extras.length, extraMatchingDrill: extras.filter(id => testPattern.test(id)).length,
    extraPilot: extras.filter(id => id === "2ZSd14aDYE4").length,
    extraWeekly: [...slots.weekly].filter(id => !known.has(id)).length,
    extraBiweekly: [...slots.biweekly].filter(id => !known.has(id)).length };
}
