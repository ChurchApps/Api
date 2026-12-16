import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Donation, DonationBatch, FundDonation } from "../../models/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("@churchapps/helpers", { exports: { CurrencyHelper: { convertAmount: (amount: number) => amount } } });
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { viewSummary: "vs", view: "v", edit: "e", enter: "n" } } } });

const { DonationController } = await import("../DonationController.js");
const { DonationBatchController } = await import("../DonationBatchController.js");
const { FundDonationController } = await import("../FundDonationController.js");

type JsonResult = { obj: unknown; status: number };
const res = {} as express.Response;
const req = (body?: unknown, query: Record<string, string> = {}) => ({ body, query } as unknown as express.Request);
const status = async (result: Promise<unknown>) => ((await result) as JsonResult).status;

const batches: Record<string, DonationBatch> = {
  open: { id: "open", name: "Sunday", status: "open" },
  closed: { id: "closed", name: "Last week", status: "closed" },
  legacy: { id: "legacy", name: "Before status existed", status: null }
};
const donations: Record<string, Donation> = {
  inOpen: { id: "inOpen", batchId: "open" },
  inClosed: { id: "inClosed", batchId: "closed" },
  online: { id: "online", batchId: "open", transactionId: "pi_123" }
};
const fundDonations: Record<string, FundDonation> = { fdClosed: { id: "fdClosed", donationId: "inClosed" }, fdOpen: { id: "fdOpen", donationId: "inOpen" } };

function makeRepos() {
  return {
    donationBatch: {
      load: mock.fn(async (_c: string, id: string) => batches[id] ?? null),
      save: mock.fn(async (b: DonationBatch) => b),
      delete: mock.fn((..._args: unknown[]) => undefined),
      setStatus: mock.fn((..._args: unknown[]) => undefined),
      loadAll: mock.fn(async () => Object.values(batches)),
      loadAmountsByCurrency: mock.fn(async () => new Map()),
      convertToModel: (_c: string, d: DonationBatch) => d,
      convertAllToModel: (_c: string, d: DonationBatch[]) => d
    },
    donation: {
      load: mock.fn(async (_c: string, id: string) => donations[id] ?? null),
      save: mock.fn(async (d: Donation) => d),
      delete: mock.fn((..._args: unknown[]) => undefined),
      deleteByBatchId: mock.fn((..._args: unknown[]) => undefined),
      loadByBatchId: mock.fn(async (_c: string, batchId: string) => Object.values(donations).filter((d) => d.batchId === batchId)),
      loadByPersonId: mock.fn(async () => []),
      loadByDateRange: mock.fn(async () => []),
      loadAll: mock.fn(async () => Object.values(donations)),
      convertToModel: (_c: string, d: Donation) => d,
      convertAllToModel: (_c: string, d: Donation[]) => d
    },
    fundDonation: {
      load: mock.fn(async (_c: string, id: string) => fundDonations[id] ?? null),
      save: mock.fn(async (d: FundDonation) => d),
      delete: mock.fn((..._args: unknown[]) => undefined),
      loadByBatchId: mock.fn(async (_c: string, batchId: string) => Object.values(fundDonations).filter((fd) => donations[fd.donationId!]?.batchId === batchId)),
      loadByDonationId: mock.fn(async (_c: string, donationId: string) => Object.values(fundDonations).filter((fd) => fd.donationId === donationId)),
      loadByFundId: mock.fn(async () => []),
      loadAll: mock.fn(async () => Object.values(fundDonations)),
      convertToModel: (_c: string, d: FundDonation) => d,
      convertAllToModel: (_c: string, d: FundDonation[]) => d
    }
  };
}

