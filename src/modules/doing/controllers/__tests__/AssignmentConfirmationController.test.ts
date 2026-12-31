import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { interfaces } from "inversify-express-utils";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { Assignment } from "../../models/index.js";
import { assertCalledWith, objectContains } from "../../../../__tests__/assertHelpers.js";

const loadActFor = mock.fn(async (): Promise<{ id: string; name: string }[]> => [{ id: "kid", name: "Emma" }]);
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadActFor }) } });
const session = { user: { details: { tokenType: "session" } } } as unknown as interfaces.HttpContext;
const oauth = { user: { details: { tokenType: "oauth" } } } as unknown as interfaces.HttpContext;
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: { canEditPosition: async () => true }, Permissions: { plans: { edit: { contentType: "Plans", action: "Edit" } } } } });
const publish = mock.fn((..._args: unknown[]) => undefined);
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: (...args: unknown[]) => publish(...args) } } });
const notifyLeadersOfResponse = mock.fn();
mock.module("../../helpers/PlanHelper.js", { exports: { PlanHelper: { autoReplaceDeclined: mock.fn(), notifyLeadersOfResponse } } });
mock.module("../../helpers/SignupDeadlineHelper.js", { exports: { SignupDeadlineHelper: {} } });
mock.module("../../helpers/ServingFeedHelper.js", { exports: { ServingFeedHelper: {} } });
const verify = mock.fn((..._args: unknown[]): unknown => undefined);
mock.module("../../helpers/ReminderTokenHelper.js", { exports: { ReminderTokenHelper: { verify: (...args: unknown[]) => verify(...args) } } });

const { AssignmentController } = await import("../AssignmentController.js");

const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// expect(fn).toHaveBeenCalledWith(a, b, expect.objectContaining(obj))
const calledWithEventContaining = (event: string, expected: object) => publish.mock.calls.some(c => c.arguments.length === 3 && c.arguments[0] === "c1" && c.arguments[1] === event && objectContains(c.arguments[2], expected));

