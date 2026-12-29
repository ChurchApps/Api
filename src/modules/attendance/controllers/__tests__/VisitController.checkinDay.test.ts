// Check-in against the real repositories and a SQLite church file, through the relay's dialect (types, transactions).
import "reflect-metadata";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { Kysely } from "kysely";
import type { Session, Visit } from "../../models/index.js";
import type { AttendanceDatabase } from "../../db/DatabaseTypes.js";
import type { Request as StoreRequest } from "../../../../shared/infrastructure/demo/ChurchStore.js";

mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: () => db } } });
const { ChurchStore } = await import("../../../../shared/infrastructure/demo/ChurchStore.js");
const { DemoDialect } = await import("../../../../shared/infrastructure/demo/DemoDialect.js");

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", checkin: "c", view: "v" } } } });
let openTx: string | undefined;
const emit = mock.fn(async (_church: string, _event: string, _payload: Visit) => { assert.equal(openTx, undefined, "webhooks wait for the commit"); });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit } } });

const church = "CHU00000001";
let churchRow: { timeZone?: string; country?: string } = {};
let campusZones: Record<string, string> = {};
let capacity: number | undefined;
const gateway = {
  loadChurch: async () => churchRow,
  loadCampusTimeZones: async () => campusZones,
  loadCampusTimeZone: async () => Object.values(campusZones)[0] ?? null,
  loadPeople: async (_c: string, ids: string[]) => ids.map((id) => ({ id, displayName: id })),
  loadGroupsForCheckin: async (_c: string, ids: string[]) => ids.map((id) => ({ id, name: id, capacity, checkinClosed: false })),
  loadSetting: async (): Promise<string | null> => null,
  loadNotAuthorizedPickups: async () => [] as { name: string }[]
};
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });

const { VisitController } = await import("../VisitController.js");
const { VisitRepo } = await import("../../repositories/VisitRepo.js");
const { VisitSessionRepo } = await import("../../repositories/VisitSessionRepo.js");
const { SessionRepo } = await import("../../repositories/SessionRepo.js");
const { ServiceRepo } = await import("../../repositories/ServiceRepo.js");
const { ServiceTimeRepo } = await import("../../repositories/ServiceTimeRepo.js");

let file: DatabaseSync;
let failOn: RegExp | undefined;
async function relay(input: StoreRequest) {
  const ok = { ok: true, church: input.church };
  if (input.op === "begin") {
    file.exec("BEGIN IMMEDIATE");
    return { ...ok, id: (openTx = "tx") };
  }
  if (input.op === "commit" || input.op === "rollback") {
    file.exec(input.op);
    openTx = undefined;
    return ok;
  }
  // A second connection would wait for the church's write lock and never get it.
  assert.equal(input.tx, openTx, "query outside the open transaction: " + input.sql);
  if (failOn?.test(input.sql)) return { ok: false, church: input.church };
  const statement = file.prepare(input.sql);
  const columns = statement.columns();
  const args = input.args as SQLInputValue[];
  if (columns.length === 0) return { ...ok, changes: Number(statement.run(...args).changes) };
  return { ...ok, rows: statement.all(...args), types: Object.fromEntries(columns.filter((c) => c.type).map((c) => [c.name, c.type.toLowerCase()])) };
}
const store = new ChurchStore(() => { throw new Error("No directory reads"); }, relay);
const db: Kysely<AttendanceDatabase> = new Kysely<AttendanceDatabase>({ dialect: new DemoDialect({ pool: {} } as unknown as ConstructorParameters<typeof DemoDialect>[0], store, "attendance") });

const res = {} as express.Response;
const controller = Object.assign(new VisitController(), {
  repos: { visit: new VisitRepo(), visitSession: new VisitSessionRepo(), session: new SessionRepo(), service: new ServiceRepo(), serviceTime: new ServiceTimeRepo() },
  actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => store.runOwned(church, () => action({ churchId: church, id: "kiosk", checkAccess: () => true })),
  json: (obj: unknown, status: number) => ({ obj, status })
});

