import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("@churchapps/apihelper", { exports: { EmailHelper: { sendTemplatedEmail: mock.fn() } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: mock.fn() } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { supportEmail: "support@test", b1AdminRoot: "https://admin.test" } } });

const { ApprovalHelper } = await import("../ApprovalHelper.js");

describe("ApprovalHelper.determineStatus", () => {
  it("auto-approves when there is no approval group", () => {
    assert.equal(ApprovalHelper.determineStatus(undefined, []), "approved");
    assert.equal(ApprovalHelper.determineStatus(null, ["g1"]), "approved");
  });

  it("auto-approves when the requester is a member of the approval group", () => {
    assert.equal(ApprovalHelper.determineStatus("g1", ["g2", "g1"]), "approved");
  });

  it("queues for approval when the requester is not a member", () => {
    assert.equal(ApprovalHelper.determineStatus("g1", ["g2"]), "pending");
    assert.equal(ApprovalHelper.determineStatus("g1", []), "pending");
  });
});

describe("ApprovalHelper.buildDigests", () => {
  it("groups pending bookings by church and approval group", () => {
    const digests = ApprovalHelper.buildDigests([
      { id: "b1", churchId: "c1", roomId: "r1", roomApprovalGroupId: "g1", roomName: "Hall", eventTitle: "A", eventStart: new Date() },
      { id: "b2", churchId: "c1", roomId: "r2", roomApprovalGroupId: "g1", roomName: "Chapel", eventTitle: "B", eventStart: new Date() },
      { id: "b3", churchId: "c1", resourceId: "res1", resourceApprovalGroupId: "g2", resourceName: "Projector", eventTitle: "C", eventStart: new Date() },
      { id: "b4", churchId: "c2", roomId: "r9", roomApprovalGroupId: "g1", roomName: "Gym", eventTitle: "D", eventStart: new Date() }
    ]);
    assert.equal(digests.length, 3);
    const first = digests.find((d) => d.churchId === "c1" && d.approvalGroupId === "g1");
    assert.deepEqual(first.bookingIds, ["b1", "b2"]);
    assert.deepEqual(first.items.map((i) => i.targetName), ["Hall", "Chapel"]);
  });

  it("skips rows without an approval group and appends quantity to the name", () => {
    const digests = ApprovalHelper.buildDigests([
      { id: "b1", churchId: "c1", roomId: "r1", roomName: "No group", eventTitle: "A", eventStart: new Date() },
      { id: "b2", churchId: "c1", resourceId: "res1", resourceApprovalGroupId: "g1", resourceName: "Chairs", quantity: 40, eventTitle: "B", eventStart: new Date() }
    ]);
    assert.equal(digests.length, 1);
    assert.equal(digests[0].items[0].targetName, "Chairs × 40");
  });
});
