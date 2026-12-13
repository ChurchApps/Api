import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: {}, Permissions: {} } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ id: "c1", timeZone: "America/Chicago" }) }) } });
mock.module("../../helpers/PlanHelper.js", { exports: { PlanHelper: {} } });
mock.module("../../helpers/ReminderTokenHelper.js", { exports: { ReminderTokenHelper: {} } });
mock.module("../../helpers/ServingFeedHelper.js", { exports: { ServingFeedHelper: {} } });

import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { Assignment } from "../../models/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";
const { AssignmentController } = await import("../AssignmentController.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockRepos = Record<string, Record<string, Mock<(...args: any[]) => any>>>;
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(repos: MockRepos) {
  const controller = new AssignmentController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  return controller;
}

// Issue #1325: the deadline counted back from midnight UTC on the service date, so a
// Sunday 10:00 Central service with a 2-hour deadline closed on Saturday evening.
describe("AssignmentController signup deadline", () => {
  let repos: MockRepos;

  beforeEach(() => {
    repos = {
      position: { load: mock.fn(async () => ({ id: "pos1", planId: "plan1", allowSelfSignup: true, count: 3 })) },
      plan: { load: mock.fn(async () => ({ id: "plan1", serviceDate: new Date("2026-10-25"), signupDeadlineHours: 2 })) },
      time: { loadByPlanId: mock.fn(async () => [{ id: "t1", planId: "plan1", startTime: new Date("2026-10-25T15:00:00Z"), serviceTimeType: "service" }]) },
      assignment: {
        countByPositionId: mock.fn(async () => ({ cnt: 0 })),
        loadByPlanId: mock.fn(async () => []),
        load: mock.fn(async () => ({ id: "a1", positionId: "pos1", personId: "p1" })),
        save: mock.fn(async (a: Assignment) => ({ ...a, id: "a1" })),
        delete: mock.fn(async () => undefined)
      }
    };
  });

  afterEach(() => mock.timers.reset());

  it("lets a volunteer sign up on the service morning before the deadline", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-25T12:00:00Z") });
    const result = await makeController(repos).signup(req({ body: { positionId: "pos1" } }), res);
    assertObjectContains(result, { id: "a1", positionId: "pos1", status: "Accepted" });
  });

  it("closes signup the given number of hours before the first service time", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-25T13:30:00Z") });
    const result = await makeController(repos).signup(req({ body: { positionId: "pos1" } }), res);
    assert.deepEqual(result, { obj: { errors: ["Signup deadline has passed"] }, status: 400 });
    assert.equal(repos.assignment.save.mock.callCount(), 0);
  });

  it("lets a volunteer remove a signup before the deadline", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-25T12:00:00Z") });
    assert.deepEqual(await makeController(repos).signupRemove("a1", req({ body: null }), res), {});
    assertCalledWith(repos.assignment.delete, "c1", "a1");
  });
});

// Prod 2026-12-12: POST /doing/assignments/signup answered 500 when the volunteer was already signed up (a
// double tap). Expected refusals are 4xx, with the message in errors[0] where B1App's ApiHelper reads it.
describe("AssignmentController signup refusals", () => {
  const position = { id: "pos1", planId: "plan1", allowSelfSignup: true, count: 2 };
  const makeRepos = (opts: { cnt?: number; existing?: Partial<Assignment>[] } = {}): MockRepos => ({
    position: { load: mock.fn(async () => position) },
    plan: { load: mock.fn(async () => ({ id: "plan1", serviceDate: new Date("2026-10-25") })) },
    time: { loadByPlanId: mock.fn(async () => []) },
    assignment: {
      countByPositionId: mock.fn(async () => ({ cnt: opts.cnt ?? 0 })),
      loadByPlanId: mock.fn(async () => opts.existing ?? []),
      save: mock.fn(async (a: Assignment) => ({ ...a, id: "a1" }))
    }
  });

  it("answers 409 when the volunteer is already signed up for the position", async () => {
    const repos = makeRepos({ existing: [{ id: "a0", positionId: "pos1", personId: "p1" }] });
    const result = await makeController(repos).signup(req({ body: { positionId: "pos1" } }), res);
    assert.deepEqual(result, { obj: { errors: ["Already signed up for this position"] }, status: 409 });
    assert.equal(repos.assignment.save.mock.callCount(), 0);
  });

  it("answers 409 when the position is full", async () => {
    const repos = makeRepos({ cnt: 2 });
    const result = await makeController(repos).signup(req({ body: { positionId: "pos1" } }), res);
    assert.deepEqual(result, { obj: { errors: ["Position is full"] }, status: 409 });
  });

  it("answers 400 without a positionId", async () => {
    const result = await makeController(makeRepos()).signup(req({ body: {} }), res);
    assert.deepEqual(result, { obj: { errors: ["positionId is required"] }, status: 400 });
  });
});