// What a client holds after the response went over the wire.
const wire = <T>(value: unknown) => JSON.parse(JSON.stringify(value)) as T;
const asReq = (r: unknown) => r as express.Request;
const family = "ann,ben";
const lookup = async (serviceId = "sunday") => wire<Visit[]>(await controller.getCheckin(asReq({ query: { serviceId, peopleIds: family } }), res));
const post = async (visits: Visit[], serviceId = "sunday") =>
  wire<{ securityCode?: string; streaks?: Record<string, number>; status?: number }>(await controller.postCheckin(asReq({ query: { serviceId, peopleIds: family }, body: wire(visits) }), res));
const byCode = async (code: string) => wire<Visit[]>(await controller.getByCode(code, asReq({}), res));
const active = async () => wire<Visit[]>(await controller.getActive(asReq({ query: { peopleIds: family } }), res));
const pickUp = (visitIds: string[], checkedOutBy = "Dad") => controller.checkout(asReq({ body: { visitIds, checkedOutBy } }), res);

// Picks a room the way B1Checkin and B1App do: the service time's old choice goes, a session without ids comes in.
function pick(visits: Visit[], personId: string, serviceTimeId: string, groupId: string, serviceId = "sunday") {
  let visit = visits.findLast((v) => v.personId === personId);
  if (!visit) visits.push(visit = { personId, serviceId, visitSessions: [] });
  visit.visitSessions = visit.visitSessions.filter((vs) => vs.session.serviceTimeId !== serviceTimeId);
  if (groupId) visit.visitSessions.push({ session: { serviceTimeId, groupId } });
  return visits;
}
const setNow = (iso: string) => mock.timers.setTime(new Date(iso).getTime());
type Row = Record<string, string | null>;
const rows = (text: string) => file.prepare(text).all().map((r) => ({ ...r })) as Row[];
const visitRows = (personId: string) => rows(`SELECT * FROM visits WHERE personId='${personId}' ORDER BY checkinTime, id`);
const rooms = (personId: string) => rows(`SELECT s.groupId FROM visits v JOIN visitSessions vs ON vs.visitId=v.id JOIN sessions s ON s.id=vs.sessionId WHERE v.personId='${personId}' ORDER BY v.checkinTime, s.groupId`).map((r) => r.groupId);

const serverZone = process.env.TZ;
beforeEach(() => {
  file = new DatabaseSync(":memory:");
  const layout = JSON.parse(readFileSync("tools/shared-trial/tenants-v1.json", "utf8")) as { module: string; name: string; columns: { name: string; kind: string }[] }[];
  layout.filter((t) => t.module === "attendance").forEach((t) =>
    file.exec(`CREATE TABLE ${t.name} (${t.columns.map((c) => c.name + " " + (["date", "datetime", "bit"].includes(c.kind) ? c.kind : "TEXT")).join(", ")})`));
  file.exec(`INSERT INTO services(id, churchId, campusId, removed) VALUES ('sunday','${church}','central',0),('west','${church}','pacific',0);
    INSERT INTO serviceTimes(id, churchId, serviceId, removed) VALUES ('st1','${church}','sunday',0),('st2','${church}','sunday',0),('stW','${church}','west',0)`);
  churchRow = { timeZone: "America/Chicago" };
  campusZones = {};
  capacity = undefined;
  failOn = undefined;
  openTx = undefined;
  emit.mock.resetCalls();
  process.env.TZ = "UTC";
  // Sunday 5:50 PM Central, ten minutes before the UTC date changes.
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-04T23:50:00Z") });
});
afterEach(() => {
  mock.timers.reset();
  file.close();
  if (serverZone === undefined) delete process.env.TZ;
  else process.env.TZ = serverZone;
});

