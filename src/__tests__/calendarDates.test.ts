import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "kysely";
import type { Report } from "../modules/reporting/models/index.js";
import { CheckinDays } from "../modules/attendance/helpers/CheckinDays.js";

// Calendar-date columns hold "2026-01-01" on new rows and "2026-01-01 00:00:00" on rows that came from MySQL.
// Every fixture day below has one row of each, read through the real repositories on a scratch church store.

const root = process.cwd();
const home = mkdtempSync(join(tmpdir(), "calendar-dates-"));
for (const dir of ["config", "tools", "reports"]) symlinkSync(resolve(dir), join(home, dir), "dir");
process.chdir(home); // the self-host launcher keeps its data under the working directory
process.env.API_SQLITE_HOME = join(home, "db");

const storage = await import("../../tools/selfhost/storage.mjs");
const { directory } = await import("../../deploy/demo-directory/service.mjs");
const { installLocalDirectory } = await import("../shared/infrastructure/localSQLite.js");
const { registerLocalWorker, demoStore } = await import("../shared/infrastructure/demo/ChurchStore.js");
// Not storage.attach(): the directory's reader thread has to be closed for this process to exit.
const shared = directory(storage.file);
installLocalDirectory((input) => shared.execute(input));
registerLocalWorker((input) => storage.execute(input), { sqliteDirectory: true, layout: storage.layout });
const { KyselyPool } = await import("../shared/infrastructure/KyselyPool.js");
const { DonationRepo } = await import("../modules/giving/repositories/DonationRepo.js");
const { FundDonationRepo } = await import("../modules/giving/repositories/FundDonationRepo.js");
const { CampaignRepo } = await import("../modules/giving/repositories/CampaignRepo.js");
const { VisitRepo } = await import("../modules/attendance/repositories/VisitRepo.js");
const { VisitSessionRepo } = await import("../modules/attendance/repositories/VisitSessionRepo.js");
const { SessionRepo } = await import("../modules/attendance/repositories/SessionRepo.js");
const { AttendanceRepo } = await import("../modules/attendance/repositories/AttendanceRepo.js");
const { AssignmentRepo } = await import("../modules/doing/repositories/AssignmentRepo.js");
const { PlanRepo } = await import("../modules/doing/repositories/PlanRepo.js");
const { PersonRepo } = await import("../modules/membership/repositories/PersonRepo.js");
const { RunReportHelper } = await import("../modules/reporting/helpers/RunReportHelper.js");
const { AutomationHelper } = await import("../modules/bridge/helpers/AutomationHelper.js");
const { DateHelper } = await import("../shared/helpers/DateHelper.js");
const { getMembershipModuleGateway, getMessagingModuleGateway } = await import("../shared/modules/index.js");

const CHURCH = "TSTcaldates";
const FIRST = "2026-01-01";
const LAST = "2026-01-31";
const inJanuary: [Date, Date] = [new Date(FIRST), new Date(LAST)];

const church = <T>(work: () => Promise<T>): Promise<T> => demoStore()!.runOwned(CHURCH, work);
const insert = (module: string, table: string, rows: Record<string, unknown>[]) =>
  KyselyPool.getDb<Record<string, Record<string, unknown>>>(module).insertInto(table).values(rows.map((r) => ({ churchId: CHURCH, ...r }))).execute();
const both = (day: string) => [["new", day], ["old", day + " 00:00:00"]];
const ids = (rows: { id?: string }[]) => rows.map((r) => r.id).sort();
const daysFromNow = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return DateHelper.toMysqlDateOnly(d)!;
};

async function report(keyName: string, values: Record<string, string>) {
  const definition: Report = JSON.parse(readFileSync(join(root, "reports", keyName + ".json"), "utf8"));
  definition.parameters?.forEach((p) => { p.value = p.keyName === "churchId" ? CHURCH : values[p.keyName] ?? ""; });
  await RunReportHelper.runAllQueries(definition);
  return definition.queries.find((q) => q.keyName === "main")!.value as Record<string, unknown>[];
}

