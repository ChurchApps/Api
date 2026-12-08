import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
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
