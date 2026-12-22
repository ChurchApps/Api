import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it, mock } from "node:test";
import { Kysely, SqliteDialect } from "kysely";

const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "vis_gen" } } });

const { VisitRepo } = await import("../VisitRepo.js");

describe("VisitRepo.rowToModel checkinType", () => {
  it("maps checkinType and checkedInById from the row", () => {
    const model = new VisitRepo().convertToModel("c1", { id: "v1", personId: "p1", checkinType: "volunteer", checkedInById: "u9" });
    assert.equal(model.checkinType, "volunteer");
    assert.equal(model.checkedInById, "u9");
  });

  it("leaves the fields undefined for a legacy row", () => {
    const model = new VisitRepo().convertToModel("c1", { id: "v1", personId: "p1" });
    assert.equal(model.checkinType, undefined);
    assert.equal(model.checkedInById, undefined);
  });
});

describe("VisitRepo.loadLastLoggedDate", () => {
  it("keeps SQLite's DATE aggregate on the logged calendar day and skips later dates", async (t) => {
    const timezone = process.env.TZ;
    process.env.TZ = "America/Chicago";
    t.after(() => {
      if (timezone === undefined) delete process.env.TZ;
      else process.env.TZ = timezone;
    });
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE visits (churchId TEXT, serviceId TEXT, personId TEXT, visitDate TEXT, checkinType TEXT);
      INSERT INTO visits VALUES ('church', 'service', 'person', '2026-12-12', 'member');
      INSERT INTO visits VALUES ('church', 'service', 'person', '2026-12-13', 'volunteer');
      INSERT INTO visits VALUES ('church', 'service', 'person', '2026-12-14 00:00:00', 'guest');
    `);
    const db = new Kysely({
      dialect: new SqliteDialect({
        database: {
          close: () => sqlite.close(),
          prepare(text) {
            const statement = sqlite.prepare(text);
            return {
              reader: statement.columns().length > 0,
              all: (parameters) => statement.all(...parameters as SQLInputValue[]),
              run: (parameters) => statement.run(...parameters as SQLInputValue[]),
              iterate: (parameters) => statement.iterate(...parameters as SQLInputValue[])
            };
          }
        }
      })
    });
    t.after(() => db.destroy());
    getDb.mock.mockImplementation(() => db);
    t.after(() => getDb.mock.restore());
    const repo = new VisitRepo();
    const lastDate = await repo.loadLastLoggedDate("church", "service", ["person"], "2026-12-13");
    const visits = await repo.loadByServiceDatePeopleIds("church", "service", lastDate, ["person"]);
    assert.equal(visits[0]?.checkinType, "volunteer");
  });
});
