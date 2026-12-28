import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Event } from "../../models/index.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

const mockGateway = { loadGroupMembersForPerson: mock.fn(async (): Promise<unknown[]> => []), loadActiveGroupIds: mock.fn(async (_c: string, ids: string[]) => ids) };
const NotificationService = { createNotifications: mock.fn() };
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/IcsWriter.js", { exports: { IcsWriter: { createEvents: mock.fn() } } });
mock.module("../../helpers/index.js", {
  exports: {
    CalendarHelper: { addExceptionDates: mock.fn(async (events: { exceptionDates?: string[] }[]) => events.forEach((e) => { e.exceptionDates = ["2026-10-25"]; })) },
    HolidayHelper: { getHolidays: mock.fn() },
    Permissions: { content: { edit: "contentEdit" }, calendars: { admin: "calendarsAdmin" } }
  }
});
mock.module("../../helpers/ApprovalHelper.js", { exports: { ApprovalHelper: { determineStatus: mock.fn(() => "pending") } } });
mock.module("../../helpers/ConflictHelper.js", { exports: { ConflictHelper: { findConflicts: mock.fn() } } });
mock.module("../../helpers/IcsHelper.js", { exports: { IcsHelper: { parseEvents: mock.fn() } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => mockGateway } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService } });

const { EventController } = await import("../EventController.js");

const req = {} as express.Request;
const res = {} as express.Response;

function makeRepos(event: Event) {
  return { event: { load: mock.fn(async () => ({ ...event })), save: mock.fn(async (e: Event) => e) } };
}

function wire(repos: ReturnType<typeof makeRepos>) {
  const controller = new EventController();
  const au = { churchId: "c1", personId: "p1", checkAccess: (perm: string) => perm === "calendarsAdmin" };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

describe("reversing an event request decision", () => {
  beforeEach(() => NotificationService.createNotifications.mock.resetCalls());

  it("rejecting an approved event takes it back off the public calendar", async () => {
    const repos = makeRepos({ id: "e1", churchId: "c1", title: "Picnic", requestedBy: "p2", approvalStatus: "approved", visibility: "public" });
    await wire(repos).reject("e1", req, res);
    assertCalledWithMatching(repos.event.save, { approvalStatus: "rejected", visibility: "private" });
    assert.equal(NotificationService.createNotifications.mock.callCount(), 1);
  });

  it("approving a rejected event publishes it", async () => {
    const repos = makeRepos({ id: "e1", churchId: "c1", title: "Picnic", requestedBy: "p2", approvalStatus: "rejected", visibility: "private" });
    await wire(repos).approve("e1", req, res);
    assertCalledWithMatching(repos.event.save, { approvalStatus: "approved", visibility: "public" });
    assert.equal(NotificationService.createNotifications.mock.callCount(), 1);
  });
});

// #1508: the approvals History shows who decided an event request and when.
describe("recording who decided an event request", () => {
  it("approving stores the approver and the decision time", async () => {
    const repos = makeRepos({ id: "e1", churchId: "c1", title: "Picnic", requestedBy: "p2", approvalStatus: "pending" });
    await wire(repos).approve("e1", req, res);
    const saved = repos.event.save.mock.calls[0].arguments[0];
    assert.equal(saved.resolvedBy, "p1");
    assert.ok(saved.resolvedDate instanceof Date);
  });

  it("rejecting stores the rejecter and the decision time", async () => {
    const repos = makeRepos({ id: "e1", churchId: "c1", title: "Picnic", requestedBy: "p2", approvalStatus: "pending" });
    await wire(repos).reject("e1", req, res);
    const saved = repos.event.save.mock.calls[0].arguments[0];
    assert.equal(saved.resolvedBy, "p1");
    assert.ok(saved.resolvedDate instanceof Date);
  });
});
