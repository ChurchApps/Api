import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Donation, Gateway } from "../../models/index.js";
import type { DonateController as DonateControllerType } from "../DonateController.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "donationsEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "http://membership" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../helpers/DunningHelper.js", { exports: { DunningHelper: { notify: mock.fn() } } });
mock.module("../../models/index.js", { exports: {} });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: {} } });
mock.module("axios", { exports: { default: { get: mock.fn(), post: mock.fn() } } });
mock.module("stripe", { exports: { default: class Stripe {} } });

const isKf = (g: Gateway) => g.provider === "kingdomfunding";
const GatewayService: Record<string, ReturnType<typeof mock.fn>> = {};
const resetGatewayService = () => Object.assign(GatewayService, {
  supportsRetry: mock.fn((g: Gateway) => isKf(g)),
  retryFailedPayment: mock.fn(async (..._args: unknown[]): Promise<unknown> => ({ success: true, transactionId: "8001" })),
  supportsReplayEvents: mock.fn((g: Gateway) => isKf(g)),
  listReplayEvents: mock.fn(async (): Promise<unknown[]> => []),
  importReplayEvent: mock.fn(async () => {}),
  getProviderFromGateway: mock.fn(() => ({ capabilities: { supportsWebhooks: true } })),
  verifyWebhook: mock.fn(async () => ({ success: true, shouldProcess: true, eventType: "succeeded.charge", eventId: "evt_retry_sale", eventData: { id: "8001", reference_number: "8001", amount: "25.00" } })),
  classifyWebhookEvent: mock.fn(() => ({ action: "donation", status: "complete" })),
  logEvent: mock.fn(async () => {}),
  logDonation: mock.fn(async () => {}),
  updateDonationStatus: mock.fn(async () => {})
});
resetGatewayService();
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService } });

const { DonateController } = await import("../DonateController.js");

type JsonResult = { obj: unknown; status: number };
const KF: Gateway = { id: "GAT1", provider: "kingdomfunding" };
const FAILED: Donation = { id: "DON1", churchId: "CHU1", status: "failed", transactionId: "7001", personId: "PER1", amount: 25 };

function makeController(donation: Donation | null, gateways: Gateway[] = [KF]) {
  const rows: Donation[] = donation ? [{ ...donation }] : [];
  const controller = new DonateController();
  const au = { churchId: "CHU1", checkAccess: () => true };
  const repos = {
    donation: {
      load: mock.fn(async (_c: string, id: string) => rows.find((r) => r.id === id) || null),
      loadByTransactionId: mock.fn(async (_c: string, txn: string) => rows.find((r) => r.transactionId === txn) || null),
      updateStatus: mock.fn(async (_c: string, txn: string, status: Donation["status"]) => { rows.filter((r) => r.transactionId === txn).forEach((r) => { r.status = status; }); }),
      completeRetry: mock.fn(async (_c: string, id: string, txn: string) => { rows.filter((r) => r.id === id).forEach((r) => { r.status = "complete"; r.transactionId = txn; }); }),
      findMatchingDonation: mock.fn(async (): Promise<null> => null)
    },
    gateway: { loadAll: mock.fn(async () => gateways) },
    eventLog: { loadByProviderId: mock.fn(async (): Promise<null> => null) },
    customer: { load: mock.fn(async (): Promise<null> => null) }
  };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, rows };
}

const retry = async (controller: DonateControllerType) => (await controller.retry({ params: { donationId: "DON1" } } as express.Request<{ donationId: string }>, {} as express.Response)) as JsonResult;