before(async () => {
  await demoStore()!.provision(CHURCH);
  await church(async () => {
    // $1 gifts just outside January and $100 gifts on its first and last day.
    const gifts = [["dec", "2025-12-31", 1], ["first", FIRST, 100], ["last", LAST, 100], ["feb", "2026-02-01", 1]]
      .flatMap(([key, day, amount]) => both(day as string).map(([kind, donationDate]) => ({ id: `${key}-${kind}`, donationDate, amount })));
    await insert("giving", "funds", [{ id: "fund", name: "General", taxDeductible: 1, removed: 0 }]);
    await insert("giving", "donations", gifts.map((g) => ({ ...g, personId: "p-" + g.id, status: "complete" })));
    await insert("giving", "fundDonations", gifts.map((g) => ({ id: "fd-" + g.id, donationId: g.id, fundId: "fund", amount: g.amount })));
    await insert("giving", "campaigns", both(FIRST).map(([kind, startDate]) =>
      ({ id: "camp-" + kind, fundId: "fund", name: kind, startDate, endDate: startDate.replace(FIRST, LAST), removed: 0, showPublic: 1 })));

    await insert("attendance", "services", [{ id: "svc", campusId: "campus", name: "Sunday", removed: 0 }]);
    await insert("attendance", "serviceTimes", [{ id: "st", serviceId: "svc", name: "9am", removed: 0 }]);
    const visits = [["before", "2026-01-03"], ["first", "2026-01-04"], ["last", "2026-01-10"], ["after", "2026-01-11"]]
      .flatMap(([key, day]) => both(day).map(([kind, date]) => ({ id: `${key}-${kind}`, date })));
    await insert("attendance", "sessions", visits.map((v) => ({ id: "s-" + v.id, groupId: "g-" + v.id.split("-")[1], serviceTimeId: "st", sessionDate: v.date })));
    await insert("attendance", "visits", visits.map((v) => ({ id: v.id, personId: "p-" + v.id.split("-")[1], serviceId: "svc", visitDate: v.date, securityCode: "AB12" })));
    await insert("attendance", "visitSessions", visits.map((v) => ({ id: "vs-" + v.id, visitId: v.id, sessionId: "s-" + v.id })));

    const plans = [["first", daysFromNow(0)], ["last", daysFromNow(7)], ["after", daysFromNow(8)]]
      .flatMap(([key, day]) => both(day).map(([kind, serviceDate]) => ({ id: `${key}-${kind}`, serviceDate, planTypeId: "pt", ministryId: "m", name: key })));
    await insert("doing", "plans", plans);
    await insert("doing", "positions", plans.map((p) => ({ id: "pos-" + p.id, planId: p.id, name: "Greeter", count: 1 })));
    await insert("doing", "assignments", plans.map((p) => ({ id: "a-" + p.id, positionId: "pos-" + p.id, personId: "p-" + p.id, status: "Accepted" })));

    await insert("membership", "people", both("1980-05-06").map(([kind, birthDate]) =>
      ({ id: "bd-" + kind, firstName: "Sam", lastName: "Sample", displayName: "Sam Sample", birthDate, removed: 0 })));
  });
});

after(async () => {
  await shared.close();
  process.chdir(root);
  rmSync(home, { recursive: true, force: true });
});

