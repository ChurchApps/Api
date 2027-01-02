import "reflect-metadata";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Donation } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("@churchapps/helpers", { exports: { CurrencyHelper: { convertAmount: (amount: number) => amount } } });
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { viewSummary: "vs", view: "v", edit: "e", enter: "n" } } } });

const { DonationController } = await import("../DonationController.js");

function make() {
  const repos = {
    donation: {
      loadByPersonId: mock.fn(async (..._args: unknown[]) => [] as Donation[]),
      convertAllToModel: (_c: string, d: Donation[]) => d
    }
  };
  const au = { id: "U1", churchId: "c1", personId: "p1", checkAccess: () => false };
  const controller = new DonationController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  const getMy = (query: express.Request["query"]) => controller.getMy({ query } as express.Request<{}, {}, null>, {} as express.Response);
  return { getMy, repos };
}

// Issue #1928. Statements and older copies of the app add up every row of /donations/my, so pending gifts are opt-in.
describe("GET /donations/my", () => {
  it("leaves pending gifts out unless the page asks for them", async () => {
    const { getMy, repos } = make();
    await getMy({});
    assertCalledWith(repos.donation.loadByPersonId, "c1", "p1", false, false);
  });

  it("includes the member's pending gifts with includePending=1", async () => {
    const { getMy, repos } = make();
    await getMy({ includePending: "1" });
    assertCalledWith(repos.donation.loadByPersonId, "c1", "p1", false, true);
  });
});
