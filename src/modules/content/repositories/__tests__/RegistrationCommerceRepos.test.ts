import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertContainsEqual, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "gen_id" },
    DateHelper: { toMysqlDate: (d: Date) => d }
  }
});
const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });

// The atomic guards run via kysely's tagged `sql` template; mock it to capture the
// query text and return a configurable affected-rows result.
let sqlResult: { numAffectedRows: bigint } = { numAffectedRows: 0n };
const sqlCalls: string[] = [];
mock.module("kysely", {
  exports: {
    sql: Object.assign(
      (strings: TemplateStringsArray, ..._vals: unknown[]) => ({
        execute: async () => {
          sqlCalls.push(strings.join("?"));
          return sqlResult;
        }
      }),
      { ref: () => ({}) }
    )
  }
});

const { RegistrationRepo } = await import("../RegistrationRepo.js");
const { RegistrationMemberRepo } = await import("../RegistrationMemberRepo.js");
const { RegistrationSelectionChoiceRepo } = await import("../RegistrationSelectionChoiceRepo.js");

function recordingDb(results: { execute?: unknown; executeTakeFirst?: unknown } = {}) {
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => results.execute ?? [];
      if (prop === "executeTakeFirst") return async () => results.executeTakeFirst ?? null;
      return () => proxy;
    }
  });
  return proxy;
}

beforeEach(() => {
  sqlResult = { numAffectedRows: 0n };
  sqlCalls.length = 0;
});

describe("RegistrationRepo.atomicInsertWithCapacityCheck", () => {
  it("returns false when the guarded INSERT affects 0 rows (event full)", async () => {
    getDb.mock.mockImplementation(() => recordingDb());
    sqlResult = { numAffectedRows: 0n };
    const ok = await new RegistrationRepo().atomicInsertWithCapacityCheck({ churchId: "c1", eventId: "e1", status: "confirmed" }, 50);
    assert.equal(ok, false);
    assert.ok(sqlCalls[0].includes("status IN ('pending','confirmed')"));
  });

  it("returns true when a slot is available", async () => {
    getDb.mock.mockImplementation(() => recordingDb());
    sqlResult = { numAffectedRows: 1n };
    const ok = await new RegistrationRepo().atomicInsertWithCapacityCheck({ churchId: "c1", eventId: "e1", status: "confirmed" }, 50);
    assert.equal(ok, true);
  });

  it("skips the guard entirely when capacity is null", async () => {
    getDb.mock.mockImplementation(() => recordingDb());
    const ok = await new RegistrationRepo().atomicInsertWithCapacityCheck({ churchId: "c1", eventId: "e1", status: "confirmed" }, null);
    assert.equal(ok, true);
    assert.equal(sqlCalls.length, 0);
  });
});

describe("RegistrationMemberRepo.atomicInsertWithTypeCapacity", () => {
  it("returns false when the per-type guard rejects (type full)", async () => {
    getDb.mock.mockImplementation(() => recordingDb());
    sqlResult = { numAffectedRows: 0n };
    const ok = await new RegistrationMemberRepo().atomicInsertWithTypeCapacity({ churchId: "c1", registrationId: "r1", registrationTypeId: "t1", firstName: "A", lastName: "B" }, 2);
    assert.equal(ok, false);
    assert.ok(sqlCalls[0].includes("m.registrationTypeId="));
  });

  it("does a plain insert (no guard) when the type has no capacity", async () => {
    getDb.mock.mockImplementation(() => recordingDb());
    const ok = await new RegistrationMemberRepo().atomicInsertWithTypeCapacity({ churchId: "c1", registrationId: "r1", registrationTypeId: "t1" }, null);
    assert.equal(ok, true);
    assert.equal(sqlCalls.length, 0);
  });
});

