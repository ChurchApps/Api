import { randomUUID } from "node:crypto";
import { sql, type RawBuilder } from "kysely";
import { KyselyPool } from "../KyselyPool.js";
import { withoutChurchAccess } from "./churchAccess.js";
import { demoStore } from "./ChurchStore.js";
import { directoryTables } from "./directoryTables.js";
import { productionDirectorySqliteEnabled } from "./productionChurchStorage.js";
import { passFinished, type ScanRun } from "./tenantJobs.js";

// Nearly every church has nothing for a given nightly job, and opening a church's file is the slow
// part. One visit per church asks for all the jobs at once and records the empty answers as the
// directory's emptyScan hints, so each scan opens only the churches that hold work for it. A write
// to a job's table (emptyScanTables) drops the hint. Hints also expire, spread over a few nights.
const hintMinSeconds = 36 * 60 * 60;
const hintMaxSeconds = 108 * 60 * 60;
// Rows this many days short of their retention can come due while a hint lasts.
const hintDays = 5;
const batchSize = 50;
const indexConcurrency = 6;

type Probe = { module: string; work: RawBuilder<unknown> } | { hasWork: () => Promise<boolean> };

// True when the church holds anything the scan could act on before the hint expires, not only today.
const probes: Record<string, Probe> = {
  expandReminders: { module: "messaging", work: sql`select 1 from reminderDefinitions where enabled=1` },
  // Mirrors NotificationRepo.loadUndelivered.
  dailyEmails: { module: "messaging", work: sql`select 1 from notifications where isNew=1 and (deliveryMethod is null or deliveryMethod in ('','push','socket','email'))` },
  remindGroupAttendance: { module: "membership", work: sql`select 1 from ${sql.table("groups")} where attendanceReminders=1` },
  refreshAutoLists: { module: "membership", work: sql`select 1 from lists where autoRefresh=1` },
  gradePromotions: { module: "membership", work: sql`select 1 from settings where keyName='gradePromotionDate'` },
  purgeAuditLogs: {
    hasWork: async () => {
      const { AuditLogRepo } = await import("../../../modules/membership/repositories/AuditLogRepo.js");
      return new AuditLogRepo().hasRowsToClean(365 - hintDays);
    }
  },
  purgeAutomationExecutions: { module: "doing", work: sql`select 1 from automationExecutions where status in ('success','failed') and dateCreated < DATE_SUB(NOW(), INTERVAL ${90 - hintDays} DAY)` },
  advanceRecurringServices: { module: "content", work: sql`select 1 from streamingServices where recurring=1` },
  // Follow-ups go out on days 3 and 7 after the gift.
  dunningEmails: { module: "giving", work: sql`select 1 from donations where status='failed' and donationDate >= DATE_SUB(NOW(), INTERVAL 14 DAY)` },
  workflowOverdue: { module: "doing", work: sql`select 1 from tasks where workflowId is not null and status='Open' and dueDate is not null` }
};

// workflowOverdue has a timer of its own.
export const nightlyScans = Object.keys(probes).filter((scan) => scan !== "workflowOverdue");

/** The scans that have nothing to do in the current church. */
async function emptyScans(scans: string[]): Promise<string[]> {
  const empty: string[] = [];
  const byModule = new Map<string, { scan: string; work: RawBuilder<unknown> }[]>();
  for (const scan of scans) {
    const probe = probes[scan];
    if ("hasWork" in probe) {
      if (!await probe.hasWork()) empty.push(scan);
    } else byModule.set(probe.module, [...(byModule.get(probe.module) ?? []), { scan, work: probe.work }]);
  }
  for (const [module, items] of byModule) {
    const columns = items.map(({ scan, work }) => sql`exists(${work}) as ${sql.ref(scan)}`);
    const { rows } = await sql<Record<string, number>>`select ${sql.join(columns)}`.execute(KyselyPool.getDb(module));
    // Only an explicit "no" may hide a church from a scan.
    empty.push(...items.filter(({ scan }) => rows[0] && Number(rows[0][scan]) === 0).map(({ scan }) => scan));
  }
  return empty;
}

/**
 * Records which nightly scans can leave out which churches. Churches it does not reach by the
 * deadline, or cannot read, keep no hint, so the scans still visit them.
 */
export async function indexNightlyWork(scans: string[], deadline: number, run?: ScanRun): Promise<{ checked: number; left: number; failed: number } | undefined> {
  if (!productionDirectorySqliteEnabled()) return undefined;
  return withoutChurchAccess(async () => {
    const store = demoStore();
    const directory = store.directory("membership");
    const wanted = new Map<string, string[]>();
    for (const scan of scans) {
      if (await passFinished(scan, run)) continue;
      for (const church of await store.sqliteChurches(true, false, scan)) wanted.set(church, [...(wanted.get(church) ?? []), scan]);
    }
    const churches = [...wanted.keys()];
    let checked = 0;
    let failed = 0;
    while (checked < churches.length && Date.now() < deadline) {
      const batch = churches.slice(checked, checked + batchSize);
      // Publish the hints first in a form that reads as expired, and make them valid only if they are
      // still there after the check. A write in between deletes its hint, so it cannot be hidden.
      const token = "0:" + randomUUID();
      const drafts = batch.flatMap((church) => wanted.get(church).map((scan) => ({ key: `${church}/${scan}`, church })));
      await sql`insert into ${directoryTables.routes}(kind,routeKey,churchId,entityId)
        select 'emptyScan', json_extract(value,'$.key'), json_extract(value,'$.church'), ${token} from json_each(${JSON.stringify(drafts)}) where true
        on conflict(kind,routeKey) do update set churchId=excluded.churchId, entityId=excluded.entityId`.execute(directory);
      const empty: string[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: indexConcurrency }, async () => {
        while (next < batch.length) {
          const church = batch[next++];
          try {
            const scansWithoutWork = await store.run(church, () => emptyScans(wanted.get(church)));
            empty.push(...scansWithoutWork.map((scan) => `${church}/${scan}`));
          } catch {
            failed++; // The scans visit it and report the error.
          }
        }
      }));
      const expires = Math.floor(Date.now() / 1000 + hintMinSeconds + Math.random() * (hintMaxSeconds - hintMinSeconds));
      await sql`update ${directoryTables.routes} set entityId=${String(expires)} where kind='emptyScan' and entityId=${token}
        and routeKey in (select value from json_each(${JSON.stringify(empty)}))`.execute(directory);
      await sql`delete from ${directoryTables.routes} where kind='emptyScan' and entityId=${token}`.execute(directory);
      checked += batch.length;
    }
    return { checked, left: churches.length - checked, failed };
  });
}
