import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Visit } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const emit = mock.fn();
const gateway = { loadNotAuthorizedPickups: mock.fn(async (_churchId: string, _personIds: string[]) => [{ name: "Rick Sanders", personId: "rick" }]) };
mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", checkin: "c", view: "v" } } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit } } });
mock.module("../../helpers/index.js", { exports: { SecurityCodeHelper: {}, CheckinGateHelper: {}, CheckinTimeZoneHelper: {} } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });

const { VisitController } = await import("../VisitController.js");

const checkout = mock.fn(async (..._args: unknown[]) => {});
const loadByIds = mock.fn(async (_churchId: string, ids: string[]): Promise<Visit[]> => ids.map((id) => ({ id, personId: "child-" + id })));
const controller = Object.assign(new VisitController(), {
  repos: { visit: { checkout, loadByIds, convertAllToModel: (_c: string, rows: Visit[]) => rows } },
  actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => action({ churchId: "c1", id: "u1", apiName: "B1Station", checkAccess: () => true }),
  json: (obj: unknown, status: number) => ({ obj, status })
});
const post = (body: { visitIds: string[]; checkedOutBy?: string; checkedOutById?: string }) =>
  controller.checkout({ body } as express.Request<{}, {}, typeof body>, {} as express.Response) as Promise<{ status?: number; obj?: unknown }>;

describe("checkout compares who is picking up with the household's list", () => {
  beforeEach(() => { [checkout, emit, loadByIds, gateway.loadNotAuthorizedPickups].forEach((fn) => fn.mock.resetCalls()); });

  for (const [label, body] of [
    ["the same name", { checkedOutBy: "Rick Sanders" }],
    ["a near spelling", { checkedOutBy: "rik sanders" }],
    ["the same person under another name", { checkedOutBy: "Uncle R", checkedOutById: "rick" }]
  ] as const) {
    it("refuses " + label + " and saves nothing", async () => {
      const result = await post({ visitIds: ["v1", "v2"], ...body });
      assert.equal(result.status, 409);
      assert.deepEqual(result.obj, { error: "Not authorized for pickup", notAuthorized: true });
      assertCalledWith(gateway.loadNotAuthorizedPickups, "c1", ["child-v1", "child-v2"]);
      assert.equal(checkout.mock.callCount(), 0);
      assert.equal(emit.mock.callCount(), 0);
    });
  }

  it("lets anyone else collect the child", async () => {
    await post({ visitIds: ["v1"], checkedOutBy: "Grandma Edna", checkedOutById: "edna" });
    assertCalledWith(checkout, "c1", ["v1"], "Grandma Edna", "edna");
  });

  it("lets staff override, and records who did", async () => {
    await post({ visitIds: ["v1"], checkedOutBy: "OVERRIDE: Rick Sanders", checkedOutById: "rick" });
    assertCalledWith(checkout, "c1", ["v1"], "OVERRIDE: Rick Sanders [station u1]", "rick");
  });

  it("still accepts a checkout with no name", async () => {
    await post({ visitIds: ["v1"] });
    assert.equal(checkout.mock.callCount(), 1);
  });
});
