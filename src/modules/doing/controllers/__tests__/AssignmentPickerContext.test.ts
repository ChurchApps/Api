import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith, objectContains } from "../../../../__tests__/assertHelpers.js";

const canEditPosition = mock.fn(async (..._args: unknown[]) => true);
const loadPickerContext = mock.fn(async (..._args: unknown[]) => ({ lastServed: [{ personId: "p2", serviceDate: "2026-11-22" }], sameDay: [] }));
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
// Permissions: a stub for a name the loaded files import (Jest left it undefined).
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: { canEditPosition }, Permissions: undefined } });
mock.module("../../helpers/PlanHelper.js", { exports: { PlanHelper: { loadPickerContext } } });
mock.module("../../helpers/ReminderTokenHelper.js", { exports: { ReminderTokenHelper: {} } });
mock.module("../../helpers/SignupDeadlineHelper.js", { exports: { SignupDeadlineHelper: {} } });
mock.module("../../helpers/ServingFeedHelper.js", { exports: { ServingFeedHelper: {} } });

const { AssignmentController } = await import("../AssignmentController.js");

const req = { query: {} } as express.Request<{}, {}, null>;
const res = {} as express.Response;

function makeController() {
  const controller = new AssignmentController();
  controller.repos = {} as Repos;
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  return controller;
}

describe("GET /doing/assignments/picker/:positionId", () => {
  beforeEach(() => {
    canEditPosition.mock.resetCalls(); canEditPosition.mock.mockImplementation(async () => true);
    loadPickerContext.mock.resetCalls();
  });

  it("loads the picker data for the caller's church once they can edit the position", async () => {
    const controller = makeController();
    const result = await controller.getPickerContext("pos1", req, res);
    assert.ok(canEditPosition.mock.calls.some(c => c.arguments.length === 2 && objectContains(c.arguments[0], { churchId: "c1" }) && c.arguments[1] === "pos1"));
    assertCalledWith(loadPickerContext, "c1", "pos1", controller.repos);
    assert.deepEqual(result, { lastServed: [{ personId: "p2", serviceDate: "2026-11-22" }], sameDay: [] });
  });

  it("refuses a caller who can't edit the position", async () => {
    canEditPosition.mock.mockImplementation(async () => false);
    const result = await makeController().getPickerContext("pos1", req, res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(loadPickerContext.mock.callCount(), 0);
  });
});
