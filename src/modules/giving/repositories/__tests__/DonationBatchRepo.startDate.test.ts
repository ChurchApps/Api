import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

const db = sqliteFixture("giving");
mock.module("../../db/index.js", { exports: { getDb: () => db } });
const { DonationBatchRepo } = await import("../DonationBatchRepo.js");

describe("DonationBatchRepo from a start date", () => {
  before(async () => {
    await db.insertInto("donationBatches" as never).values([
      { id: "old", churchId: "c1", name: "Old", batchDate: "2026-11-30" },
      { id: "new", churchId: "c1", name: "New", batchDate: "2026-12-01" }
    ] as never).execute();
    await db.insertInto("donations" as never).values(["old", "new", "new"].map((batchId, i) =>
      ({ id: "d" + i, churchId: "c1", batchId, amount: 10, currency: "usd", status: "complete", donationDate: "2026-12-01" })) as never).execute();
  });

  after(() => db.destroy());

  it("leaves out older batches and their gifts", async () => {
    const repo = new DonationBatchRepo();
    const batches = await repo.loadAll("c1", "2026-12-01");
    assert.deepEqual(batches.map((b) => [b.id, Number(b.donationCount), Number(b.totalAmount)]), [["new", 2, 20]]);
    assert.deepEqual([...(await repo.loadAmountsByCurrency("c1", undefined, "2026-12-01")).keys()], ["new"]);
  });

  it("still returns every batch without one", async () => {
    const repo = new DonationBatchRepo();
    assert.deepEqual((await repo.loadAll("c1")).map((b) => b.id), ["new", "old"]);
    assert.equal((await repo.loadAmountsByCurrency("c1")).size, 2);
  });
});
