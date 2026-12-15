import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const sha = (text) => createHash("sha256").update(text).digest("hex");
// One approved (retained owner, retiring owner, original hostname) tuple.
// No operator-supplied names, IDs or destinations.
export const approvedPair = "b5d87f8690d2b9bad9282b26500c489dd2893110767e7e8beab6151e0118cc57";
export function pair(ids, domain, expected) {
  const [owner, retiring] = [...ids].sort();
  assert(ids.length === 2 && owner !== retiring && sha(JSON.stringify([owner, retiring, domain])) === expected);
  return { owner, retiring, domain, replacement: "www.retired-" + sha(retiring).slice(0, 12) + ".invalid" };
}

// Called from the existing eligibility and placement transaction.
export async function resolvePair(db, ids, expected) {
  const [rows] = await db.query("SELECT id,churchId,domainName FROM domains WHERE churchId IN (?) FOR UPDATE", [ids]);
  assert.equal(rows.length, 2);
  const ownerRow = rows.find((r) => r.churchId === [...ids].sort()[0]);
  const { owner, retiring, domain, replacement } = pair(ids, ownerRow.domainName.trim().toLowerCase(), expected);
  const duplicate = rows.find((r) => r.churchId === retiring);
  assert(duplicate && duplicate.domainName.trim().toLowerCase() === domain);
  const hosts = [domain, replacement, replacement.substring(4)];
  const [routes] = await db.query("SELECT 1 FROM demoOwnedRoutes WHERE kind='domain' AND routeKey IN (?) FOR UPDATE", [
    hosts,
  ]);
  assert.equal(routes.length, 0);
  const claims = async () => {
    const [claims] = await db.query(
      "SELECT churchId, LOWER(TRIM(domainName)) AS host FROM domains WHERE domainName IN (?) OR LOWER(TRIM(domainName)) IN (?) FOR UPDATE",
      [hosts, hosts]
    );
    return claims.map((c) => [c.churchId, c.host]).sort();
  };
  assert.deepEqual(await claims(), [
    [owner, domain],
    [retiring, domain],
  ]);
  const [result] = await db.query(
    "UPDATE domains SET domainName=? WHERE id=? AND CAST(churchId AS BINARY)=CAST(? AS BINARY) AND CAST(domainName AS BINARY)=CAST(? AS BINARY)",
    [replacement, duplicate.id, retiring, duplicate.domainName]
  );
  assert(result.affectedRows === 1 && !result.warningStatus);
  assert.deepEqual(await claims(), [
    [owner, domain],
    [retiring, replacement],
  ]);
}