function make<T extends object>(Ctor: new () => T, permissions: string[]) {
  const repos = makeRepos();
  const controller = new Ctor();
  const au = { id: "U1", personId: "P1", churchId: "c1", checkAccess: (p: string) => permissions.includes(p) };
  Object.assign(controller, {
    repos,
    loadChurchRates: mock.fn(async () => ({ currency: "usd", rates: {} })),
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const ENTER = ["n", "v"];
const EDIT = ["e", "v", "vs"];

describe("Enter Donations permission", () => {
  it("adds a donation to an open batch", async () => {
    const { controller, repos } = make(DonationController, ENTER);
    await controller.save(req([{ batchId: "open", amount: 20 }]), res);
    assert.equal(repos.donation.save.mock.callCount(), 1);
  });

  it("treats a batch saved before batches had a status as open", async () => {
    const { controller, repos } = make(DonationController, ENTER);
    await controller.save(req([{ batchId: "legacy", amount: 20 }]), res);
    assert.equal(repos.donation.save.mock.callCount(), 1);
  });

  it("fixes and deletes a donation while its batch is open", async () => {
    const { controller, repos } = make(DonationController, ENTER);
    await controller.save(req([{ id: "inOpen", batchId: "open", amount: 25 }]), res);
    await controller.delete("inOpen", req(), res);
    assert.equal(repos.donation.save.mock.callCount(), 1);
    assertCalledWith(repos.donation.delete, "c1", "inOpen");
  });

  it("cannot add, change, move or delete donations in a closed batch", async () => {
    const { controller, repos } = make(DonationController, ENTER);
    assert.equal(await status(controller.save(req([{ batchId: "closed", amount: 20 }]), res)), 403);
    assert.equal(await status(controller.save(req([{ id: "inClosed", batchId: "closed", amount: 1 }]), res)), 403);
    assert.equal(await status(controller.save(req([{ id: "inClosed", batchId: "open", amount: 1 }]), res)), 403);
    assert.equal(await status(controller.save(req([{ id: "inOpen", batchId: "closed", amount: 1 }]), res)), 403);
    assert.equal(await status(controller.delete("inClosed", req(), res)), 403);
    assert.equal(repos.donation.save.mock.callCount(), 0);
    assert.equal(repos.donation.delete.mock.callCount(), 0);
  });

  it("cannot change gifts that came through a payment gateway", async () => {
    const { controller, repos } = make(DonationController, ENTER);
    assert.equal(await status(controller.save(req([{ id: "online", batchId: "open", amount: 1 }]), res)), 403);
    assert.equal(await status(controller.delete("online", req(), res)), 403);
    assert.equal(repos.donation.save.mock.callCount(), 0);
  });

  it("returns each saved fund allocation in input order", async () => {
    const { controller, repos } = make(FundDonationController, ENTER);
    repos.fundDonation.save.mock.mockImplementation(async (row: FundDonation) => ({ ...row, id: "saved-" + row.fundId }));
    repos.fundDonation.convertToModel = () => assert.fail("A saved batch must use the collection mapper");
    const allocations = [
      { donationId: "inOpen", fundId: "f1", amount: 25 },
      { donationId: "inOpen", fundId: "f2", amount: 75 }
    ];
    const result = await controller.save(req(allocations), res);
    assert.deepEqual(result, allocations.map(row => ({ ...row, id: "saved-" + row.fundId })));
  });

  it("cannot change fund splits of a donation in a closed batch", async () => {
    const { controller, repos } = make(FundDonationController, ENTER);
    assert.equal(await status(controller.save(req([{ donationId: "inClosed", fundId: "f1", amount: 5 }]), res)), 403);
    assert.equal(await status(controller.delete("fdClosed", req(), res)), 403);
    await controller.save(req([{ donationId: "inOpen", fundId: "f1", amount: 5 }]), res);
    await controller.delete("fdOpen", req(), res);
    assert.equal(repos.fundDonation.save.mock.callCount(), 1);
    assertCalledWith(repos.fundDonation.delete, "c1", "fdOpen");
  });

  it("creates and renames open batches but not closed ones, and cannot close or delete them", async () => {
    const { controller, repos } = make(DonationBatchController, ENTER);
    await controller.save(req([{ name: "Sunday cash" }]), res);
    await controller.save(req([{ id: "open", name: "Sunday 2" }]), res);
    assert.equal(await status(controller.save(req([{ id: "closed", name: "Changed" }]), res)), 403);
    assert.equal(repos.donationBatch.save.mock.callCount(), 2);
    assert.equal(await status(controller.close("open", req(), res)), 401);
    assert.equal(await status(controller.delete("open", req(), res)), 401);
    assert.equal(repos.donationBatch.setStatus.mock.callCount(), 0);
  });

  it("can see batches so it can pick one", async () => {
    const { controller, repos } = make(DonationBatchController, ["n"]);
    Object.assign(controller, { loadChurchRates: mock.fn(async () => ({ currency: "usd", rates: {} })) });
    Object.assign(repos.donationBatch, { loadAmountsByCurrency: mock.fn(async () => new Map()) });
    const result = await controller.get("open", req(), res);
    assertObjectContains(result, { id: "open", status: "open" });
  });

  it("is denied without Enter or Edit Donations", async () => {
    const { controller, repos } = make(DonationController, ["v"]);
    assert.equal(await status(controller.save(req([{ batchId: "open", amount: 20 }]), res)), 401);
    assert.equal(repos.donation.save.mock.callCount(), 0);
  });
});

describe("Closing a batch", () => {
  it("Edit Donations closes and reopens a batch", async () => {
    const { controller, repos } = make(DonationBatchController, EDIT);
    await controller.close("open", req(), res);
    assertCalledWith(repos.donationBatch.setStatus, "c1", "open", "closed", "U1");
    await controller.reopen("closed", req(), res);
    assertCalledWith(repos.donationBatch.setStatus, "c1", "closed", "open", "U1");
  });

  it("Edit Donations can still change donations in a closed batch", async () => {
    const { controller, repos } = make(DonationController, EDIT);
    await controller.save(req([{ id: "inClosed", batchId: "closed", amount: 1 }]), res);
    await controller.delete("inClosed", req(), res);
    assert.equal(repos.donation.save.mock.callCount(), 1);
    assert.equal(repos.donation.delete.mock.callCount(), 1);
  });

  it("returns 404 when closing a batch that does not exist", async () => {
    const { controller, repos } = make(DonationBatchController, EDIT);
    assert.equal(await status(controller.close("missing", req(), res)), 404);
    assert.equal(repos.donationBatch.setStatus.mock.callCount(), 0);
  });
});

const ENTER_ONLY = ["n"];
const ids = (result: unknown) => (result as { id: string }[]).map((r) => r.id);

describe("Enter Donations on its own", () => {
  it("lists open batches but not closed ones", async () => {
    const { controller } = make(DonationBatchController, ENTER_ONLY);
    assert.deepEqual(ids(await controller.getAll(req(), res)), ["open", "legacy"]);
  });

  it("cannot open a closed batch", async () => {
    const { controller } = make(DonationBatchController, ENTER_ONLY);
    assert.equal(await status(controller.get("closed", req(), res)), 404);
    assertObjectContains(await controller.get("open", req(), res), { id: "open" });
  });

  it("reads the gifts in an open batch only", async () => {
    const { controller } = make(DonationController, ENTER_ONLY);
    assert.deepEqual(ids(await controller.getAll(req(undefined, { batchId: "open" }), res)), ["inOpen", "online"]);
    assert.equal(await status(controller.getAll(req(undefined, { batchId: "closed" }), res)), 401);
    assert.equal(await status(controller.getAll(req(undefined, { startDate: "2026-01-01", endDate: "2026-12-31" }), res)), 401);
    assert.equal(await status(controller.getAll(req(undefined, { personId: "P2" }), res)), 401);
    assert.equal(await status(controller.getAll(req(undefined, {}), res)), 401);
  });

  it("reads one gift only while its batch is open", async () => {
    const { controller } = make(DonationController, ENTER_ONLY);
    assertObjectContains(await controller.get("inOpen", req(), res), { id: "inOpen" });
    assert.equal(await status(controller.get("inClosed", req(), res)), 401);
    assert.equal(await status(controller.get("missing", req(), res)), 401);
  });

  it("reads fund splits only for gifts in an open batch", async () => {
    const { controller } = make(FundDonationController, ENTER_ONLY);
    assert.deepEqual(ids(await controller.getAll(req(undefined, { batchId: "open" }), res)), ["fdOpen"]);
    assert.deepEqual(ids(await controller.getAll(req(undefined, { donationId: "inOpen" }), res)), ["fdOpen"]);
    assert.equal(await status(controller.getAll(req(undefined, { batchId: "closed" }), res)), 401);
    assert.equal(await status(controller.getAll(req(undefined, { donationId: "inClosed" }), res)), 401);
    assert.equal(await status(controller.getAll(req(undefined, { fundId: "f1" }), res)), 401);
    assert.equal(await status(controller.getAll(req(undefined, {}), res)), 401);
  });

  it("View Donation Summaries still lists closed batches", async () => {
    const { controller } = make(DonationBatchController, ["vs", "n"]);
    assert.deepEqual(ids(await controller.getAll(req(), res)), ["open", "closed", "legacy"]);
  });

  it("View Donations still reads a closed batch's gifts", async () => {
    const { controller } = make(DonationController, ["n", "v"]);
    assert.deepEqual(ids(await controller.getAll(req(undefined, { batchId: "closed" }), res)), ["inClosed"]);
    const funds = make(FundDonationController, ["n", "v"]).controller;
    assert.deepEqual(ids(await funds.getAll(req(undefined, { batchId: "closed" }), res)), ["fdClosed"]);
  });
});
