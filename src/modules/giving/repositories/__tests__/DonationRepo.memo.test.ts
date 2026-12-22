import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

type WhereChain = { where: () => WhereChain; execute: () => Promise<void> };
type ReadChain = { selectAll: () => ReadChain; where: () => ReadChain; executeTakeFirst: () => Promise<Record<string, unknown>> };
const inserted: Record<string, unknown>[] = [];
const updated: Record<string, unknown>[] = [];
const db = {
  // save reads the gift before an edit; this one already has its donor.
  selectFrom: () => { const chain: ReadChain = { selectAll: () => chain, where: () => chain, executeTakeFirst: async () => ({ id: "d1", personId: "p1", status: "complete" }) }; return chain; },
  insertInto: () => ({ values: (v: Record<string, unknown>) => { inserted.push(v); return { execute: async () => {} }; } }),
  updateTable: () => ({ set: (v: Record<string, unknown>) => { updated.push(v); const chain: WhereChain = { where: () => chain, execute: async () => {} }; return chain; } })
};
mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "d1" },
    DateHelper: { toMysqlDate: (d: Date) => (d ? d.toISOString() : null) },
    ArrayHelper: { getOne: () => null }
  }
});
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const { DonationRepo } = await import("../DonationRepo.js");

// The donor memo prints on statements; notes stay internal. Both must survive the round trip separately.
describe("DonationRepo memo", () => {
  const repo = new DonationRepo();

  it("writes memo and notes as separate columns on create", async () => {
    await repo.save({ churchId: "c1", amount: 10, donationDate: new Date("2026-11-08T12:00:00Z"), memo: "Youth trip", notes: "internal only" });
    assertObjectContains(inserted[0], { memo: "Youth trip", notes: "internal only" });
  });

  it("writes memo on update", async () => {
    await repo.save({ id: "d1", churchId: "c1", amount: 10, donationDate: new Date("2026-11-08T12:00:00Z"), memo: "Benevolence", notes: "" });
    assertObjectContains(updated[0], { memo: "Benevolence", notes: "" });
  });

  it("maps the memo column back onto the model", () => {
    const model = repo["rowToModel"]({ id: "d1", memo: "Youth trip", notes: "internal only" });
    assert.equal(model.memo, "Youth trip");
    assert.equal(model.notes, "internal only");
  });
});
