const assert = require("node:assert/strict");
const retainedBackups = new Set([
  "doing.backup_actions",
  "doing.backup_automations",
  "doing.backup_conditions",
  "doing.backup_conjunctions",
  "doing.backup_tasks",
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
const liveNotes = "doing.notes";
const key = (t) => t.module + "." + t.name;

// A new canary has no legacy records. Existing tenants require a live notes check.
function project(definitions, expected) {
  const active = new Set(expected.map(key));
  const result = definitions.filter((t) => {
    if (active.has(key(t))) return true;
    assert(retainedBackups.has(key(t)) || key(t) === liveNotes, "Unreviewed production table");
    return false;
  });
  assert.deepEqual(result.map(key).sort(), expected.map(key).sort());
  return result;
}
function projectIronwood(definitions, expected) {
  assert(expected.every((t) => !retainedBackups.has(key(t)) && key(t) !== liveNotes), "Invalid Ironwood layout");
  const tables = project(definitions, expected);
  const notes = definitions.find((t) => key(t) === liveNotes);
  return { tables, notes };
}
module.exports = { project, projectIronwood };
