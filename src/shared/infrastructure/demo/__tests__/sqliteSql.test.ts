import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { sqliteReport, sqliteReportTypes, sqliteSql } from "../sqliteSql.js";

test("tenant interval expressions keep amounts, parameters and date granularity", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("curdate", () => "2024-02-28");
    db.function("now", () => "2024-02-28 10:12:00");
    const sql = sqliteSql("select DATE_ADD(CURDATE(), INTERVAL 1 DAY), date_sub(now(), interval ? minute), DATE_ADD(?, INTERVAL ? HOUR), CURDATE() - INTERVAL 1 DAY");
    assert.deepEqual(Object.values(db.prepare(sql).get(30, "2024-01-01 23:00:00", 2)!), ["2024-02-29", "2024-02-28 09:42:00", "2024-01-02 01:00:00", "2024-02-27"]);
  } finally {
    db.close();
  }
});

test("demographic ages include the birthday and exclude future anniversaries", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("curdate", () => "2025-06-15");
    db.function("year", (value) => value ? Number(String(value).slice(0, 4)) : null);
    const query = db.prepare(sqliteSql("select TIMESTAMPDIFF(YEAR, p.birthDate, CURDATE()) as age from (select ? as birthDate) p"));
    assert.equal(query.get("2000-06-15")!.age, 25);
    assert.equal(query.get("2000-06-16")!.age, 24);
    assert.equal(query.get(null)!.age, null);
  } finally {
    db.close();
  }
});

test("real report templates use Sunday weeks, distinct session dates and calendar quarters", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("year", (date) => Number(String(date).slice(0, 4)));
    db.function("month", (date) => Number(String(date).slice(5, 7)));
    db.function("day", (date) => Number(String(date).slice(8, 10)));
    const report = (key: string) => {
      const json = JSON.parse(readFileSync("reports/" + key + ".json", "utf8"));
      const main = json.queries.find((q: { keyName: string }) => q.keyName === "main");
      return sqliteSql(sqliteReport(main.sqlLines.join(" ")).replaceAll(":endDate", "?"));
    };
    db.exec(`create table visits(id text,churchId text,visitDate text);
      create table visitSessions(visitId text, sessionId text);
      create table sessions(id text, groupId text);
      create table groupServiceTimes(groupId text,serviceTimeId text);
      create table serviceTimes(id text,serviceId text);
      create table services(id text,campusId text);
      insert into visits values ('a','test','2025-12-31'),('b','test','2026-01-01'),('c','test','2026-01-01'),('d','test','2026-01-04');`);
    const weeks = db.prepare(report("attendanceTrend")).all({ churchId: "test", groupId: "", groupIds: "", serviceTimeId: "", serviceId: "", campusId: "", startDate: "2025-12-30" }, "2026-01-03");
    assert.deepEqual(weeks.map((r) => ({ ...r })), [{ week: "2025-12-28", visits: 3, sessionDates: "12/31, 1/1" }]);
    const quarter = report("donationDashboardQuarterly").split(" AS week")[0];
    assert.equal(Object.values(db.prepare(quarter + " from (select '2026-05-31' as donationDate) d").get()!)[0], "2026-04-01");
  } finally {
    db.close();
  }
});

test("report filters accept HTTP strings and calculated dates match the local MySQL calendar", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("month", (date) => Number(String(date).slice(5, 7)));
    assert.equal(db.prepare(sqliteReport("select month(birthDate) = :month as matches from (select '2026-01-01' as birthDate)")).get({ month: "1" })!.matches, 1);
    const rows = [{ week: "2026-09-27", headcount: 7 }];
    sqliteReportTypes("SELECT STR_TO_DATE(...) AS week", rows);
    assert.deepEqual(rows, [{ week: new Date(2026, 8, 27), headcount: "7" }]);
    const text = [{ week: "2026-09-01" }];
    sqliteReportTypes("SELECT DATE_FORMAT(...) AS week", text);
    assert.equal(text[0].week, "2026-09-01");
  } finally {
    db.close();
  }
});
