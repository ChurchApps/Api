// Populate route hints for a local synthetic seed while it is offline.
import assert from "node:assert/strict";
import lifecycle from "./lifecycle.cjs";

// Only rebuild from an offline, verified file while writes are fenced.
// Any duplicate key aborts the surrounding transaction, including the deletion.
export async function indexOwnedRoutes(db, church, snapshot) {
  assert.match(church, /^[a-zA-Z0-9_-]{11}$/);
  const version = lifecycle.physicalVersion(snapshot);
  const roleMembers = lifecycle.physical("membership", "roleMembers", version);
  await db.execute("DELETE FROM demoOwnedRoutes WHERE churchId=?", [church]);
  // This index is a discovery hint only. Authorization reads the SQLite grants.
  for (const row of snapshot
    .prepare(`SELECT DISTINCT userId FROM "${roleMembers}" WHERE churchId=? AND userId IS NOT NULL AND userId<>''`)
    .iterate(church)) {
    const [users] = await db.execute("SELECT id FROM users WHERE id=?", [row.userId]);
    if (!users.length) continue; // Deleted accounts have no login to route.
    const [{ id }] = users;
    await db.execute("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES ('roleUser',?,?,?)", [
      church + "/" + id,
      church,
      id,
    ]);
  }
  for (const [kind, module, table, column] of [
    ["site", "membership", "sites", "subDomain"],
    ["domain", "membership", "domains", "domainName"],
    ["apiKey", "membership", "apiKeys", "prefix"],
    ["device", "messaging", "devices", "deviceId"],
    ["pairing", "messaging", "devices", "pairingCode"],
  ]) {
    const name = lifecycle.physical(module, table, version);
    const query =
      `SELECT id,churchId,${column} AS value FROM "${name}"` +
      (table === "devices" ? " WHERE secret IS NOT NULL" : "");
    for (const row of snapshot.prepare(query).iterate()) {
      assert.equal(row.churchId, church);
      const key = row.value?.trim().toLowerCase();
      if (!key) continue;
      await db.execute("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES (?,?,?,?)", [
        kind,
        key,
        church,
        row.id,
      ]);
    }
  }
}
