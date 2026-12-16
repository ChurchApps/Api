import { directoryTables } from "./directoryTables.js";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { ChurchStore } from "./ChurchStore.js";

// This is storage residency only. churches.archivedDate is the application's
// separate soft-delete flag and is never changed by the storage lifecycle.
interface ColdRow { churchId: string; entityId: string }
const generation = /^[a-f0-9-]{36}$/;
const checksum = /^[a-f0-9]{64}$/;

export async function reactivateChurch(store: ChurchStore, churchId: string) {
  if (!store?.sqliteDirectory || !churchId || churchId === "0") return;
  const db = store.directory();
  const { rows } = await sql<ColdRow>`
    SELECT churchId,entityId FROM ${directoryTables.routes} WHERE kind='cold' AND routeKey=${churchId}`.execute(db);
  if (!rows.length) return;
  const row = rows[0];
  const [token, digest] = row.entityId.split("/");
  if (row.churchId !== churchId || !generation.test(token) || (digest !== undefined && !checksum.test(digest))) throw Error("Invalid church archive record");
  // Worker promotion is idempotent. Never clear the directory fence until
  // the file has passed integrity, identity and schema checks on its owner.
  await store.call({ op: "reactivate", church: churchId, token, digest });
  await sql`DELETE FROM ${directoryTables.routes} WHERE routeKey=${churchId} AND churchId=${churchId}
    AND kind IN ('cold','inactive')`.execute(db);
}

// Use the same two login signals as the original migration inventory.
// Missing or invalid dates fail closed. Also retain any church with a
// write since migration or known work, payment or integration dependencies.
export const eligibleForArchive = sql`
  s.engine='sqlite2' AND c.archivedDate IS NULL
  AND s.churchId NOT IN ('Hchi650pfrH','2ZSd14aDYE4','0')
  AND datetime(c.registrationDate)<datetime('now','-180 days')
  AND EXISTS (SELECT 1 FROM ${directoryTables.routes} i WHERE i.kind='inactive' AND i.routeKey=s.churchId)
  AND s.churchId NOT IN (SELECT churchId FROM accessLogs WHERE churchId IS NOT NULL AND
    (datetime(loginTime) IS NULL OR datetime(loginTime)>=datetime('now','-180 days')))
  AND s.churchId NOT IN (SELECT churchId FROM userChurches WHERE churchId IS NOT NULL AND
    (datetime(lastAccessed) IS NULL OR datetime(lastAccessed)>=datetime('now','-180 days')))
  AND NOT EXISTS (SELECT 1 FROM ${directoryTables.routes} r WHERE r.kind='scan'
    AND r.routeKey IN (s.churchId||'/gateway',s.churchId||'/owned',s.churchId||'/scheduledNotifications',
      s.churchId||'/automationRetries',s.churchId||'/scheduledRules',s.churchId||'/scanReminders',
      s.churchId||'/advanceRecurringServices',s.churchId||'/dunningEmails',s.churchId||'/workflowSnoozed',
      s.churchId||'/individualEmails',s.churchId||'/approvalDigests',s.churchId||'/remindGroupAttendance'))
  AND s.churchId NOT IN (SELECT churchId FROM ${directoryTables.routes} WHERE kind IN ('apiKey','site','domain','device','webpush'))
  AND s.churchId NOT IN (SELECT churchId FROM ${directoryTables.publicOwners} WHERE churchId IS NOT NULL AND kind='form')`;

export async function archiveIdleChurches(store: ChurchStore, remaining: () => number) {
  if (!store?.sqliteDirectory) return;
  const db = store.directory();
  // Explicit opt-in after the worker and its dedicated S3 access are verified.
  const policy = await sql<{ entityId: string }>`SELECT entityId FROM ${directoryTables.routes}
    WHERE kind='storagePolicy' AND routeKey='archive180' AND churchId='0'`.execute(db);
  const limit = Number(policy.rows[0]?.entityId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || remaining() < 30000) return;
  const { rows } = await sql<ColdRow>`
    SELECT s.churchId,a.entityId FROM ${directoryTables.assignments} s JOIN churches c ON c.id=s.churchId
    LEFT JOIN ${directoryTables.routes} a ON a.kind='cold' AND a.routeKey=s.churchId
    WHERE (a.entityId IS NULL AND ${eligibleForArchive}) OR (length(a.entityId)=36 AND s.engine='sqlite2')
    ORDER BY a.entityId IS NULL, s.churchId LIMIT ${limit}`.execute(db);
  let failures = 0;
  for (const { churchId, entityId } of rows) {
    if (remaining() < 20000) break;
    const token = entityId || randomUUID();
    if (!generation.test(token)) throw Error("Invalid archive generation");
    try {
      if (!entityId) {
        const claim = await sql`INSERT OR IGNORE INTO ${directoryTables.routes}(kind,routeKey,churchId,entityId)
          SELECT 'cold',s.churchId,s.churchId,${token} FROM ${directoryTables.assignments} s JOIN churches c ON c.id=s.churchId
          WHERE s.churchId=${churchId} AND ${eligibleForArchive}`.execute(db);
        if (claim.numAffectedRows !== 1n) continue;
      } else {
        const current = await sql`SELECT 1 FROM ${directoryTables.assignments} s JOIN churches c ON c.id=s.churchId
          WHERE s.churchId=${churchId} AND ${eligibleForArchive}`.execute(db);
        if (!current.rows.length) {
          await reactivateChurch(store, churchId);
          continue;
        }
      }
      const { digest } = await store.call({ op: "archive", church: churchId, token });
      if (!checksum.test(digest || "")) throw Error("Invalid archive receipt");
      await sql`UPDATE ${directoryTables.routes} SET entityId=${token + "/" + digest}
        WHERE kind='cold' AND routeKey=${churchId} AND entityId=${token}`.execute(db);
    } catch {
      // A lost response can mean the sole local file was already evicted.
      // Retry this exact generation next tick. Never guess it is still hot.
      failures++;
    }
  }
  if (failures) throw Error("Church archive operations awaiting retry: " + failures);
}