function fixture() {
  const assignment = { id: "a1", churchId: "c1", personId: "p1", positionId: "pos1", status: "Unconfirmed" };
  const plan = { id: "plan1", churchId: "c1", serviceDate: new Date(2030, 3, 7), prepared: false };
  const repos = { assignment: { reacceptIfOpen: mock.fn(async () => false), load: mock.fn(async () => assignment), save: mock.fn(async (a: Assignment) => a), replacePerson: mock.fn(async (_old: Assignment, a: Assignment) => ({ ...a, id: "new1", status: "Unconfirmed", notified: undefined })), delete: mock.fn() }, position: { load: async () => ({ id: "pos1", planId: "plan1" }) }, plan: { load: async () => plan } };
  // respond() loads repos itself via the protected getRepos.
  class TestController extends AssignmentController {
    protected async getRepos<T>(): Promise<T> { return repos as T; }
  }
  const controller = new TestController();
  Object.assign(controller, { httpContext: session });
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_r, _s, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  const response = Object.assign({} as express.Response, { status: mock.fn(function (this: unknown) { return this; }), send: mock.fn() });
  return { controller, repos, assignment, plan, response };
}
beforeEach(() => {
  publish.mock.resetCalls(); verify.mock.resetCalls();
  verify.mock.mockImplementation(() => ({ assignmentId: "a1", churchId: "c1", action: "accept", request: { personId: "p1", positionId: "pos1", planId: "plan1", serviceDate: "2030-04-07" } }));
});
for (const action of ["accept", "decline"] as const) {
  it(`publishes the signed-in ${action} response for the exact assignment`, async () => {
    const f = fixture(); await f.controller[action]("a1", req({}), res);
    assert.ok(calledWithEventContaining("assignment.updated", { id: "a1", status: action === "accept" ? "Accepted" : "Declined" }));
  });
}
for (const action of ["accept", "decline"] as const) {
  it(`lets a parent ${action} for their child and names the parent to the leaders`, async () => {
    const f = fixture(); f.assignment.personId = "kid";
    await f.controller[action]("a1", req({}), res);
    assert.equal(f.repos.assignment.save.mock.callCount(), 1);
    assert.equal(notifyLeadersOfResponse.mock.calls.at(-1).arguments[3], "p1");
  });
  it(`refuses to ${action} for someone else, or for a child through a connected app`, async () => {
    const f = fixture(); f.assignment.personId = "stranger";
    await assert.rejects(f.controller[action]("a1", req({}), res) as Promise<unknown>, /Invalid Assignment/);
    f.assignment.personId = "kid"; Object.assign(f.controller, { httpContext: oauth });
    await assert.rejects(f.controller[action]("a1", req({}), res) as Promise<unknown>, /Invalid Assignment/);
    assert.equal(f.repos.assignment.save.mock.callCount(), 0);
  });
}
it("publishes a signed public reply but does not mutate on a link scanner GET", async () => {
  const f = fixture(); await f.controller.respondConfirm(req({ query: { token: "synthetic" } }), f.response);
  assert.equal(f.repos.assignment.save.mock.callCount(), 0); assert.equal(publish.mock.callCount(), 0);
  await f.controller.respondSubmit(req({ query: { token: "synthetic" } }), f.response);
  assert.ok(calledWithEventContaining("assignment.updated", { id: "a1", status: "Accepted" }));
});
for (const kind of ["person", "date", "draft"]) {
  it(`rejects a stale signed confirmation link after a ${kind} change`, async () => {
    const f = fixture(); if (kind === "person") f.assignment.personId = "p2"; if (kind === "date") f.plan.serviceDate = new Date(2030, 3, 14); if (kind === "draft") f.plan.prepared = true;
    await f.controller.respondSubmit(req({ query: { token: "synthetic" } }), f.response);
    assertCalledWith(f.response.status, 400); assert.equal(f.repos.assignment.save.mock.callCount(), 0);
  });
}
it("publishes administrative status changes and removals in the authenticated church", async () => {
  const f = fixture(); await f.controller.save(req({ body: [{ ...f.assignment, churchId: "forged", status: "Declined" }] }), f.response);
  assert.ok(calledWithEventContaining("assignment.updated", { churchId: "c1", status: "Declined" }));
  await f.controller.delete("a1", req({}), f.response); assertCalledWith(publish, "c1", "assignment.destroyed", { id: "a1" });
});

describe("decline reason", () => {
  it("saves a trimmed, single-line reason capped at 255 characters", async () => {
    const f = fixture();
    await f.controller.decline("a1", req({ body: { declineReason: "  Out of town\r\nthat week " + "x".repeat(400) } }), res);
    const saved = f.repos.assignment.save.mock.calls[0].arguments[0] as Assignment;
    assert.equal(saved.status, "Declined");
    assert.match(saved.declineReason, /^Out of town that week x+$/);
    assert.equal(saved.declineReason.length, 255);
  });

  it("stores no reason when the volunteer leaves it blank", async () => {
    const f = fixture();
    await f.controller.decline("a1", req({ body: { declineReason: "   " } }), res);
    assert.equal((f.repos.assignment.save.mock.calls[0].arguments[0] as Assignment).declineReason, null);
  });

  it("offers a reason field on the emailed decline page and saves it on submit", async () => {
    verify.mock.mockImplementation(() => ({ assignmentId: "a1", churchId: "c1", action: "decline", request: { personId: "p1", positionId: "pos1", planId: "plan1", serviceDate: "2030-04-07" } }));
    const f = fixture();
    await f.controller.respondConfirm(req({ query: { token: "synthetic" } }), f.response);
    assert.ok((f.response.send.mock.calls[0].arguments[0] as string).includes('name="reason"'));
    await f.controller.respondSubmit(req({ query: { token: "synthetic" }, body: { reason: " Sick " } }), f.response);
    assert.ok(f.repos.assignment.save.mock.calls.some(c => c.arguments.length === 1 && objectContains(c.arguments[0], { status: "Declined", declineReason: "Sick" })));
  });

  it("reads the reason from the raw urlencoded body Lambda leaves as a string", async () => {
    verify.mock.mockImplementation(() => ({ assignmentId: "a1", churchId: "c1", action: "decline", request: { personId: "p1", positionId: "pos1", planId: "plan1", serviceDate: "2030-04-07" } }));
    const f = fixture();
    await f.controller.respondSubmit(req({ query: { token: "synthetic" }, body: "reason=Out+of+town%21" as unknown as Record<string, unknown> }), f.response);
    assert.ok(f.repos.assignment.save.mock.calls.some(c => c.arguments.length === 1 && objectContains(c.arguments[0], { status: "Declined", declineReason: "Out of town!" })));
  });

  it("does not offer a reason field on the accept page", async () => {
    const f = fixture();
    await f.controller.respondConfirm(req({ query: { token: "synthetic" } }), f.response);
    assert.ok(!(f.response.send.mock.calls[0].arguments[0] as string).includes('name="reason"'));
  });
});

