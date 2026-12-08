import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { PaymentMethodController as PaymentMethodControllerType } from "../PaymentMethodController.js";
import { objectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "donationsEdit", view: "donationsView" } } } });
mock.module("../../helpers/DonationRateLimiter.js", { exports: { DonationRateLimiter: {} } });
mock.module("../../../../shared/helpers/CaptchaPass.js", { exports: { CaptchaPass: {} } });
mock.module("../../models/index.js", { exports: {} });
mock.module("@churchapps/apihelper", { exports: {} });
const GatewayService = {
  inferProviderFromMethodId: mock.fn(() => "stripe"),
  getGatewayForChurch: mock.fn(async () => ({ id: "GAT1", provider: "stripe", churchId: "CHU1" })),
  verifyMethodOwnership: mock.fn(async () => true),
  activeSubscriptionIdsUsingMethod: mock.fn(async (..._args: unknown[]): Promise<string[] | null> => []),
  deletePaymentMethod: mock.fn(async (..._args: unknown[]) => undefined)
};
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService } });

const { PaymentMethodController } = await import("../PaymentMethodController.js");

type JsonResult = { obj: { code?: string; error?: string }; status: number };

// A member (no donations.edit) who owns customer cus_mine.
function makeController(customers: Record<string, { personId: string }> = { cus_mine: { personId: "PER1" } }) {
  const controller = new PaymentMethodController();
  const au = { churchId: "CHU1", personId: "PER1", checkAccess: () => false };
  Object.assign(controller, {
    repos: {
      customer: {
        load: mock.fn(async (_churchId: string, id: string) => customers[id] ? { id, ...customers[id] } : null),
        convertToModel: (_churchId: string, data: unknown) => data
      },
      gatewayPaymentMethod: { loadByExternalIdAcrossGateways: mock.fn() },
      gateway: { loadAll: mock.fn(async () => []) }
    },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

const del = async (controller: PaymentMethodControllerType, pmId = "pm_1", customerId = "cus_mine") =>
  (await controller.deletePaymentMethod(pmId, customerId, { query: {} } as unknown as express.Request<{}, {}, null>, {} as express.Response)) as JsonResult;

describe("PaymentMethodController delete with recurring gifts", () => {
  beforeEach(() => {
    // jest.clearAllMocks()
    for (const fn of Object.values(GatewayService)) fn.mock.resetCalls();
    GatewayService.activeSubscriptionIdsUsingMethod.mock.mockImplementation(async () => []);
  });

  it("blocks deleting a method a recurring gift is charged to", async () => {
    GatewayService.activeSubscriptionIdsUsingMethod.mock.mockImplementation(async () => ["sub_1"]);
    const result = await del(makeController());
    assert.equal(result.status, 409);
    assert.equal(result.obj.code, "payment_method_in_use");
    assert.match(result.obj.error, /recurring gift/);
    assert.equal(GatewayService.deletePaymentMethod.mock.callCount(), 0);
  });

  it("deletes a method no recurring gift uses", async () => {
    const result = await del(makeController());
    assert.equal(result.status, undefined);
    // toHaveBeenCalledWith(objectContaining({ id: "GAT1" }), "pm_1", "cus_mine")
    assert.ok(GatewayService.activeSubscriptionIdsUsingMethod.mock.calls.some(({ arguments: a }) => a.length === 3 && objectContains(a[0], { id: "GAT1" }) && a[1] === "pm_1" && a[2] === "cus_mine"));
    // toHaveBeenCalledWith(objectContaining({ id: "GAT1" }), "pm_1", "cus_mine", expect.anything())
    assert.ok(GatewayService.deletePaymentMethod.mock.calls.some(({ arguments: a }) => a.length === 4 && objectContains(a[0], { id: "GAT1" }) && a[1] === "pm_1" && a[2] === "cus_mine" && a[3] !== null && a[3] !== undefined));
  });

  it("only checks the caller's own customer, so another person's gift can't block the delete", async () => {
    GatewayService.activeSubscriptionIdsUsingMethod.mock.mockImplementation(async (_gw: unknown, _pm: unknown, customerId: unknown) => customerId === "cus_other" ? ["sub_other"] : []);
    const result = await del(makeController({ cus_mine: { personId: "PER1" }, cus_other: { personId: "PER2" } }));
    assert.equal(result.status, undefined);
    assert.notEqual(GatewayService.deletePaymentMethod.mock.callCount(), 0);
  });

  it("keeps the old behavior when the gateway can't say which method a gift uses", async () => {
    GatewayService.activeSubscriptionIdsUsingMethod.mock.mockImplementation(async () => null);
    assert.equal((await del(makeController())).status, undefined);
    assert.notEqual(GatewayService.deletePaymentMethod.mock.callCount(), 0);
  });

  it("keeps the old behavior when the recurring-gift lookup fails", async () => {
    mock.method(console, "warn", () => undefined);
    GatewayService.activeSubscriptionIdsUsingMethod.mock.mockImplementation(async () => { throw new Error("gateway down"); });
    assert.equal((await del(makeController())).status, undefined);
    assert.notEqual(GatewayService.deletePaymentMethod.mock.callCount(), 0);
  });

  it("still refuses a customer the caller doesn't own before checking gifts", async () => {
    const result = await del(makeController({ cus_other: { personId: "PER2" } }), "pm_1", "cus_other");
    assert.equal(result.status, 401);
    assert.equal(GatewayService.activeSubscriptionIdsUsingMethod.mock.callCount(), 0);
  });
});
