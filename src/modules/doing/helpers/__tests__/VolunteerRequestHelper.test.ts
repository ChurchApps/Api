import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Assignment, Plan } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";

let notify = mock.fn(async (..._args: unknown[]): Promise<unknown> => []);
const publish = mock.fn(async (..._args: unknown[]) => {});
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: (...args: unknown[]) => notify(...args) } } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish } } });
mock.module("../../../../shared/helpers/AppUrlHelper.js", { exports: { AppUrlHelper: { b1AppUrl: (sub: string) => `https://${sub}.example.test` } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ subDomain: "grace" }) }) } });

const { VolunteerRequestHelper } = await import("../VolunteerRequestHelper.js");

let plan: Plan;
let assignments: Assignment[];
let repos: Repos;
const send = () => VolunteerRequestHelper.send("c1", "plan1", "editor1", repos);
const notified = () => assignments.filter((a) => a.notified).map((a) => a.id);

beforeEach(() => {
  notify = mock.fn(async (..._args: unknown[]): Promise<unknown> => []);
  plan = { id: "plan1", name: "Sunday", prepared: false };
  assignments = [
    { id: "a1", positionId: "pos1", personId: "p1", status: "Unconfirmed" },
    { id: "a2", positionId: "pos2", personId: "p1", status: "Unconfirmed" },
    { id: "a3", positionId: "pos1", personId: "p2", status: "Unconfirmed" },
    { id: "a4", positionId: "pos1", personId: "p3", status: "Declined" },
    { id: "a5", positionId: "pos1", personId: "p4", status: "Accepted", notified: new Date() }
  ];
  const locks = new Set<string>();
  repos = {
    plan: { load: async (c: string, id: string) => c === "c1" && id === "plan1" ? plan : null },
    position: { loadByPlanId: async () => [{ id: "pos1", name: "Usher" }, { id: "pos2", name: "Greeter" }] },
    assignment: {
      loadByPlanId: async () => structuredClone(assignments),
      load: async (_c: string, id: string) => assignments.find((a) => a.id === id),
      markNotified: async (_c: string, ids: string[]) => { assignments.forEach((a) => { if (ids.includes(a.id)) a.notified = new Date(); }); }
    },
    task: {
      withAssignmentLock: async (_c: string, key: string, action: () => Promise<unknown>) => {
        if (locks.has(key)) return null;
        locks.add(key);
        try { return await action(); } finally { locks.delete(key); }
      }
    }
  } as unknown as Repos;
});

describe("VolunteerRequestHelper.send", () => {
  it("asks each person on the plan who has not been asked, once, and marks them notified", async () => {
    assert.deepEqual(await send(), { sent: 2, failed: [], unsaved: [] });
    assert.deepEqual(notify.mock.calls.map((c) => c.arguments), [
      [
        ["p1"], "c1", "assignment", "plan1", "Volunteer Requests: Sunday - Usher, Greeter. Please log in and confirm.", "https://grace.example.test/mobile/plans/plan1", "editor1", { includeParents: true }
      ],
      [
        ["p2"], "c1", "assignment", "plan1", "Volunteer Requests: Sunday - Usher. Please log in and confirm.", "https://grace.example.test/mobile/plans/plan1", "editor1", { includeParents: true }
      ]
    ]);
    assert.deepEqual(notified(), ["a1", "a2", "a3", "a5"]);
    assert.deepEqual(await send(), { sent: 0, failed: [], unsaved: [] });
  });

  it("leaves a person whose request failed pending for the next try", async () => {
    notify.mock.mockImplementation(async (ids: unknown) => { if ((ids as string[])[0] === "p1") throw new Error("offline"); return []; });
    assert.deepEqual(await send(), { sent: 1, failed: ["p1"], unsaved: [] });
    assert.deepEqual(notified(), ["a3", "a5"]);
  });

  it("says when a request went out but could not be recorded", async () => {
    repos.assignment.markNotified = async () => { throw new Error("offline"); };
    assert.deepEqual((await send()).unsaved.sort(), ["p1", "p2"]);
  });

  it("sends one request when two editors press Notify together", async () => {
    await Promise.all([send(), send()]);
    assert.equal(notify.mock.callCount(), 2);
  });

  it("refuses drafts and plans with a confirmation workflow, and finds no plan in another church", async () => {
    plan.prepared = true;
    await assert.rejects(send(), /Publish the plan/);
    plan.prepared = false;
    plan.confirmationWorkflowId = "wf1";
    await assert.rejects(send(), /confirmation workflow/);
    assert.equal(await VolunteerRequestHelper.send("c2", "plan1", "editor1", repos), null);
    assert.equal(notify.mock.callCount(), 0);
  });
});