describe("calendar dates in both stored formats", () => {
  it("seeds both formats", () => church(async () => {
    const rows = await sql<{ t: string }>`SELECT cast(donationDate AS text) AS t FROM donations WHERE id LIKE 'first-%' ORDER BY t`.execute(KyselyPool.getDb("giving"));
    assert.deepEqual(rows.rows.map((r) => r.t), [FIRST, FIRST + " 00:00:00"]);
  }));

  describe("giving", () => {
    const january = ["first-new", "first-old", "last-new", "last-old"];
    const sum = (rows: { amount?: number }[]) => rows.reduce((total, r) => total + Number(r.amount), 0);

    it("donation ranges include the whole first and last day", () => church(async () => {
      const repo = new DonationRepo();
      assert.deepEqual(ids(await repo.loadByDateRange(CHURCH, FIRST, LAST)), january);
      const kpis = await repo.loadDashboardKpis(CHURCH, ...inJanuary);
      assert.equal(kpis.donationCount, 4);
      assert.equal(kpis.donorCount, 4);
      assert.equal(kpis.amountsByCurrency[0].totalGiving, 400);
      assert.equal((await repo.loadPersonBasedSummary(CHURCH, ...inJanuary)).length, 4);
      const weeks = await repo.loadSummary(CHURCH, ...inJanuary);
      assert.deepEqual(weeks.map((w) => [String(w.week), w.totalAmount]), [["2025-12-28", 200], ["2026-01-25", 200]]);
    }));

    it("finds a same-day matching gift in either format, and none on the next day", () => church(async () => {
      const repo = new DonationRepo();
      const at = new Date("2026-01-01T14:00:00Z");
      assert.equal((await repo.findMatchingDonation(CHURCH, 100, at, "p-first-new"))?.id, "first-new");
      assert.equal((await repo.findMatchingDonation(CHURCH, 100, at, "p-first-old"))?.id, "first-old");
      const nextDay = new Date("2026-01-02T00:00:00Z");
      for (const kind of ["new", "old"]) assert.equal(await repo.findMatchingDonation(CHURCH, 100, nextDay, "p-first-" + kind), null);
    }));

    it("fund ranges include the whole first and last day", () => church(async () => {
      const repo = new FundDonationRepo();
      assert.equal(sum(await repo.loadAllByDate(CHURCH, ...inJanuary)), 400);
      assert.equal(sum(await repo.loadByFundIdDate(CHURCH, "fund", ...inJanuary)), 400);
      assert.equal(sum(await repo.loadByFundNameDate(CHURCH, "Gen", ...inJanuary)), 400);
      assert.equal((await repo.loadFundTotalsByCurrency(CHURCH, "fund", ...inJanuary))[0].amount, 400);
      assert.deepEqual(await repo.getTotalByFundId(CHURCH, "fund", ...inJanuary), { totalAmount: 400, donationCount: 4 });
      assert.equal((await repo.getTotalByFundId(CHURCH, "fund", inJanuary[1])).totalAmount, 202);
      assert.equal((await repo.getTotalByFundId(CHURCH, "fund", undefined, inJanuary[0])).totalAmount, 202);
    }));

    it("campaign totals cover its first through last day", () => church(async () => {
      const totals = await new CampaignRepo().loadGivingTotals(CHURCH);
      for (const kind of ["new", "old"]) assert.equal(sum(totals.filter((t) => t.campaignId === "camp-" + kind)), 400);
    }));

    for (const [keyName, groups] of [["donationSummary", 2], ["donationDashboardWeekly", 2], ["donationDashboardMonthly", 1], ["donationDashboardQuarterly", 1]] as const) {
      it(`${keyName} report totals January in one row per period`, () => church(async () => {
        const rows = await report(keyName, { startDate: FIRST, endDate: LAST });
        assert.equal(rows.length, groups);
        assert.equal(rows.reduce((total, r) => total + Number(r.totalAmount), 0), 400);
      }));
    }

    it("lapsedGivers report includes the edge days of both windows", () => church(async () => {
      const window = async (prevEnd: string, currStart: string, currEnd: string) =>
        (await report("lapsedGivers", { prevStart: FIRST, prevEnd, currStart, currEnd })).map((r) => r.personId).sort();
      assert.deepEqual(await window(LAST, "2026-02-01", "2026-02-28"), january.map((id) => "p-" + id));
      assert.deepEqual(await window(LAST, "2026-01-02", LAST), ["p-first-new", "p-first-old"]);
    }));
  });

  describe("attendance", () => {
    const week: [Date, Date] = [new Date("2026-01-04"), new Date("2026-01-10")];
    const inWeek = ["first-new", "first-old", "last-new", "last-old"];

    it("visit ranges include the whole first and last day", () => church(async () => {
      const repo = new AttendanceRepo();
      assert.deepEqual(ids(await new VisitRepo().loadAllByDate(CHURCH, ...week)), inWeek);
      assert.deepEqual(ids(await repo.loadByCampusId(CHURCH, "campus", ...week)), inWeek);
      assert.deepEqual(ids(await repo.loadByServiceId(CHURCH, "svc", ...week)), inWeek);
      assert.deepEqual(ids(await repo.loadByServiceTimeId(CHURCH, "st", ...week)), inWeek);
      assert.deepEqual(ids(await repo.loadByGroupId(CHURCH, "g-new", ...week)), ["first-new", "last-new"]);
      assert.equal((await repo.loadForPerson(CHURCH, "p-new", week[1])).length, 2);
      assert.equal((await repo.loadForPerson(CHURCH, "p-old", week[1])).length, 2);
    }));

    it("same-day lookups match either format", () => church(async () => {
      const visits = new VisitRepo();
      assert.deepEqual(ids(await visits.loadByServiceDatePeopleIds(CHURCH, "svc", week[1], ["p-new", "p-old"])), ["last-new", "last-old"]);
      assert.deepEqual(ids(await visits.stationVisits(CHURCH, "svc", "2026-01-10")), ["last-new", "last-old"]);
      const sessions = new SessionRepo();
      for (const kind of ["new", "old"]) assert.equal((await sessions.loadByGroupServiceTimeDate(CHURCH, "g-" + kind, "st", week[1]))?.id, "s-last-" + kind);
    }));

    it("today's lookups match either format", () => church(async () => {
      const rows = both(daysFromNow(0)).map(([kind, visitDate]) => ({ id: "today-" + kind, personId: "t-" + kind, serviceId: "today", visitDate, securityCode: "ZZ99" }));
      await insert("attendance", "visits", rows);
      const repo = new VisitRepo();
      const days = new CheckinDays(() => "UTC");
      assert.deepEqual(ids(await repo.loadByCodeToday(CHURCH, "zz99", days)), ["today-new", "today-old"]);
      assert.deepEqual(ids(await repo.loadActiveTodayByPeople(CHURCH, ["t-new", "t-old"], days)), ["today-new", "today-old"]);
      assert.deepEqual(ids(await repo.loadActiveByServiceToday(CHURCH, "today", days)), ["today-new", "today-old"]);
    }));

    it("joins a session to a visit stored in the other format", () => church(async () => {
      for (const repo of [new VisitRepo(), new VisitSessionRepo()]) {
        assert.equal((await repo.loadForSessionPerson(CHURCH, "s-last-new", "p-old"))?.id, "last-old");
        assert.equal((await repo.loadForSessionPerson(CHURCH, "s-last-old", "p-new"))?.id, "last-new");
      }
    }));

    it("reports group a day once and include the end date", () => church(async () => {
      const range = { startDate: "2026-01-04", endDate: "2026-01-10" };
      const trend = await report("attendanceTrend", range);
      assert.deepEqual(trend.map((r) => [r.visits, r.sessionDates]), [[4, "1/4, 1/10"]]);
      for (const keyName of ["groupAttendance", "groupAttendanceDownload"]) {
        assert.deepEqual((await report(keyName, range)).map((r) => r.sessionDate), ["2026-01-04", "2026-01-04", "2026-01-10", "2026-01-10"]);
      }
      assert.deepEqual((await report("dailyGroupAttendance", { groupId: "g-old" })).map((r) => r.attendees), [1, 1, 1, 1]);
    }));

    it("sees yesterday's session in either format, so the leader is not reminded", () => church(async () => {
      const yesterday = daysFromNow(-1);
      const groups = ["new", "old", "none"].map((kind) => ({ id: "rem-" + kind, name: kind, attendanceReminders: 1, removed: 0 }));
      await insert("membership", "groups", groups);
      await insert("membership", "groupMembers", groups.map((g) => ({ id: "gm-" + g.id, groupId: g.id, personId: "leader-" + g.id, leader: 1 })));
      await insert("membership", "people", groups.map((g) => ({ id: "leader-" + g.id, displayName: "Leader", removed: 0 })));
      await insert("content", "events", groups.map((g) => ({ id: "ev-" + g.id, groupId: g.id, title: "Meeting", start: yesterday + " 10:00:00", end: yesterday + " 11:00:00" })));
      await insert("attendance", "sessions", both(yesterday).map(([kind, sessionDate]) => ({ id: "rem-s-" + kind, groupId: "rem-" + kind, sessionDate })));
      const send = mock.method(getMessagingModuleGateway(), "createNotifications", async () => undefined as never);
      try {
        assert.equal(await AutomationHelper.remindGroupAttendance(), 1);
        assert.deepEqual((send.mock.calls[0].arguments[0] as { contentId: string }[]).map((n) => n.contentId), ["rem-none"]);
      } finally {
        send.mock.restore();
      }
    }));
  });

  it("plan ranges include the whole first and last day", () => church(async () => {
    const expected = ["first-new", "first-old", "last-new", "last-old"];
    const [start, end] = [daysFromNow(0), daysFromNow(7)];
    const plans = new PlanRepo();
    assert.deepEqual(ids(await plans.load7Days(CHURCH)), expected);
    assert.deepEqual(ids(await plans.loadByPlanTypeIdInRange(CHURCH, "pt", new Date(start), new Date(end))), expected);
    const assignments = new AssignmentRepo();
    assert.deepEqual((await assignments.loadOverviewByDateRange(CHURCH, start, end)).map((r) => r.planId).sort(), expected);
    assert.deepEqual((await assignments.loadPersonIdsByServiceDateRange(CHURCH, new Date(start), new Date(end))).sort(), expected.map((id) => "p-" + id));
  }));

  it("matches people on a birth date in either format", () => church(async () => {
    const repo = new PersonRepo();
    const everyone = ["bd-new", "bd-old"];
    assert.deepEqual(ids(await repo.findPossibleDuplicates(CHURCH, { firstName: "Sam", lastName: "Sample", birthDate: "1980-05-06" })), everyone);
    const pairs = await repo.findPossibleDuplicatePairs(CHURCH);
    assert.deepEqual(pairs.map((p) => p.matchedOn), [["nameBirthDate"]]);
    const matching = async (operator: string, value: string) =>
      (await getMembershipModuleGateway().loadIdsMatchingCondition({ churchId: CHURCH, field: "birthDate", operator, value } as never)).sort();
    assert.deepEqual(await matching("=", "1980-05-06"), everyone);
    assert.deepEqual(await matching("<=", "1980-05-06"), everyone);
    assert.deepEqual(await matching(">", "1980-05-06"), []);
    assert.equal((await report("birthdays", { month: "5" })).length, 1);
  }));
});
