import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

// One donations table held in memory: enough of the query builder for the repo's single-row reads and updates.
type Row = Record<string, unknown>;
let rows: Row[] = [];
const query = (apply: (matched: Row[]) => unknown) => {
  const tests: ((r: Row) => boolean)[] = [];
  let values: Row = {};
  const builder = {
    selectAll: () => builder,
    limit: () => builder,
    set: (v: Row) => { values = v; return builder; },
    where: (column: string, operator: string, value: unknown) => {
      tests.push((r) => (operator === "in" ? (value as unknown[]).includes(r[column]) : r[column] === value));
      return builder;
    },
    matched: () => rows.filter((r) => tests.every((t) => t(r))),
    values: () => Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)),
    execute: async () => apply(builder.matched()),
    executeTakeFirst: async () => apply(builder.matched())
  };
  return builder;
};
const db = {
  selectFrom: () => query((matched) => (matched[0] ? { ...matched[0] } : undefined)),
  updateTable: () => {
    const q = query((matched) => {
      matched.forEach((r) => Object.assign(r, q.values()));
      return { numUpdatedRows: BigInt(matched.length) };
    });
    return q;
  }
};
mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "new" },
    DateHelper: { toMysqlDate: (d: Date) => (d ? new Date(d).toISOString() : d) },
    ArrayHelper: { getOne: () => null }
  }
});
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn(async () => undefined) } } });
mock.module("../FundDonationRepo.js", { exports: { FundDonationRepo: class { save = mock.fn(); loadByDonationId = mock.fn(async (): Promise<unknown[]> => []); } } });

const { InternalEventBus } = await import("../../../../shared/events/InternalEventBus.js");
const { DonationRepo } = await import("../DonationRepo.js");

const published: { event: string; payload: Row }[] = [];
InternalEventBus.subscribe(async (_churchId, event, payload) => { published.push({ event, payload: payload as Row }); });

const gift = (overrides: Row = {}): Row => ({ id: "d1", churchId: "c1", batchId: "b1", personId: null, amount: 100, currency: "usd", method: "Check", status: "complete", transactionId: null, donationDate: "2026-12-06", entryTime: "2026-12-06 10:00:00", ...overrides });
const edit = (overrides: Row) => new DonationRepo().save({ ...gift(), donationDate: new Date("2026-12-06T00:00:00Z"), entryTime: new Date("2026-12-06T10:00:00Z"), ...overrides });

// A Donation trigger needs a paid gift and a donor. A gift saved without one of them tells the trigger engine when it has both.
describe("DonationRepo donation.ready", () => {
  beforeEach(() => { published.length = 0; });

  it("announces a gift entered as Anonymous when an edit gives it a donor", async () => {
    rows = [gift()];
    await edit({ personId: "p1" });
    assert.deepEqual(published.map((p) => p.event), ["donation.ready"]);
    assert.equal(published[0].payload.id, "d1");
    assert.equal(published[0].payload.personId, "p1");
  });

  it("stays quiet when a gift that already had a donor is edited", async () => {
    rows = [gift({ personId: "p1" })];
    await edit({ personId: "p1", amount: 120 });
    await edit({ personId: "p2" });
    assert.deepEqual(published, []);
  });

  it("stays quiet when an unpaid gift gets a donor", async () => {
    rows = [gift({ status: "pending" })];
    await edit({ personId: "p1", status: "pending" });
    assert.deepEqual(published, []);
  });

  it("announces a pending gift once when its payment completes", async () => {
    rows = [gift({ personId: "p1", status: "pending", transactionId: "tx1" })];
    const repo = new DonationRepo();
    await repo.updateStatus("c1", "tx1", "complete");
    await repo.updateStatus("c1", "tx1", "complete");
    assert.equal(rows[0].status, "complete");
    assert.deepEqual(published.map((p) => p.event), ["donation.ready"]);
    assert.equal(published[0].payload.status, "complete");
  });

  it("stays quiet when a payment fails, is refunded, or belongs to no donor", async () => {
    const repo = new DonationRepo();
    rows = [gift({ personId: "p1", status: "pending", transactionId: "tx1" })];
    await repo.updateStatus("c1", "tx1", "failed");
    rows = [gift({ personId: "p1", status: "complete", transactionId: "tx2" })];
    await repo.updateStatus("c1", "tx2", "refunded");
    rows = [gift({ status: "pending", transactionId: "tx3" })];
    await repo.updateStatus("c1", "tx3", "complete");
    assert.deepEqual(published, []);
  });

  it("does not announce a refunded gift that a late webhook marks complete", async () => {
    rows = [gift({ personId: "p1", status: "refunded", transactionId: "tx1" })];
    await new DonationRepo().updateStatus("c1", "tx1", "complete");
    assert.deepEqual(published, []);
  });

  it("announces a failed gift when its retry is paid", async () => {
    rows = [gift({ personId: "p1", status: "failed", transactionId: "tx1" })];
    const repo = new DonationRepo();
    assert.equal(await repo.completeRetry("c1", "d1", "tx2"), true);
    assert.equal(await repo.completeRetry("c1", "d1", "tx2"), false);
    assert.deepEqual(published.map((p) => p.event), ["donation.ready"]);
    assert.equal(published[0].payload.transactionId, "tx2");
  });
});
