import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Visit } from "../../models/index.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const { VisitController } = await import("../VisitController.js");

function visitController(row: Visit | null) {
  return Object.assign(new VisitController(), {
    repos: { visit: { load: async () => row, convertToModel: (_churchId: string, data: Visit) => ({ id: data.id }) } },
    actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => action({ churchId: "c1", checkAccess: () => true }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
}
const get = (row: Visit | null) => visitController(row).get("v1", {} as express.Request<{}, {}, null>, {} as express.Response);

// Production log: GET /attendance/visits/:id returned 500 for a visit that does not exist.
describe("VisitController.get", () => {
  it("returns 404 for an unknown visit", async () => {
    assert.deepEqual(await get(null), { obj: {}, status: 404 });
  });

  it("returns a visit that exists", async () => {
    assert.deepEqual(await get({ id: "v1" }), { id: "v1" });
  });
});
