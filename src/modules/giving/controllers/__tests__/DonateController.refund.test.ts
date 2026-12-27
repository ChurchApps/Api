import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Donation, Gateway } from "../../models/index.js";
import type { DonateController as DonateControllerType } from "../DonateController.js";
import { assertCalledWith, objectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "donationsEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "http://membership" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../helpers/DunningHelper.js", { exports: { DunningHelper: { notify: mock.fn() } } });
mock.module("../../models/index.js", { exports: {} });
// UniqueIdHelper: EventLogRepo (loaded through DonateController) imports it; Jest's factory mock gave it undefined too.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: {} } });
mock.module("axios", { exports: { default: { get: mock.fn(), post: mock.fn() } } });
const GatewayService: Record<string, ReturnType<typeof mock.fn>> = {
  supportsRefund: mock.fn((..._args: unknown[]): boolean => true),
  refundDonation: mock.fn(async (..._args: unknown[]): Promise<unknown> => ({ success: true, refundId: "re_1" }))
};
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService } });

const { DonateController } = await import("../DonateController.js");

type JsonResult = { obj: unknown; status: number };

const COMPLETE: Donation = { id: "DON1", status: "complete", transactionId: "pi_1" };

function makeController(donation: Donation | null, gateways: Gateway[] = [{ id: "GAT1", provider: "Stripe" }], access = true) {
  const controller = new DonateController();
  const updateStatus = mock.fn();
  const au = { churchId: "CHU1", checkAccess: () => access };
  Object.assign(controller, {
    repos: {
      donation: { load: mock.fn(async () => donation), updateStatus },
      gateway: { loadAll: mock.fn(async () => gateways) }
    },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, updateStatus };
}

const params = (donationId: string) => ({ params: { donationId } } as express.Request<{ donationId: string }>);
const refund = async (controller: DonateControllerType, donationId = "DON1") => (await controller.refund(params(donationId), {} as express.Response)) as JsonResult;

describe("DonateController refund", () => {
  beforeEach(() => {
    // jest.clearAllMocks()
    for (const fn of Object.values(GatewayService)) fn.mock.resetCalls();
    GatewayService.supportsRefund.mock.mockImplementation(() => true);
    GatewayService.refundDonation.mock.mockImplementation(async () => ({ success: true, refundId: "re_1" }));
  });

  it("refunds a completed donation and marks the row refunded", async () => {
    const { controller, updateStatus } = makeController(COMPLETE);
    const result = await refund(controller);
    // toHaveBeenCalledWith(objectContaining({ id: "GAT1" }), "pi_1")
    assert.ok(GatewayService.refundDonation.mock.calls.some(({ arguments: a }) => a.length === 2 && objectContains(a[0], { id: "GAT1" }) && a[1] === "pi_1"));
    assertCalledWith(updateStatus, "CHU1", "pi_1", "refunded");
    assert.deepEqual(result, { success: true, refundId: "re_1" });
  });

  it("rejects a caller without donations.edit", async () => {
    const { controller } = makeController(COMPLETE, undefined, false);
    assert.equal((await refund(controller)).status, 401);
    assert.equal(GatewayService.refundDonation.mock.callCount(), 0);
  });

  it("404s a donation that does not exist", async () => {
    const { controller } = makeController(null);
    assert.equal((await refund(controller)).status, 404);
  });

  it("refuses a donation that is not complete", async () => {
    const { controller, updateStatus } = makeController({ ...COMPLETE, status: "failed" });
    assert.equal((await refund(controller)).status, 400);
    assert.equal(updateStatus.mock.callCount(), 0);
    assert.equal(GatewayService.refundDonation.mock.callCount(), 0);
  });

  it("refuses a manually entered donation with no transaction id", async () => {
    const { controller } = makeController({ id: "DON1", status: "complete" });
    assert.equal((await refund(controller)).status, 400);
    assert.equal(GatewayService.refundDonation.mock.callCount(), 0);
  });

  it("refuses when no configured gateway supports refunds", async () => {
    GatewayService.supportsRefund.mock.mockImplementation(() => false);
    const { controller } = makeController(COMPLETE);
    assert.equal((await refund(controller)).status, 400);
    assert.equal(GatewayService.refundDonation.mock.callCount(), 0);
  });

  it("sends each refund to the gateway that took the gift when a church has two", async () => {
    const stripe: Gateway = { id: "GAT1", provider: "Stripe" };
    const pawapay: Gateway = { id: "GAT2", provider: "PawaPay" };
    const deposit = "081070e9-4ea1-4ca0-85d8-5f8cc1b16e8f";
    for (const gateways of [[stripe, pawapay], [pawapay, stripe]]) {
      for (const [transactionId, expected] of [[deposit, "GAT2"], ["pi_1", "GAT1"]]) {
        GatewayService.refundDonation.mock.resetCalls();
        await refund(makeController({ ...COMPLETE, transactionId }, gateways).controller);
        const [gateway, id] = GatewayService.refundDonation.mock.calls[0].arguments as [Gateway, string];
        assert.deepEqual([gateway.id, id], [expected, transactionId]);
      }
    }
  });

  it("returns the gateway error and leaves the status alone when the refund fails", async () => {
    GatewayService.refundDonation.mock.mockImplementation(async () => ({ success: false, error: "Charge has already been refunded." }));
    const { controller, updateStatus } = makeController(COMPLETE);
    const result = await refund(controller);
    assert.equal(result.status, 400);
    assert.deepEqual(result.obj, { error: "Charge has already been refunded." });
    assert.equal(updateStatus.mock.callCount(), 0);
  });
});

describe("DonateController retry", () => {
  it("refuses a failed donation with no transaction id instead of updating by an undefined id", async () => {
    const retryFailedPayment = mock.fn(async () => ({ success: true }));
    Object.assign(GatewayService, { supportsRetry: mock.fn(() => true), retryFailedPayment });
    const { controller, updateStatus } = makeController({ id: "DON1", status: "failed" });
    const result = (await controller.retry(params("DON1"), {} as express.Response)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(retryFailedPayment.mock.callCount(), 0);
    assert.equal(updateStatus.mock.callCount(), 0);
  });
});
