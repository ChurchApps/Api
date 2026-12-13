// Only for a NEW canary with no legacy records. Never use this exclusion
// list as evidence that existing churches have no data in those tables.
const assert = require("node:assert/strict");
const excluded = new Set([
  "doing.backup_actions",
  "doing.backup_automations",
  "doing.backup_conditions",
  "doing.backup_conjunctions",
  "doing.backup_tasks",
  "doing.notes",
  "giving.customers_backup_20260125",
  "giving.donationsBackup",
  "giving.donationsBackup2",
  "giving.eventLogsBackup",
  "giving.fundDonationsBackup",
  "giving.fundDonationsBackup2",
  "giving.fundDonations_broken",
  "giving.gateways_backup_20260125",
  "giving.subscriptions_backup_20260125",
  "content.arrangements_20260626",
  "content.arrangements_backup",
  "content.elementsBackup",
  "content.links_backup",
  "content.songs_20260626",
  "content.songs_20260806",
  "content.songs_backup",
]);
function project(definitions, expected) {
  const key = (t) => t.module + "." + t.name;
  const active = new Set(expected.map(key));
  const result = definitions.filter((t) => {
    if (active.has(key(t))) return true;
    assert(excluded.has(key(t)), "Unreviewed production table");
    return false;
  });
  assert.deepEqual(result.map(key).sort(), expected.map(key).sort());
  return result;
}
module.exports = { project };