describe("check-in's today is the church's date", () => {
  for (const zone of ["UTC", "America/Chicago", "Asia/Tokyo", "Pacific/Auckland"]) {
    it("carries a 5:50 PM check-in through a 7:30 PM pickup with the server in " + zone, async () => {
      process.env.TZ = zone;
      const { securityCode, streaks } = await post(pick([], "ann", "st1", "nursery"));
      assert.equal(streaks.ann, 1);
      assert.equal(visitRows("ann")[0].visitDate, "2026-01-04");

      setNow("2026-01-05T01:30:00Z"); // 7:30 PM Central
      const [found] = await byCode(securityCode);
      assert.equal(found.personId, "ann");
      assert.equal((await active()).length, 1);

      // The family is still "checked in today" to the clients' rule: visitDate began within the last 24 hours.
      const [seen] = await lookup();
      const elapsed = Date.now() - new Date(seen.visitDate).getTime();
      assert.ok(elapsed >= 0 && elapsed < 24 * 60 * 60 * 1000);
      assert.equal(seen.securityCode, securityCode);

      // A late arrival joins the same session, under the same code, and nobody is duplicated.
      const late = await post(pick([seen], "ben", "st1", "nursery"));
      assert.equal(late.securityCode, securityCode);
      assert.equal(late.streaks.ben, 1);
      assert.deepEqual(rows("SELECT sessionDate FROM sessions"), [{ sessionDate: "2026-01-04" }]);
      assert.equal(visitRows("ann").length, 1);

      await pickUp([found.id]);
      assert.deepEqual((await active()).map((v) => v.personId), ["ben"]);
    });
  }

  it("keeps the room's count through the evening and clears it the next day", async () => {
    capacity = 1;
    await post(pick([], "ann", "st1", "nursery"));
    const other = () => controller.postCheckin(asReq({ query: { serviceId: "sunday", peopleIds: "cal" }, body: pick([], "cal", "st1", "nursery") }), res) as Promise<{ status?: number }>;
    setNow("2026-01-05T01:30:00Z");
    assert.equal((await other()).status, 409);
    setNow("2026-01-05T15:00:00Z");
    assert.equal((await other()).status, undefined);
  });

  it("dates each service in its own campus's zone", async () => {
    campusZones = { central: "America/Chicago", pacific: "America/Los_Angeles" };
    setNow("2026-01-05T06:30:00Z"); // Monday 12:30 AM Central, Sunday 10:30 PM Pacific
    await post(pick([], "ann", "st1", "nursery"));
    await post(pick([], "ben", "stW", "nursery", "west"), "west");
    assert.equal(visitRows("ann")[0].visitDate, "2026-01-05");
    assert.equal(visitRows("ben")[0].visitDate, "2026-01-04");
    assert.equal((await active()).length, 2);
  });

  it("keeps Sunday morning on Sunday for a church overseas that never set a zone", async () => {
    churchRow = { timeZone: "America/New_York", country: "Philippines" };
    setNow("2026-01-04T01:00:00Z"); // Sunday 9 AM in Manila, Saturday evening in New York
    await post(pick([], "ann", "st1", "nursery"));
    assert.equal(visitRows("ann")[0].visitDate, "2026-01-04");
  });

  it("uses New York when nothing is set, or the zone is not a real one", async () => {
    for (const timeZone of [undefined, "Central"]) {
      churchRow = { timeZone };
      file.exec("DELETE FROM visits; DELETE FROM visitSessions");
      setNow("2026-01-05T01:30:00Z");
      await post(pick([], "ann", "st1", "nursery"));
      assert.equal(visitRows("ann")[0].visitDate, "2026-01-04");
      assert.equal((await lookup()).length, 1);
    }
  });

  it("still finds a child after midnight, but not attendance logged now for another day", async () => {
    setNow("2026-01-01T04:00:00Z"); // New Year's Eve, 10 PM
    const { securityCode } = await post(pick([], "ann", "st1", "nursery"));
    setNow("2026-01-01T06:20:00Z"); // 12:20 AM
    assert.equal((await byCode(securityCode)).length, 1);
    file.exec(`INSERT INTO visits(id, churchId, personId, serviceId, visitDate, checkinTime) VALUES ('logged','${church}','ben','sunday','2025-12-30','2026-01-01 06:10:00')`);
    assert.deepEqual((await active()).map((v) => v.personId), ["ann"]);
    setNow("2026-01-01T17:00:00Z");
    assert.equal((await byCode(securityCode)).length, 0);
  });

  it("finds a child checked in on the UTC date before the deploy", async () => {
    setNow("2026-01-05T01:30:00Z");
    file.exec(`INSERT INTO visits(id, churchId, personId, serviceId, visitDate, checkinTime, securityCode) VALUES ('old','${church}','ann','sunday','2026-01-05 00:00:00','2026-01-05 00:40:00','QQQQ')`);
    assert.equal((await byCode("qqqq")).length, 1);
  });
});

