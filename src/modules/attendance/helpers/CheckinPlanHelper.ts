import type { Visit, VisitSession } from "../models/index.js";

export interface CheckinPlan {
  // One visit per person as it will stand, for the capacity and ratio gates.
  wanted: Visit[];
  // personId|sessionId of every session someone is in right now.
  held: Set<string>;
  // Visits to create (no id) or update in place, each with the sessions to link to it.
  saves: { visit: Visit; added: VisitSession[] }[];
  deleteVisitIds: string[];
  deleteVisitSessionIds: string[];
}

export class CheckinPlanHelper {
  // Compares a posted check-in with the household's visits already saved for the day. Picked-up visits are
  // never touched. `submitted` sessions carry today's sessionId; `carried` holds the ones that were posted
  // with that id already. Clients re-post what GET /checkin gave them, ids included, and a room picked on
  // the screen has no sessionId, so a carried session the person was picked up from is only an echo, while
  // the same session without its id is a new check-in.
  static plan(existing: Visit[], submitted: Visit[], carried: Set<VisitSession>): CheckinPlan {
    const key = (v: Visit, vs: VisitSession) => v.personId + "|" + vs.sessionId;
    const sessionKeys = (visits: Visit[]) => new Set(visits.flatMap((v) => v.visitSessions.map((vs) => key(v, vs))));
    const open = existing.filter((v) => !v.checkoutTime);
    const done = existing.filter((v) => v.checkoutTime);
    const held = sessionKeys(open);
    const pickedUp = sessionKeys(done);

    const wanted: Visit[] = [];
    submitted.forEach((sv) => {
      let visit = wanted.find((w) => w.personId === sv.personId);
      if (!visit) wanted.push(visit = { ...sv, visitSessions: [] });
      sv.visitSessions.forEach((vs) => {
        const isEcho = carried.has(vs) && pickedUp.has(key(sv, vs)) && !held.has(key(sv, vs));
        if (!isEcho && !visit.visitSessions.some((w) => w.sessionId === vs.sessionId)) visit.visitSessions.push(vs);
      });
    });

    const result: CheckinPlan = { wanted, held, saves: [], deleteVisitIds: [], deleteVisitSessionIds: [] };
    const remove = (v: Visit) => {
      result.deleteVisitIds.push(v.id);
      v.visitSessions.forEach((vs) => result.deleteVisitSessionIds.push(vs.id));
    };
    open.filter((v) => !wanted.some((w) => w.personId === v.personId)).forEach(remove);

    wanted.forEach((w) => {
      const isWanted = (vs: VisitSession) => w.visitSessions.some((s) => s.sessionId === vs.sessionId);
      const mine = open.filter((v) => v.personId === w.personId);
      const target = mine.find((v) => v.visitSessions.some(isWanted)) ?? mine[0];
      if (!target) {
        const onlyPickedUp = w.visitSessions.length === 0 && done.some((v) => v.personId === w.personId);
        if (!onlyPickedUp) result.saves.push({ visit: w, added: w.visitSessions });
        return;
      }

      w.checkinType = w.checkinType ?? target.checkinType;
      const kept = new Set<string>();
      [target, ...mine.filter((v) => v !== target)].forEach((v) => {
        const keep = v.visitSessions.filter((vs) => isWanted(vs) && !kept.has(vs.sessionId) && !!kept.add(vs.sessionId));
        if (v !== target && keep.length === 0) return remove(v);
        v.visitSessions.filter((vs) => !keep.includes(vs)).forEach((vs) => result.deleteVisitSessionIds.push(vs.id));
        const keepsCode = submitted.some((sv) => sv.personId === v.personId && sv.securityCode === v.securityCode);
        result.saves.push({
          visit: { ...v, churchId: w.churchId, checkinType: w.checkinType, securityCode: keepsCode ? v.securityCode : w.securityCode, checkedInById: v.checkedInById || w.checkedInById },
          added: []
        });
      });
      result.saves.find((s) => s.visit.id === target.id).added = w.visitSessions.filter((vs) => !kept.has(vs.sessionId));
    });
    return result;
  }
}
