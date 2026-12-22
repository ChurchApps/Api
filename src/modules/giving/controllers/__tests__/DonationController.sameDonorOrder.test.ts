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

// A CSV import posts every row at once. Two rows for one donor (a gift split across funds) must reach the
// Donation trigger in turn, or "Only once per person" and First-Time Donor both pass for each row.
function make() {
  const log: string[] = [];
  const repos = {
    donation: {
      save: mock.fn(async (d: Donation) => {
        log.push("start " + d.amount);
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push("end " + d.amount);
        return d;
      }),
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
  return { controller, log };
}

describe("POST /donations with several gifts", () => {
  it("saves two gifts from the same donor one after the other", async () => {
    const { controller, log } = make();
    const result = await save(controller, [{ batchId: "b1", personId: "donor", amount: 60 }, { batchId: "b1", personId: "donor", amount: 40 }]);
    assert.deepEqual(log, ["start 60", "end 60", "start 40", "end 40"]);
    assert.deepEqual((result as Donation[]).map((d) => d.amount), [60, 40]);
  });

  it("still saves gifts from different donors side by side", async () => {
    const { controller, log } = make();
    await save(controller, [{ batchId: "b1", personId: "donorA", amount: 60 }, { batchId: "b1", personId: "donorB", amount: 40 }]);
    assert.deepEqual(log.slice(0, 2), ["start 60", "start 40"]);
  });

  it("does not queue anonymous gifts behind each other", async () => {
    const { controller, log } = make();
    await save(controller, [{ batchId: "b1", amount: 60 }, { batchId: "b1", personId: "", amount: 40 }]);
    assert.deepEqual(log.slice(0, 2), ["start 60", "start 40"]);
  });
});
