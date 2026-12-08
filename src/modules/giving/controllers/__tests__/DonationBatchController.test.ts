import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { DonationBatch } from "../../models/index.js";
import type { DonationBatchController as DonationBatchControllerType } from "../DonationBatchController.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; json(obj: unknown, status: number) { return { obj, status }; } } } });
// Same-currency totals need no conversion.
mock.module("@churchapps/helpers", { exports: { CurrencyHelper: { convertAmount: (amount: number) => amount } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { viewSummary: "vs", edit: "e" } } } });

const { DonationBatchController } = await import("../DonationBatchController.js");

const get = (controller: DonationBatchControllerType, id: string) => controller.get(id, {} as express.Request, {} as express.Response);

function makeController(batch: DonationBatch | null) {
  const repos = {
    donationBatch: {
      load: mock.fn(async () => batch),
      loadAmountsByCurrency: mock.fn(async () => new Map()),
      // Same field access as DonationBatchRepo.rowToModel, which throws on a null row.
      convertToModel: (_c: string, d: DonationBatch) => ({ id: d.id, name: d.name, batchDate: d.batchDate })
    }
  };
  const controller = new DonationBatchController();
  const au = { churchId: "c1", checkAccess: () => true };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status }),
    loadChurchRates: mock.fn(async () => ({ currency: "usd", rates: {} }))
  });
  return { controller, repos };
}

describe("DonationBatchController.get", () => {
  it("returns 404 for a batch that does not exist", async () => {
    const { controller, repos } = makeController(null);
    const result = await get(controller, "missing");
    assert.deepEqual(result, { obj: {}, status: 404 });
    assert.equal(repos.donationBatch.loadAmountsByCurrency.mock.callCount(), 0);
  });

  it("returns an existing batch with its totals", async () => {
    const { controller } = makeController({ id: "b1", name: "Sunday", batchDate: new Date("2026-09-27") });
    const result = await get(controller, "b1");
    assertObjectContains(result, { id: "b1", name: "Sunday", donationCount: 0 });
  });
});
