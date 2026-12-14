// Reproduce the old public aggregate for the approved church only. No member rows,
// group IDs, names, or counts from outside the file are returned to the runner.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const church = "Hchi650pfrH";
const original = "3e8cdc258badd412794541f41d6428901881402d6064b8f5c99d7d6877ffa8c5";
function canonical(value) {
  if (Array.isArray(value))
    return value.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}
const matches = (items) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(items)))
    .digest("hex") === original;
exports.compareGroups = async function (db) {
  const response = await fetch("https://api.churchapps.org/membership/groups/public/" + church + "/list", {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  assert(response.ok);
  const items = await response.json();
  assert(Array.isArray(items) && items.length > 0 && items.length <= 200);
  const ids = items.map((row) => row.id);
  assert(
    items.every(
      (row) =>
        row.churchId === church &&
        /^[a-zA-Z0-9_-]{1,11}$/.test(row.id) &&
        row.confidential !== true &&
        Number.isSafeInteger(row.memberCount),
    ),
  );
  if (matches(items)) return { unchanged: true };
  // The former API joined by group ID alone. The migrated Ironwood links have
  // already been removed, so any residual matches were not in this church's file.
  const [counts] = await db.query(
    "SELECT groupId,COUNT(*) n,SUM(churchId IS NULL OR churchId='') unassigned FROM groupMembers WHERE groupId IN (?) GROUP BY groupId",
    [ids],
  );
  const old = items.map((row) => {
    const prior = counts.find((c) => c.groupId.toLowerCase() === row.id.toLowerCase());
    return { ...row, memberCount: row.memberCount + Number(prior?.n ?? 0) };
  });
  return {
    unchanged: false,
    priorCountExplainsDifference: matches(old),
    legacyLinksWithoutChurch: counts.some((c) => Number(c.unassigned) > 0),
    otherOwnerMatches: counts.some((c) => Number(c.n) > Number(c.unassigned)),
  };
};
