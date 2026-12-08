import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: { toMysqlDate: mock.fn() } } });

const { AttendanceRepo } = await import("../AttendanceRepo.js");

describe("AttendanceRepo.rowToModel checkinTime", () => {
  it("maps checkinTime from the row", () => {
    const when = new Date("2026-01-04T08:45:00");
    const model = new AttendanceRepo().convertToModel("c1", { visitDate: new Date("2026-01-04"), checkinTime: when, groupId: "g1" });
    assert.equal(model.checkinTime, when);
  });

  it("leaves checkinTime undefined when the column is missing", () => {
    const model = new AttendanceRepo().convertToModel("c1", { visitDate: new Date("2026-01-04"), groupId: "g1" });
    assert.equal(model.checkinTime, undefined);
  });
});

describe("AttendanceRepo.rowToModel checkout", () => {
  it("maps checkoutTime and checkedOutBy from the row", () => {
    const out = new Date("2026-01-04T10:15:00");
    const model = new AttendanceRepo().convertToModel("c1", { visitDate: new Date("2026-01-04"), checkoutTime: out, checkedOutBy: "Jane Smith", groupId: "g1" });
    assert.equal(model.checkoutTime, out);
    assert.equal(model.checkedOutBy, "Jane Smith");
  });

  it("leaves checkout fields undefined for a visit that was never checked out", () => {
    const model = new AttendanceRepo().convertToModel("c1", { visitDate: new Date("2026-01-04"), groupId: "g1" });
    assert.equal(model.checkoutTime, undefined);
    assert.equal(model.checkedOutBy, undefined);
  });
});

describe("AttendanceRepo.rowToModel checked in by", () => {
  it("maps checkedInById from the row", () => {
    const model = new AttendanceRepo().convertToModel("c1", { visitDate: new Date("2026-01-04"), checkedInById: "mom", groupId: "g1" });
    assert.equal(model.checkedInById, "mom");
  });
});
