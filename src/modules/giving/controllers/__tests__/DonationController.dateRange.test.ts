import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Donation } from "../../models/index.js";
import type { DonationController as DonationControllerType } from "../DonationController.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("@churchapps/helpers", { exports: { CurrencyHelper: { convertAmount: (amount: number) => amount } } });
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { viewSummary: "vs", view: "v", edit: "e", enter: "n" } } } });

const { DonationController } = await import("../DonationController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;
const get = (controller: DonationControllerType, query: express.Request["query"]) => controller.getAll({ query } as express.Request, res);

// Production: GET /giving/donations (no filter) loaded every donation the church ever recorded. For large churches the
// response passed Lambda's 6MB limit (LAMBDA_RUNTIME 413), so the giving statements pages, which only need one year, failed.
function make() {
  const repos = {
    donation: {
      loadAll: mock.fn(async () => [{ id: "all" }]),
      loadByDateRange: mock.fn(async (..._args: unknown[]) => [{ id: "year" }]),
      convertAllToModel: (_c: string, d: Donation[]) => d
    }
  };
  const au = { id: "U1", churchId: "c1", personId: "p1", checkAccess: (p: string) => p === "v" };
  const controller = new DonationController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("GET /donations date range", () => {
  it("loads only the requested dates when startDate and endDate are given", async () => {
    const { controller, repos } = make();
    const result = await get(controller, { startDate: "2026-01-01", endDate: "2026-12-31" });
    assert.equal(repos.donation.loadAll.mock.callCount(), 0);
    assertCalledWith(repos.donation.loadByDateRange, "c1", "2026-01-01", "2026-12-31");
    assert.deepEqual(result, [{ id: "year" }]);
  });

  it("still loads everything with no filter", async () => {
    const { controller } = make();
    assert.deepEqual(await get(controller, {}), [{ id: "all" }]);
  });

  it("answers 400 for a missing or unparseable date", async () => {
    const { controller, repos } = make();
    assert.equal(((await get(controller, { startDate: "nope", endDate: "2026-12-31" })) as JsonResult).status, 400);
    assert.equal(((await get(controller, { startDate: "2026-01-01" })) as JsonResult).status, 400);
    assert.equal(repos.donation.loadAll.mock.callCount(), 0);
  });
});
