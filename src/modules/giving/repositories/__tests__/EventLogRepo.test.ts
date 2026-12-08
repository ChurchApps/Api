import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { EventLog } from "../../models/index.js";
import { objectContains } from "../../../../__tests__/assertHelpers.js";

const mockedGetDb = mock.fn<() => unknown>();
mock.module("../../db/index.js", { exports: { getDb: mockedGetDb } });
// apihelper ships untransformed ESM; stub the only symbol EventLogRepo uses.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "evt_generated" } } });

const { EventLogRepo, isDuplicateKeyError } = await import("../EventLogRepo.js");

type SelectChain = { where: () => SelectChain; limit: () => SelectChain; executeTakeFirst: () => Promise<unknown> };
type UpdateChain = { set: () => UpdateChain; where: () => UpdateChain; execute: () => Promise<void> };

describe("isDuplicateKeyError", () => {
  it("matches MySQL errno 1062", () => assert.equal(isDuplicateKeyError({ errno: 1062 }), true));
  it("matches ER_DUP_ENTRY code", () => assert.equal(isDuplicateKeyError({ code: "ER_DUP_ENTRY" }), true));
  it("matches a duplicate-entry message", () =>
    assert.equal(isDuplicateKeyError({ message: "Duplicate entry 'C1-pi_1' for key 'idx_eventLogs_church_provider'" }), true));
  it("does not match unrelated errors", () => {
    assert.equal(isDuplicateKeyError({ errno: 1213, message: "Deadlock found" }), false);
    assert.equal(isDuplicateKeyError(null), false);
    assert.equal(isDuplicateKeyError(undefined), false);
  });
});

// Concurrent webhooks: the duplicate surfaces so DonateController answers 200 without processing twice.
describe("EventLogRepo.create idempotency under the unique constraint", () => {
  const buildDb = (opts: { insertError?: unknown; existingRow?: Partial<EventLog> }) => ({
    insertInto: () => ({ values: () => ({ execute: () => (opts.insertError ? Promise.reject(opts.insertError) : Promise.resolve()) }) }),
    selectFrom: () => ({
      selectAll: () => {
        const chain: SelectChain = {
          where: () => chain,
          limit: () => chain,
          executeTakeFirst: () => Promise.resolve(opts.existingRow ?? null)
        };
        return chain;
      }
    })
  });

  afterEach(() => mock.restoreAll());

  it("rethrows the duplicate when a concurrent insert already claimed the event, so the loser skips processing", async () => {
    const existing = { id: "evt_winner", churchId: "C1", providerId: "pi_1", resolved: false };
    mockedGetDb.mock.mockImplementation(() => buildDb({ insertError: { errno: 1062 }, existingRow: existing }));
    const repo = new EventLogRepo();
    await assert.rejects(repo["create"]({ churchId: "C1", providerId: "pi_1", provider: "stripe", eventType: "charge.succeeded" } as EventLog), (e) => objectContains(e, { errno: 1062 }));
  });

  it("rethrows non-duplicate insert errors", async () => {
    mockedGetDb.mock.mockImplementation(() => buildDb({ insertError: { errno: 1213, message: "Deadlock found" } }));
    const repo = new EventLogRepo();
    await assert.rejects(repo["create"]({ churchId: "C1", providerId: "pi_2", provider: "stripe" } as EventLog), (e) => objectContains(e, { errno: 1213 }));
  });

  it("inserts normally when there is no conflict", async () => {
    mockedGetDb.mock.mockImplementation(() => buildDb({}));
    const repo = new EventLogRepo();
    const result = await repo["create"]({ id: "evt_new", churchId: "C1", providerId: "pi_3", provider: "stripe" });
    assert.equal(result.id, "evt_new");
  });
});

// Production: POST /giving/eventLog [{ id, resolved }] (B1Admin's resolve toggle) 500'd with ER_DUP_ENTRY on eventLogs.PRIMARY,
// because a save without providerId always inserted, even for an event that already has an id.
describe("EventLogRepo.save for an existing event", () => {
  afterEach(() => mock.restoreAll());

  it("updates resolved instead of inserting the same id again", async () => {
    const ops: string[] = [];
    const chain: UpdateChain = { set: () => chain, where: () => chain, execute: () => { ops.push("update"); return Promise.resolve(); } };
    mockedGetDb.mock.mockImplementation(() => ({
      insertInto: () => ({ values: () => ({ execute: () => { ops.push("insert"); return Promise.reject({ errno: 1062, code: "ER_DUP_ENTRY" }); } }) }),
      updateTable: () => chain
    }));
    const result = await new EventLogRepo().save({ id: "evt_existing", churchId: "C1", resolved: true });
    assert.deepEqual(ops, ["update"]);
    assert.equal(result.resolved, true);
  });
});
