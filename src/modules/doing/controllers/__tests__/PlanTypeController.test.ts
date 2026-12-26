import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { Plan, PlanItem } from "../../models/index.js";
import type { LessonTrimKeep, LessonTrimResult } from "../../helpers/LessonTrimHelper.js";
import { assertCalledWith, callArgs } from "../../../../__tests__/assertHelpers.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const canEditPlanType = mock.fn(async () => true);
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: { canEditPlanType, canEditMinistry: async (_au: unknown, id: string) => id === "mine" } } });
const applyMock = mock.fn(async (_r: Repos, _c: string, plan: Plan, _opts?: { force?: boolean }): Promise<LessonTrimResult> => ({ planId: plan.id, warning: null }));
const loadInstructions = mock.fn(async () => null);
const capture = mock.fn((rows: PlanItem[], plan: Plan) => ({ providerId: plan.providerId, savedFromPlanId: plan.id, keep: rows.map((r) => ({ section: r.label, sectionIndex: r.providerContentPath })) }));
mock.module("../../helpers/LessonTrimHelper.js", {
  exports: {
    LessonTrimHelper: {
      loadInstructions,
      capture,
      apply: (...args: [Repos, string, Plan, { force?: boolean }?]) => applyMock(...args)
    }
  }
});

const { PlanTypeController } = await import("../PlanTypeController.js");

// jest.clearAllMocks(): forget the calls recorded on the module-level mocks.
const clearAllMocks = () => [canEditPlanType, applyMock, loadInstructions, capture].forEach((fn) => fn.mock.resetCalls());

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockRepos = Record<string, Record<string, Mock<(...args: any[]) => any>>>;
type JsonOut = { obj: unknown; status: number };
type TrimResponse = { keep: LessonTrimKeep[]; upcoming?: { planId: string }[]; applied?: LessonTrimResult[] };
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(repos: MockRepos) {
  const controller = new PlanTypeController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  return controller;
}

describe("PlanTypeController.delete", () => {
  let repos: MockRepos;

  beforeEach(() => {
    clearAllMocks();
    repos = { planType: { delete: mock.fn() } };
  });

  it("deletes the plan type", async () => {
    await makeController(repos).delete("pt1", req({}), res);
    assertCalledWith(repos.planType.delete, "c1", "pt1");
  });

  it("deletes nothing when the caller cannot edit the plan type", async () => {
    canEditPlanType.mock.mockImplementationOnce(async () => false);
    const result = (await makeController(repos).delete("pt1", req({}), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.planType.delete.mock.callCount(), 0);
  });
});

describe("PlanTypeController.saveLessonTrim", () => {
  const future = new Date(Date.now() + 7 * 86400000);
  const past = new Date(Date.now() - 7 * 86400000);
  const plans: Plan[] = [
    { id: "P1", planTypeId: "pt1", providerId: "gocurriculum", providerPlanId: "/el/a", serviceDate: future },
    { id: "P2", planTypeId: "pt1", providerId: "gocurriculum", providerPlanId: "/el/b", serviceDate: future },
    { id: "P3", planTypeId: "pt1", providerId: "gocurriculum", providerPlanId: "/el/c", serviceDate: past },
    { id: "P4", planTypeId: "pt1", serviceDate: future }
  ];
  let repos: MockRepos;
  beforeEach(() => {
    clearAllMocks();
    repos = {
      plan: { load: mock.fn(async (_c: string, id: string) => plans.find((p) => p.id === id)), loadByPlanTypeId: mock.fn(async () => plans) },
      planItem: { loadForPlan: mock.fn(async () => [{ label: "Opening", providerId: "gocurriculum", providerContentPath: "0", itemType: "providerSection" }]) },
      planType: { updateLessonTrim: mock.fn() }
    };
  });
  const call = (body: { fromPlanId?: string; applyUpcoming?: boolean; preview?: boolean }) => makeController(repos).saveLessonTrim("pt1", req({ body }), res);

  it("previews the kept parts and the upcoming lessons without saving", async () => {
    const result = (await call({ fromPlanId: "P1", preview: true })) as TrimResponse;
    assert.deepEqual(result.keep, [{ section: "Opening", sectionIndex: "0" }]);
    assert.deepEqual(result.upcoming.map((p) => p.planId), ["P2"]);
    assert.equal(repos.planType.updateLessonTrim.mock.callCount(), 0);
  });

  it("saves the trim on the plan type and re-trims upcoming lessons when asked", async () => {
    const result = (await call({ fromPlanId: "P1", applyUpcoming: true })) as TrimResponse;
    assert.ok(callArgs(repos.planType.updateLessonTrim).some((a) => a.length === 3 && a[0] === "c1" && a[1] === "pt1" && typeof a[2] === "string" && a[2].includes("\"section\":\"Opening\"")));
    assert.equal(applyMock.mock.callCount(), 1);
    assert.equal(applyMock.mock.calls[0].arguments[2].id, "P2");
    assert.deepEqual(applyMock.mock.calls[0].arguments[3], { force: true });
    assert.deepEqual(result.applied, [{ planId: "P2", warning: null }]);
  });

  it("rejects a plan that is not a lesson in this plan type", async () => {
    const result = (await call({ fromPlanId: "P4" })) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.planType.updateLessonTrim.mock.callCount(), 0);
  });
});

describe("PlanTypeController.save body shape", () => {
  // Prod 2026-12-11: POST /doing/planTypes with a single object answered 500 (req.body is not iterable).
  it("answers 400 when the body is not an array", async () => {
    clearAllMocks();
    const repos: MockRepos = { planType: { load: mock.fn(), save: mock.fn() } };
    const result = (await makeController(repos).save(req({ body: { name: "Sunday" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.planType.save.mock.callCount(), 0);
  });
});

describe("PlanTypeController.save", () => {
  it("does not let someone take a plan type from a ministry they cannot edit", async () => {
    const save = mock.fn(async (p: unknown) => p);
    const repos: MockRepos = { planType: { load: mock.fn(async (_c: string, id: string) => ({ id, ministryId: id === "pt1" ? "theirs" : "mine" })), save, convertAllToModel: mock.fn((_c: string, d: unknown) => d) } };
    const result = (await makeController(repos).save(req({ body: [{ id: "pt1", ministryId: "mine" }] }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(save.mock.callCount(), 0);
    await makeController(repos).save(req({ body: [{ id: "pt2", name: "x" }] }), res);
    assert.equal(save.mock.callCount(), 1);
  });
});