describe("checking in again on the same day", () => {
  // Ann is in at 5:50 PM and picked up at 6:30 PM.
  async function annPickedUp() {
    const { securityCode } = await post(pick([], "ann", "st1", "nursery"));
    setNow("2026-01-05T00:30:00Z");
    await pickUp([visitRows("ann")[0].id]);
    const saved = { visit: visitRows("ann"), links: rows("SELECT * FROM visitSessions") };
    setNow("2026-01-05T00:45:00Z");
    emit.mock.resetCalls();
    return { securityCode, saved };
  }

  it("leaves a pickup alone when a sibling checks in afterwards", async () => {
    const { securityCode, saved } = await annPickedUp();
    capacity = 1; // Ann no longer takes the seat
    const visits = await lookup();
    assert.deepEqual(visits.map((v) => [v.personId, v.visitSessions.length]), [["ann", 0]]);
    const result = await post(pick(visits, "ben", "st1", "nursery"));
    assert.equal(result.securityCode, securityCode);
    assert.deepEqual(visitRows("ann"), saved.visit);
    assert.equal(visitRows("ann")[0].checkedOutBy, "Dad");
    assert.deepEqual(rooms("ann"), ["nursery"]);
    assert.deepEqual(rooms("ben"), ["nursery"]);
    assert.deepEqual(emit.mock.calls.filter((c) => c.arguments[1] === "attendance.recorded").map((c) => c.arguments[2].personId), ["ben"]);
  });

  it("does not duplicate a pickup posted by a screen that loaded before it", async () => {
    await post(pick([], "ann", "st1", "nursery"));
    const stale = await lookup();
    setNow("2026-01-05T00:30:00Z");
    await pickUp([visitRows("ann")[0].id]);
    const before = visitRows("ann");
    await post(pick(stale, "ben", "st1", "nursery"));
    assert.deepEqual(visitRows("ann"), before);
    assert.deepEqual((await active()).map((v) => v.personId), ["ben"]);
  });

  for (const [name, time, room] of [["the same session", "st1", "nursery"], ["a later session", "st2", "nursery"], ["another room", "st1", "toddlers"]]) {
    it("checks a picked-up child in again for " + name, async () => {
      const { saved } = await annPickedUp();
      await post(pick(await lookup(), "ann", time, room));
      const [first, second, ...rest] = visitRows("ann");
      assert.deepEqual([first], saved.visit);
      assert.equal(rest.length, 0);
      assert.equal(second.checkoutTime, null);
      assert.equal(second.checkinTime, "2026-01-05 00:45:00");
      assert.equal(second.visitDate, "2026-01-04");
      assert.deepEqual((await active()).map((v) => v.id), [second.id]);

      // The next post carries only the open visit and changes neither.
      const visits = await lookup();
      assert.equal(visits.length, 1);
      assert.equal(visits[0].visitSessions[0].session.groupId, room);
      const before = [visitRows("ann"), rows("SELECT * FROM visitSessions")];
      await post(visits);
      assert.deepEqual([visitRows("ann"), rows("SELECT * FROM visitSessions")], before);

      const roster = await store.runOwned(church, () => controller.repos.visitSession.loadForSession(church, visits[0].visitSessions[0].sessionId));
      assert.deepEqual(roster.map((r) => r.visitId), [second.id]);
    });
  }

  it("does not let someone back into a full room", async () => {
    await annPickedUp();
    capacity = 1;
    await controller.postCheckin(asReq({ query: { serviceId: "sunday", peopleIds: "cal" }, body: pick([], "cal", "st1", "nursery") }), res);
    const result = await post(pick(await lookup(), "ann", "st1", "nursery"));
    assert.equal(result.status, 409);
    assert.equal(visitRows("ann").length, 1);
  });

  it("updates open visits in place, adding and removing sessions", async () => {
    const first = pick(pick([], "ann", "st1", "nursery"), "ben", "st1", "nursery");
    first.forEach((v) => { v.checkedInById = "mom"; v.checkinType = "guest"; });
    await post(first);
    file.exec("UPDATE sessions SET notes='Bring snacks'");
    const [before] = visitRows("ann");
    setNow("2026-01-05T00:45:00Z");
    const again = pick(await lookup(), "ann", "st2", "toddlers").filter((v) => v.personId === "ann");
    again[0].checkedInById = "grandpa";
    again[0].checkinType = "volunteer";
    await post(again);
    assert.deepEqual(visitRows("ann"), [{ ...before, checkinType: "volunteer" }]);
    assert.equal(before.checkedInById, "mom");
    assert.deepEqual(rooms("ann"), ["nursery", "toddlers"]);
    assert.equal(rows("SELECT notes FROM sessions WHERE groupId='nursery'")[0].notes, "Bring snacks");
    // Ben was left out, so that check-in is removed.
    assert.deepEqual(visitRows("ben"), []);
    assert.equal(rows("SELECT * FROM visitSessions").length, 2);

    await post(pick(await lookup(), "ann", "st1", ""));
    assert.deepEqual(rooms("ann"), ["toddlers"]);
    assert.equal(visitRows("ann")[0].id, before.id);
  });

  it("starts fresh from last week's visit, which carries last week's pickup", async () => {
    await annPickedUp();
    setNow("2026-01-11T15:00:00Z");
    const visits = await lookup();
    assert.ok(visits[0].checkoutTime);
    assert.equal(visits[0].securityCode, null);
    await post(visits);
    const [, second] = visitRows("ann");
    assert.equal(second.visitDate, "2026-01-11");
    assert.equal(second.checkoutTime, null);
    const recorded = emit.mock.calls.filter((c) => c.arguments[1] === "attendance.recorded");
    assert.equal(recorded.at(-1).arguments[2].checkedOutBy, undefined);
  });

  it("preselects last week's rooms once each after a second check-in that day", async () => {
    await annPickedUp();
    await post(pick(await lookup(), "ann", "st2", "toddlers"));
    setNow("2026-01-11T15:00:00Z");
    const visits = await lookup();
    assert.equal(visits.length, 1);
    assert.deepEqual(visits[0].visitSessions.map((vs) => (vs.session as Session).groupId).sort(), ["nursery", "toddlers"]);
  });

  for (const statement of [/^insert into .visits/i, /^insert into .visitSessions/i, /^delete from .visits`/i]) {
    it("keeps every visit when a save fails at " + statement.source, async () => {
      await post(pick(pick([], "ann", "st1", "nursery"), "ben", "st1", "nursery"));
      const saved = () => [rows("SELECT * FROM visits ORDER BY id"), rows("SELECT * FROM visitSessions ORDER BY id")];
      const before = saved();
      emit.mock.resetCalls();
      // Ann moves room, Ben is removed, Dee is new.
      const visits = pick(pick(await lookup(), "ann", "st1", "toddlers").filter((v) => v.personId === "ann"), "dee", "st1", "nursery");
      failOn = statement;
      await assert.rejects(post(visits));
      failOn = undefined;
      assert.deepEqual(saved(), before);
      assert.equal(emit.mock.calls.filter((c) => c.arguments[1] === "attendance.recorded").length, 0);
      await post(visits);
      assert.deepEqual([rooms("ann"), rooms("ben"), rooms("dee")], [["toddlers"], [], ["nursery"]]);
    });
  }
});
