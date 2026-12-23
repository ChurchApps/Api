import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

const db = sqliteFixture("doing");
mock.module("../../db/index.js", { exports: { getDb: () => db } });
const { TimeRepo } = await import("../TimeRepo.js");

const at = (hour: number) => new Date(Date.UTC(2026, 11, 20, hour));

describe("TimeRepo.loadOverlapping", () => {
  before(async () => {
    const repo = new TimeRepo();
    const add = (displayName: string, startTime: Date | null, endTime: Date | null, churchId = "c1") =>
      repo.save({ churchId, planId: "plan1", displayName, startTime, endTime } as never);
    await add("earlier", at(6), at(9));
    await add("runs into it", at(8), at(10));
    await add("inside", at(10), at(11));
    await add("no start", null, at(10));
    await add("no end", at(10), null);
    await add("later", at(12), at(13));
    await add("other church", at(10), at(11), "c2");
  });

  after(() => db.destroy());

  it("returns only the times that overlap the range", async () => {
    const rows = await new TimeRepo().loadOverlapping("c1", at(9), at(12));
    assert.deepEqual(rows.map((r) => r.displayName).sort(), ["inside", "no start", "runs into it"]);
  });
});
