import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import fs from "fs";
import path from "path";
import { sqliteReport, sqliteSql } from "../../../shared/infrastructure/demo/sqliteSql.js";

describe("newChurches report", () => {
  const report = JSON.parse(fs.readFileSync(path.join(process.cwd(), "reports", "newChurches.json"), "utf8"));

  it("requires server admin", () => {
    assert.deepEqual(report.permissions, [{ requireOne: [{ api: "MembershipApi", contentType: "Server", action: "Admin" }] }]);
  });

  it("counts returning churches by signup month, for the chosen app only", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`create table churches(id text, registrationDate text);
        create table accessLogs(churchId text, appName text, loginTime text);
        insert into churches values ('old','2025-01-01 08:00:00'),('once','2026-01-10 08:00:00'),('back','2026-01-31 08:00:00'),
          ('busy','2026-02-01 08:00:00'),('other','2026-02-02 08:00:00'),('never','2026-02-03 08:00:00');
        insert into accessLogs values ('old','B1Admin','2026-02-01 09:00:00'),
          ('once','B1Admin','2026-01-10 08:01:00'),('once','B1Admin','2026-01-10 20:00:00'),
          ('back','Chums','2026-01-31 08:01:00'),('back','B1Admin','2026-02-01 09:00:00'),
          ('busy','B1Admin','2026-02-01 09:00:00'),('busy','B1Admin','2026-02-02 09:00:00'),('busy','B1Admin','2026-02-03 09:00:00'),
          ('busy','B1Admin','2026-02-04 09:00:00'),('busy','B1Admin','2026-02-05 09:00:00'),
          ('other','Lessons.church','2026-02-02 09:00:00');`);
      const sql = sqliteSql(sqliteReport(report.queries[0].sqlLines.join(" ")));
      const run = (appName: string) => db.prepare(sql).all({ startDate: "2025-12-01", appName }).map((r) => ({ ...r }));
      assert.deepEqual(run("Chums"), [
        { signupMonth: "2026-01", signedUp: 2, cameBack: 1, fiveDays: 0, laterMonth: 1 },
        { signupMonth: "2026-02", signedUp: 1, cameBack: 1, fiveDays: 1, laterMonth: 0 }
      ]);
      assert.deepEqual(run("Lessons.church"), [{ signupMonth: "2026-02", signedUp: 1, cameBack: 0, fiveDays: 0, laterMonth: 0 }]);
    } finally {
      db.close();
    }
  });
});
