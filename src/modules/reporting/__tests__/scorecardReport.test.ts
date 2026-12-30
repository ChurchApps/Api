import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import fs from "fs";
import path from "path";
import { sqliteReport, sqliteSql } from "../../../shared/infrastructure/demo/sqliteSql.js";

describe("scorecard report", () => {
  const report = JSON.parse(fs.readFileSync(path.join(process.cwd(), "reports", "scorecard.json"), "utf8"));
  const now = new Date();
  // The nth day of the month so many months ago, as the database stores it.
  const at = (monthsAgo: number, day: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, day, 9)).toISOString().substring(0, 19).replace("T", " ");

  it("requires server admin", () => {
    assert.deepEqual(report.permissions, [{ requireOne: [{ api: "MembershipApi", contentType: "Server", action: "Admin" }] }]);
  });

  it("counts each church once a month, by product, and new churches in their first 90 days", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("create table churches(id text, country text, registrationDate text); create table accessLogs(churchId text, appName text, loginTime text);");
      const church = db.prepare("insert into churches values(?,?,?)");
      const login = db.prepare("insert into accessLogs values(?,?,?)");
      church.run("old", "US", "2020-01-01 08:00:00");
      church.run("other", " United States ", "2020-01-01 08:00:00");
      church.run("stays", "Eswatini", at(8, 1));
      church.run("leaves", "", at(8, 2));
      church.run("never", "US", at(8, 3));
      church.run("recent", "US", at(1, 1));
      for (const app of ["Chums", "B1Admin", "B1", "Lessons.church"]) login.run("old", app, at(8, 5));
      login.run("other", "FreePlay", at(8, 5));
      login.run("other", "B1", at(8, 6));
      for (const day of [1, 2, 3, 4, 5]) login.run("stays", "B1Admin", at(8, day));
      login.run("leaves", "B1Admin", at(8, 2));
      for (const day of [1, 2, 3, 4, 5]) login.run("leaves", "B1Admin", at(4, day)); // over 90 days later
      login.run("recent", "B1Admin", at(1, 1));
      login.run("old", "B1Admin", at(0, 1)); // this month is not over
      login.run("old", "B1Admin", at(13, 1)); // over a year ago
      login.run("", "B1Admin", at(8, 1));

      const rows = db.prepare(sqliteSql(sqliteReport(report.queries[0].sqlLines.join(" ")))).all().map((r) => ({ ...r }));
      assert.deepEqual(rows.map((r) => r.month), [at(8, 1), at(4, 1), at(1, 1)].map((d) => d.substring(0, 7)));
      assert.deepEqual(rows[0], { month: at(8, 1).substring(0, 7), signedIn: 4, b1Admin: 3, b1: 2, lessons: 1, freeplay: 1, countries: 2, newChurches: 3, stayed: "1 of 3" });
      assert.equal(rows[2].newChurches, 1);
      assert.equal(rows[2].stayed, null); // too early to tell
    } finally {
      db.close();
    }
  });
});