describe("RegistrationSelectionChoiceRepo.atomicInsertWithCapacityCheck", () => {
  it("uses a SUM(quantity) guard and returns false when it would exceed capacity", async () => {
    getDb.mock.mockImplementation(() => recordingDb());
    sqlResult = { numAffectedRows: 0n };
    const ok = await new RegistrationSelectionChoiceRepo().atomicInsertWithCapacityCheck({ churchId: "c1", registrationId: "r1", selectionId: "s1", quantity: 3 }, 50);
    assert.equal(ok, false);
    assert.ok(sqlCalls[0].includes("SUM(c.quantity)"));
  });
});

describe("RegistrationRepo.promoteFromWaitlist", () => {
  it("returns null when there is no waitlisted candidate", async () => {
    getDb.mock.mockImplementation(() => recordingDb({ executeTakeFirst: null }));
    const promoted = await new RegistrationRepo().promoteFromWaitlist("c1", "e1", 50);
    assert.equal(promoted, null);
  });

  it("promotes the oldest waitlisted row via a guarded UPDATE when a spot frees", async () => {
    getDb.mock.mockImplementation(() => recordingDb({ executeTakeFirst: { id: "r9", personId: "p9", status: "waitlisted", totalAmount: 25, amountPaid: 0 } }));
    sqlResult = { numAffectedRows: 1n };
    const promoted = await new RegistrationRepo().promoteFromWaitlist("c1", "e1", 50);
    assertObjectContains(promoted, { id: "r9", status: "pending" });
    assert.ok(sqlCalls[0].includes("status='waitlisted'"));
  });

  it("confirms a free registration straight off the waitlist", async () => {
    getDb.mock.mockImplementation(() => recordingDb({ executeTakeFirst: { id: "r9", status: "waitlisted", totalAmount: 0, amountPaid: 0 } }));
    sqlResult = { numAffectedRows: 1n };
    const promoted = await new RegistrationRepo().promoteFromWaitlist("c1", "e1", 50);
    assertObjectContains(promoted, { id: "r9", status: "confirmed" });
  });

  it("returns null when the guarded UPDATE loses the race (0 rows)", async () => {
    getDb.mock.mockImplementation(() => recordingDb({ executeTakeFirst: { id: "r9", status: "waitlisted" } }));
    sqlResult = { numAffectedRows: 0n };
    const promoted = await new RegistrationRepo().promoteFromWaitlist("c1", "e1", 50);
    assert.equal(promoted, null);
  });
});

describe("RegistrationRepo.loadRegisteredPersonIds", () => {
  function whereRecordingDb(rows: { personId: string | null }[]) {
    const wheres: unknown[][] = [];
    const proxy: Record<string, unknown> = new Proxy({}, {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "execute") return async () => rows;
        if (prop === "where") return (...args: unknown[]) => { wheres.push(args); return proxy; };
        return () => proxy;
      }
    });
    return { proxy, wheres };
  }

  it("skips the query when there is nobody to check", async () => {
    getDb.mock.resetCalls();
    assert.deepEqual(await new RegistrationRepo().loadRegisteredPersonIds("c1", "e1", []), []);
    assert.equal(getDb.mock.callCount(), 0);
  });

  it("scopes to the church and event, ignores cancelled registrations, and dedupes", async () => {
    const { proxy, wheres } = whereRecordingDb([{ personId: "p1" }, { personId: "p1" }, { personId: null }]);
    getDb.mock.mockImplementation(() => proxy);
    const ids = await new RegistrationRepo().loadRegisteredPersonIds("c1", "e1", ["p1", "p2"], "r1");
    assert.deepEqual(ids, ["p1"]);
    for (const expected of [
      ["churchId", "=", "c1"],
      ["eventId", "=", "e1"],
      ["status", "<>", "cancelled"],
      ["personId", "in", ["p1", "p2"]],
      ["id", "<>", "r1"],
      ["r.churchId", "=", "c1"],
      ["r.eventId", "=", "e1"],
      ["r.status", "<>", "cancelled"],
      ["m.personId", "in", ["p1", "p2"]],
      ["r.id", "<>", "r1"]
    ]) assertContainsEqual(wheres, expected);
  });
});
