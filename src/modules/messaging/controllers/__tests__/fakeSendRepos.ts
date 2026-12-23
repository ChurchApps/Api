import { mock } from "node:test";
import type { DeliveryLog, ScheduledNotification, SentText } from "../../models/index.js";

// In-memory stand-ins for the tables a group send writes. The real SQL is covered by GroupSendHelper.test.ts.
export function fakeSendRepos(optedOut: string[] = []) {
  const jobs = new Map<string, ScheduledNotification>();
  const logs: DeliveryLog[] = [];
  const of = (contentId: string) => logs.filter((l) => l.contentId === contentId);
  const add = (rows: DeliveryLog[]) => rows.map((r) => { const row = { ...r, id: "r" + logs.length }; logs.push(row); return row; });
  return {
    logs,
    addLogs: add,
    settle: async (id: string, success: boolean, errorMessage?: string) => { Object.assign(logs.find((l) => l.id === id) || {}, { success, errorMessage }); },
    repos: {
      groupSend: {
        create: async (job: ScheduledNotification) => (jobs.has(job.id) ? false : !!jobs.set(job.id, { ...job, status: "preparing", sendAt: new Date() })),
        load: async (_c: string, id: string) => jobs.get(id),
        queue: async (_c: string, id: string) => { jobs.get(id).status = "queued"; },
        claim: async (_c: string, id: string) => { jobs.get(id).status = "sending"; return true; },
        release: async (_c: string, id: string) => { jobs.get(id).status = "queued"; },
        saveMessage: async (_c: string, id: string, message: string) => { jobs.get(id).message = message; },
        finish: async (_c: string, id: string, message: string) => { Object.assign(jobs.get(id), { status: "done", message }); },
        delete: async (_c: string, id: string) => { jobs.delete(id); }
      },
      deliveryLog: {
        createMany: async (rows: DeliveryLog[]) => add(rows),
        claimWaiting: async (_c: string, _t: string, contentId: string, limit: number) => {
          const rows = of(contentId).filter((l) => l.success === null && !l.errorMessage).slice(0, limit);
          rows.forEach((r) => { r.errorMessage = "sending:x"; });
          return rows;
        },
        failInterrupted: async (): Promise<void> => undefined,
        failWaiting: async (_c: string, _t: string, contentId: string, errorMessage: string) => { of(contentId).filter((l) => l.success === null).forEach((l) => Object.assign(l, { success: false, errorMessage })); },
        markAttempt: async (_c: string, id: string, success: boolean, errorMessage?: string) => { Object.assign(logs.find((l) => l.id === id), { success, errorMessage }); },
        loadByContent: async (_c: string, _t: string, contentId: string) => of(contentId),
        countOutcomes: async (_c: string, _t: string, contentId: string, optedOutMessage: string) => {
          const rows = of(contentId);
          const out = rows.filter((l) => l.errorMessage === optedOutMessage).length;
          const sent = rows.filter((l) => l.success).length;
          const waiting = rows.filter((l) => l.success === null).length;
          return { sent, waiting, optedOut: out, failed: rows.length - sent - waiting - out };
        }
      },
      sentText: { save: mock.fn(async (m: SentText) => ({ ...m, id: m.id || "st1" })) },
      notificationPreferenceOverride: { loadOptedOutPersonIds: async () => new Set(optedOut) }
    }
  };
}
