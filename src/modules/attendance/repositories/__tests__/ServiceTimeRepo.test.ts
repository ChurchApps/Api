import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "st_gen" } } });

const { ServiceTimeRepo } = await import("../ServiceTimeRepo.js");

describe("ServiceTimeRepo.buildPublicTree", () => {
  const rows = [
    { serviceId: "S1", serviceName: "Sunday Morning", campusId: "CAM1", timeId: "T1", timeName: "9:00 AM" },
    { serviceId: "S1", serviceName: "Sunday Morning", campusId: "CAM1", timeId: "T2", timeName: "10:30 AM" },
    { serviceId: "S2", serviceName: "Wednesday", campusId: null, timeId: "T3", timeName: "7:00 PM" }
  ];

  it("groups times under their service and resolves campus names", () => {
    const tree = new ServiceTimeRepo().buildPublicTree(rows, { CAM1: "Main Campus" });
    assert.deepEqual(tree, [
      { serviceId: "S1", serviceName: "Sunday Morning", campusName: "Main Campus", times: [{ id: "T1", name: "9:00 AM" }, { id: "T2", name: "10:30 AM" }] },
      { serviceId: "S2", serviceName: "Wednesday", times: [{ id: "T3", name: "7:00 PM" }] }
    ]);
  });

  it("omits campusName when the campus is unknown or unmapped", () => {
    const tree = new ServiceTimeRepo().buildPublicTree(rows, {});
    assert.ok(!("campusName" in tree[0]));
    assert.ok(!("campusName" in tree[1]));
  });

  it("returns [] for non-array input", () => {
    assert.deepEqual(new ServiceTimeRepo().buildPublicTree(null), []);
  });
});
