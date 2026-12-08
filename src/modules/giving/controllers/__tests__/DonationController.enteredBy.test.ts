import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Donation } from "../../models/index.js";
import type { DonationController as DonationControllerType } from "../DonationController.js";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("@churchapps/helpers", { exports: { CurrencyHelper: { convertAmount: (amount: number) => amount } } });
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { viewSummary: "vs", view: "v", edit: "e", enter: "n" } } } });

const { DonationController } = await import("../DonationController.js");

const save = (controller: DonationControllerType, body: Donation[]) => controller.save({ body } as express.Request, {} as express.Response);

// Counting teams need to know who typed in a gift. The server stamps it from the signed-in person, so a client can't name someone else.
function make() {
  const repos = {
    donation: {
      save: mock.fn(async (d: Donation) => d),
      convertAllToModel: (_c: string, d: Donation[]) => d
    }
  };
  const au = { id: "U1", churchId: "c1", personId: "p1", checkAccess: (p: string) => p === "e" };
  const controller = new DonationController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("POST /donations enteredBy", () => {
  it("stamps a new gift with the signed-in person", async () => {
    const { controller, repos } = make();
    await save(controller, [{ batchId: "b1", amount: 10 }]);
    assert.equal(repos.donation.save.mock.calls[0].arguments[0].enteredBy, "p1");
  });

  it("replaces a client-sent enteredBy on a new gift", async () => {
    const { controller, repos } = make();
    await save(controller, [{ batchId: "b1", amount: 10, enteredBy: "someoneElse" }]);
    assert.equal(repos.donation.save.mock.calls[0].arguments[0].enteredBy, "p1");
  });

  it("does not pass enteredBy to the repo when editing a gift", async () => {
    const { controller, repos } = make();
    await save(controller, [{ id: "d1", batchId: "b1", amount: 20, enteredBy: "someoneElse" }]);
    assert.ok(!("enteredBy" in repos.donation.save.mock.calls[0].arguments[0]));
  });
});