describe("decline reason visibility", () => {
  const rows = [
    { id: "a1", personId: "p1", status: "Declined", declineReason: "Mine" },
    { id: "a2", personId: "p2", status: "Declined", declineReason: "Private to p2" }
  ];
  const asViewer = (f: ReturnType<typeof fixture>, canEditPlans: boolean) => {
    f.controller.actionWrapper = async (_r, _s, action) => action({ churchId: "c1", personId: "p1", checkAccess: () => canEditPlans } as unknown as AuthenticatedUser);
    (f.repos.assignment as Record<string, unknown>).loadByPlanId = mock.fn(async () => rows.map((r) => ({ ...r })));
  };

  it("hides other volunteers' reasons from a plan's assignment list for a member", async () => {
    const f = fixture(); asViewer(f, false);
    const result = await f.controller.getForPlan("plan1", req({}), res) as Assignment[];
    assert.equal(result.find((a) => a.id === "a1")?.declineReason, "Mine");
    assert.equal(result.find((a) => a.id === "a2")?.declineReason, null);
  });

  it("shows every reason to a plan editor", async () => {
    const f = fixture(); asViewer(f, true);
    const result = await f.controller.getForPlan("plan1", req({}), res) as Assignment[];
    assert.equal(result.find((a) => a.id === "a2")?.declineReason, "Private to p2");
  });
});

it("declines reacceptance after replacement from either the app or signed email", async () => {
  const f = fixture();
  f.assignment.status = "Declined";
  const result = await f.controller.accept("a1", req({}), res) as { status: number };
  assert.equal(result.status, 409);
  await f.controller.respondSubmit(req({ query: { token: "synthetic" } }), f.response);
  assertCalledWith(f.response.status, 409);
  assert.equal(f.repos.assignment.reacceptIfOpen.mock.callCount(), 2);
  assert.equal(f.repos.assignment.save.mock.callCount(), 0);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(f.assignment.status, "Declined");
});

it("publishes a successful reacceptance without a second write", async () => {
  const f = fixture();
  f.assignment.status = "Declined";
  f.repos.assignment.reacceptIfOpen.mock.mockImplementation(async () => true);
  await f.controller.accept("a1", req({}), res);
  assert.equal(f.repos.assignment.save.mock.callCount(), 0);
  assert.ok(calledWithEventContaining("assignment.updated", { id: "a1", status: "Accepted" }));
});
it("starts over when a different person is put in the slot, and only then", async () => {
  const f = fixture(); f.assignment.status = "Accepted";
  await f.controller.save(req({ body: [{ ...f.assignment, notified: "2030-04-01T00:00:00Z" }] }), res);
  assert.equal(f.repos.assignment.replacePerson.mock.callCount(), 0);
  assert.equal(f.repos.assignment.save.mock.callCount(), 1);
  const result = await f.controller.save(req({ body: [{ ...f.assignment, personId: "p2" }] }), res);
  assert.equal(f.repos.assignment.save.mock.callCount(), 1);
  assert.ok(objectContains((result as object[])[0], { id: "new1", personId: "p2", status: "Unconfirmed" }));
  assert.ok(calledWithEventContaining("assignment.destroyed", { id: "a1" }));
  assert.ok(calledWithEventContaining("assignment.updated", { id: "new1", personId: "p2" }));
});
