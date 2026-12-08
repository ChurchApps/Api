import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";
const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { AssignmentRepo } = await import("../AssignmentRepo.js");

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy = new Proxy<Record<string, unknown>>({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => [];
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

const wheres = (calls: { method: string; args: unknown[] }[]) => calls.filter((c) => c.method === "where" && typeof c.args[0] === "string").map((c) => c.args);
// expect(items).toEqual(expect.arrayContaining(expected))
const assertContainsAll = (items: unknown[], expected: unknown[]) => expected.forEach((e) => assertContainsEqual(items, e));

describe("AssignmentRepo picker queries", () => {
  // jest's resetAllMocks(): clear calls and drop the implementation.
  afterEach(() => { getDb.mock.resetCalls(); getDb.mock.mockImplementation(() => undefined); });

  it("loadLastServed narrows to the church and the given people", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new AssignmentRepo().loadLastServed("c1", { personIds: ["p1", "p2"], before: new Date("2026-12-06") });
    assertContainsAll(wheres(calls), [["a.churchId", "=", "c1"], ["a.personId", "in", ["p1", "p2"]]]);
  });

  it("loadLastServed with no options keeps the church-wide query auto-schedule uses", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new AssignmentRepo().loadLastServed("c1");
    assert.deepEqual(wheres(calls), [["a.churchId", "=", "c1"]]);
  });

  it("loadSameDayForPeople narrows to the church and people, skipping the position being filled", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new AssignmentRepo().loadSameDayForPeople("c1", new Date("2026-12-06"), ["p1"], "pos1");
    assertContainsAll(wheres(calls), [["a.churchId", "=", "c1"], ["a.personId", "in", ["p1"]], ["a.positionId", "!=", "pos1"]]);
  });

  it("runs no query for an empty team", async () => {
    const repo = new AssignmentRepo();
    assert.deepEqual(await repo.loadLastServed("c1", { personIds: [] }), []);
    assert.deepEqual(await repo.loadSameDayForPeople("c1", new Date(), []), []);
    assert.equal(getDb.mock.callCount(), 0);
  });
});