describe("DonateController retry for a Kingdom Funding failed gift", () => {
  beforeEach(() => resetGatewayService());

  it("passes the gift and repos to the gateway, then completes the row under the new transaction id", async () => {
    const { controller, repos, rows } = makeController(FAILED);
    const result = await retry(controller);
    assert.deepEqual(result, { success: true });
    const [gateway, donation, passedRepos] = GatewayService.retryFailedPayment.mock.calls[0].arguments as [Gateway, Donation, unknown];
    assert.equal(gateway.id, "GAT1");
    assert.equal(donation.personId, "PER1");
    assert.equal(donation.amount, 25);
    assert.equal(passedRepos, repos);
    assertCalledWith(repos.donation.completeRetry, "CHU1", "DON1", "8001");
    assert.equal(repos.donation.updateStatus.mock.callCount(), 0);
    assert.equal(rows[0].transactionId, "8001");
    assert.equal(rows[0].status, "complete");
  });

  it("keeps the old status update when the gateway returns no new transaction id (Stripe)", async () => {
    GatewayService.retryFailedPayment.mock.mockImplementation(async () => ({ success: true }));
    const { controller, repos } = makeController(FAILED);
    await retry(controller);
    assertCalledWith(repos.donation.updateStatus, "CHU1", "7001", "complete");
    assert.equal(repos.donation.completeRetry.mock.callCount(), 0);
  });

  it("does not charge again once the gift is no longer failed", async () => {
    const { controller } = makeController({ ...FAILED, status: "complete" });
    assert.equal((await retry(controller)).status, 400);
    assert.equal(GatewayService.retryFailedPayment.mock.callCount(), 0);
  });

  it("a later webhook for the retry sale updates the same row instead of adding a second gift", async () => {
    const { controller, repos, rows } = makeController(FAILED);
    await retry(controller);
    const req = { params: { provider: "kingdomfunding" }, query: { churchId: "CHU1" }, headers: {}, body: "{}", protocol: "https", hostname: "api", get: (): undefined => undefined };
    await controller.webhook(req as unknown as express.Request<{ provider: string }>, {} as express.Response);
    assert.equal(GatewayService.logDonation.mock.callCount(), 0);
    assert.ok(GatewayService.updateDonationStatus.mock.calls.some(({ arguments: a }) => a[1] === "CHU1" && a[2] === "8001" && a[3] === "complete"));
    assert.equal(rows.length, 1);
    assert.equal(repos.donation.loadByTransactionId.mock.calls[0].arguments[1], "8001");
  });
});

describe("DonateController import missing gifts", () => {
  beforeEach(() => resetGatewayService());
  const replay = async (controller: DonateControllerType, dryRun: boolean) =>
    (await controller.replayStripeEvents({ body: { startDate: "2026-12-01", endDate: "2026-12-08", dryRun } } as express.Request<{}, {}, { startDate: string; endDate: string; dryRun?: boolean }>, {} as express.Response)) as {
      summary: Record<string, number>; results: { eventId: string; status: string }[];
    };
  const event = (id: string) => ({ id, type: "transaction.sale", created: new Date("2026-12-05T14:30:00Z"), amount: 50, customerId: "vault-1" });

  it("uses the church's Kingdom Funding gateway and skips gifts already recorded under the transaction id", async () => {
    GatewayService.listReplayEvents.mock.mockImplementation(async () => [event("9001"), event("9002")]);
    const { controller } = makeController({ ...FAILED, id: "DON9", status: "complete", transactionId: "9001" }, [{ id: "GATS", provider: "paypal" }, KF]);
    const result = await replay(controller, true);
    assert.equal((GatewayService.listReplayEvents.mock.calls[0].arguments[0] as Gateway).id, "GAT1");
    assert.deepEqual(result.results.map((r) => [r.eventId, r.status]), [["9001", "already_imported"], ["9002", "new"]]);
  });

  it("imports only the missing gift when not a dry run", async () => {
    GatewayService.listReplayEvents.mock.mockImplementation(async () => [event("9001"), event("9002")]);
    const { controller } = makeController({ ...FAILED, id: "DON9", status: "complete", transactionId: "9001" });
    const result = await replay(controller, false);
    assert.equal(GatewayService.importReplayEvent.mock.callCount(), 1);
    assert.equal((GatewayService.importReplayEvent.mock.calls[0].arguments[2] as { id: string }).id, "9002");
    assert.equal(result.summary.imported, 1);
  });

  it("404s when no gateway can list past transactions", async () => {
    const { controller } = makeController(null, [{ id: "GATP", provider: "paypal" }]);
    const result = (await replay(controller, true)) as unknown as JsonResult;
    assert.equal(result.status, 404);
  });
});
