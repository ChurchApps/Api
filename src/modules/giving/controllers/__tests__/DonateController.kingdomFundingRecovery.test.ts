import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Donation, Gateway } from "../../models/index.js";
import type { DonateController as DonateControllerType } from "../DonateController.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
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
  getRegistrationPayment: mock.fn((): null => null),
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
      claimRetry: mock.fn(async (_c: string, id: string) => {
        const row = rows.find((r) => r.id === id && r.status === "failed");
        if (row) row.status = "pending";
        return !!row;
      }),
      releaseRetry: mock.fn(async (_c: string, id: string) => { rows.filter((r) => r.id === id && r.status === "pending").forEach((r) => { r.status = "failed"; }); }),
      completeRetry: mock.fn(async (_c: string, id: string, txn: string) => {
        const hit = rows.filter((r) => r.id === id && (r.status === "failed" || r.status === "pending"));
        hit.forEach((r) => { r.status = "complete"; r.transactionId = txn; });
        return hit.length > 0;
      }),
      loadRecordedTransactionIds: mock.fn(async (_c: string, ids: string[]) => new Set(rows.map((r) => r.transactionId).filter((id) => ids.includes(id!)))),
      loadByAmountAndDates: mock.fn(async (): Promise<Donation[]> => [])
    },
    gateway: { loadAll: mock.fn(async () => gateways) },
    eventLog: { loadByProviderId: mock.fn(async (): Promise<null> => null) },
    fundDonation: { loadByDonationId: mock.fn(async () => [{ id: "FD1" }]) },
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
    const { controller, repos, rows } = makeController(FAILED);
    assert.deepEqual(await retry(controller), { success: true });
    assertCalledWith(repos.donation.updateStatus, "CHU1", "7001", "complete");
    assert.equal(repos.donation.completeRetry.mock.callCount(), 0);
    assert.equal(rows[0].transactionId, "7001");
    assert.equal(rows[0].status, "complete");
  });

  it("two overlapping retries charge once: the second claim changes no row", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    GatewayService.retryFailedPayment.mock.mockImplementation(async () => { await gate; return { success: true, transactionId: "8001" }; });
    const { controller, repos, rows } = makeController(FAILED);
    const first = retry(controller);
    const second = retry(controller);
    const secondResult = await second;
    release();
    const firstResult = await first;
    assert.equal(GatewayService.retryFailedPayment.mock.callCount(), 1);
    assert.equal(repos.donation.claimRetry.mock.callCount(), 2);
    assert.equal(secondResult.status, 400);
    assert.deepEqual(firstResult, { success: true });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "complete");
    assert.equal(rows[0].transactionId, "8001");
  });

  it("a declined charge sets the gift back to failed under its original transaction id", async () => {
    GatewayService.retryFailedPayment.mock.mockImplementation(async () => ({ success: false, error: "DECLINE" }));
    const { controller, rows } = makeController(FAILED);
    const result = await retry(controller);
    assert.deepEqual(result, { obj: { error: "DECLINE" }, status: 400 });
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[0].transactionId, "7001");
  });

  it("a gateway error sets the gift back to failed", async () => {
    GatewayService.retryFailedPayment.mock.mockImplementation(async () => { throw new Error("timeout"); });
    const { controller, rows } = makeController(FAILED);
    const result = await retry(controller);
    assert.equal(result.status, 400);
    assert.equal(rows[0].status, "failed");
  });

  it("returns success when the sale's webhook already completed the row", async () => {
    const { controller, repos, rows } = makeController(FAILED);
    GatewayService.retryFailedPayment.mock.mockImplementation(async () => { rows[0].status = "complete"; rows[0].transactionId = "8001"; return { success: true, transactionId: "8001" }; });
    assert.deepEqual(await retry(controller), { success: true });
    assert.equal(repos.donation.completeRetry.mock.callCount(), 1);
    assert.equal(GatewayService.retryFailedPayment.mock.callCount(), 1);
  });

  it("returns 500 and does not charge again when the row stays pending", async () => {
    const { controller, repos } = makeController(FAILED);
    repos.donation.completeRetry.mock.mockImplementation(async () => false);
    assert.equal((await retry(controller)).status, 500);
    assert.equal(GatewayService.retryFailedPayment.mock.callCount(), 1);
  });

  it("a webhook that beats the retry's update completes the pending row by order id instead of adding a gift", async () => {
    GatewayService.verifyWebhook.mock.mockImplementation(async () => ({ success: true, shouldProcess: true, eventType: "succeeded.charge", eventId: "evt_early", eventData: { id: "8001", reference_number: "8001", amount: "25.00", order_id: "DON1" } }));
    const { controller, repos, rows } = makeController({ ...FAILED, status: "pending" });
    const req = { params: { provider: "kingdomfunding" }, query: { churchId: "CHU1" }, headers: {}, body: "{}", protocol: "https", hostname: "api", get: (): undefined => undefined };
    await controller.webhook(req as unknown as express.Request<{ provider: string }>, {} as express.Response);
    assert.equal(GatewayService.logDonation.mock.callCount(), 0);
    assertCalledWith(repos.donation.completeRetry, "CHU1", "DON1", "8001");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "complete");
    assert.equal(rows[0].transactionId, "8001");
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

  it("offers a gift whose webhook is on file but was never recorded, and imports it", async () => {
    GatewayService.listReplayEvents.mock.mockImplementation(async () => [event("9001")]);
    const { controller, repos } = makeController(null);
    repos.eventLog.loadByProviderId.mock.mockImplementation((async () => ({ id: "EVT" })) as never);
    assert.deepEqual((await replay(controller, true)).results.map((r) => r.status), ["new"]);
    assert.equal((await replay(controller, false)).summary.imported, 1);
  });

  it("tells two same-day gifts of one amount apart by transaction id, and still matches one without an id", async () => {
    GatewayService.listReplayEvents.mock.mockImplementation(async () => [event("9002")]);
    const { controller, repos } = makeController(null);
    repos.donation.loadByAmountAndDates.mock.mockImplementation(async () => [{ id: "D1", amount: 50, transactionId: "9001" }]);
    assert.deepEqual((await replay(controller, true)).results.map((r) => r.status), ["new"]);
    repos.donation.loadByAmountAndDates.mock.mockImplementation(async () => [{ id: "D1", amount: 50 }]);
    assert.deepEqual((await replay(controller, true)).results.map((r) => r.status), ["already_imported"]);
  });

  it("lists a gift once when both its charge and its PaymentIntent are missing", async () => {
    const raw = (id: string, object: Record<string, unknown>) => ({ ...event(id), raw: { id, type: "x", created: 1, data: { object } } });
    GatewayService.listReplayEvents.mock.mockImplementation(async () => [raw("evt_1", { id: "ch_1", payment_intent: "pi_1" }), raw("evt_2", { id: "pi_1", latest_charge: "ch_1" })]);
    assert.deepEqual((await replay(makeController(null).controller, true)).results.map((r) => r.status), ["new", "skipped"]);
  });

  it("skips registration payments", async () => {
    GatewayService.listReplayEvents.mock.mockImplementation(async () => [event("9001")]);
    GatewayService.getRegistrationPayment = mock.fn(() => ({ registrationId: "R1", transactionId: "9001", amount: 50 }));
    assert.deepEqual((await replay(makeController(null).controller, false)).results.map((r) => r.status), ["skipped"]);
    assert.equal(GatewayService.importReplayEvent.mock.callCount(), 0);
  });

  it("returns the gateway's own error as a 400 instead of an empty summary", async () => {
    GatewayService.listReplayEvents.mock.mockImplementation(async () => { throw Object.assign(new Error("Kingdom Funding said: \"Invalid security key\""), { statusCode: 400 }); });
    const warn = mock.method(console, "warn", () => {});
    const { controller } = makeController(null);
    const result = (await replay(controller, true)) as unknown as JsonResult;
    warn.mock.restore();
    assert.equal(result.status, 400);
    assert.match((result.obj as { error: string }).error, /Invalid security key/);
  });

  it("404s when no gateway can list past transactions", async () => {
    const { controller } = makeController(null, [{ id: "GATP", provider: "paypal" }]);
    const result = (await replay(controller, true)) as unknown as JsonResult;
    assert.equal(result.status, 404);
  });
});
