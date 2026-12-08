import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Session, VisitSession } from "../../models/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class {} } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { view: "v" } }, Environment: {} } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("axios", { exports: { default: { get: mock.fn() } } });
const gateway = { loadPeople: mock.fn(async () => [{ id: "mom", displayName: "Mary Smith" }]) };
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });

const { toSessionDownloadRow, VisitSessionController } = await import("../VisitSessionController.js");

const session = { id: "s1", groupId: "g1", sessionDate: new Date("2026-01-04") } as Session;
const member = { personId: "p1", displayName: "Tommy Smith" };

describe("toSessionDownloadRow", () => {
  it("carries check-in time, checked-in-by, check-out time, picked-up-by and type for a present member", () => {
    const checkinTime = new Date("2026-01-04T08:45:00");
    const checkoutTime = new Date("2026-01-04T10:15:00");
    const vs: VisitSession = { id: "vs1", visitId: "v1", sessionId: "s1", visit: { id: "v1", personId: "p1", checkinType: "guest", checkinTime, checkoutTime, checkedOutBy: "Jane Smith", checkedInById: "mom", checkedInBy: "Mary Smith" } };
    assert.deepEqual(toSessionDownloadRow(member, session, vs), {
      id: "vs1",
      personId: "p1",
      visitId: "v1",
      sessionDate: session.sessionDate,
      personName: "Tommy Smith",
      status: "present",
      checkinTime,
      checkoutTime,
      checkedOutBy: "Jane Smith",
      checkedInBy: "Mary Smith",
      checkinType: "guest"
    });
  });

  it("leaves the check-in columns blank for an absent member", () => {
    const row = toSessionDownloadRow(member, session);
    assertObjectContains(row, { id: "", visitId: "", status: "absent", checkinTime: null, checkoutTime: null, checkedOutBy: "", checkedInBy: "", checkinType: "" });
  });

  it("leaves check-out blank for a member still checked in", () => {
    const vs: VisitSession = { id: "vs1", visitId: "v1", visit: { personId: "p1", checkinTime: new Date("2026-01-04T08:45:00") } };
    const row = toSessionDownloadRow(member, session, vs);
    assert.equal(row.checkoutTime, null);
    assert.equal(row.checkedOutBy, "");
  });
});

describe("VisitSessionController.getAll checked in by", () => {
  it("names the adult who checked each visit in", async () => {
    const visitSessions: VisitSession[] = [
      { id: "vs1", visitId: "v1", visit: { id: "v1", personId: "p1", checkedInById: "mom" } },
      { id: "vs2", visitId: "v2", visit: { id: "v2", personId: "p2" } }
    ];
    const au = { churchId: "c1", leaderGroupIds: [] as string[], checkAccess: () => true };
    const controller = Object.assign(new VisitSessionController(), {
      repos: { session: { load: mock.fn(async () => session) }, visitSession: { loadForSession: mock.fn(async () => visitSessions) } },
      actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au)
    });
    const result = (await controller.getAll({ query: { sessionId: "s1" } } as unknown as express.Request, {} as express.Response)) as VisitSession[];
    assertCalledWith(gateway.loadPeople, "c1", ["mom"]);
    assert.equal(result[0].visit.checkedInBy, "Mary Smith");
    assert.equal(result[1].visit.checkedInBy, undefined);
  });
});
