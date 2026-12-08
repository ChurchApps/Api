import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: mock.fn() } } });

const { VisitSessionRepo } = await import("../VisitSessionRepo.js");

describe("VisitSessionRepo.rowToModel visit details", () => {
  it("nests check-in and check-out details under visit", () => {
    const checkinTime = new Date("2026-01-04T08:45:00");
    const checkoutTime = new Date("2026-01-04T10:15:00");
    const model = new VisitSessionRepo().convertToModel("c1", { id: "vs1", visitId: "v1", sessionId: "s1", personId: "p1", checkinType: "member", checkinTime, checkoutTime, checkedOutBy: "Jane Smith", checkedInById: "mom" });
    assert.deepEqual(model.visit, { id: "v1", personId: "p1", checkinType: "member", checkinTime, checkoutTime, checkedOutBy: "Jane Smith", checkedInById: "mom" });
  });

  it("omits visit for a plain visitSessions row", () => {
    const model = new VisitSessionRepo().convertToModel("c1", { id: "vs1", visitId: "v1", sessionId: "s1" });
    assert.equal(model.visit, undefined);
  });
});
