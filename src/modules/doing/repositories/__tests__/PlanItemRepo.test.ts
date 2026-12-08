import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertContainsEqual, assertObjectContains } from "../../../../__tests__/assertHelpers.js";
const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { PlanItemRepo } = await import("../PlanItemRepo.js");
import type { PlanItem } from "../../models/index.js";

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy = new Proxy<Record<string, unknown>>({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => [];
      if (prop === "executeTakeFirst") return async () => null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

const firstArg = (calls: { method: string; args: unknown[] }[], method: string) => calls.find((c) => c.method === method)?.args[0] as Partial<PlanItem> | undefined;

describe("PlanItemRepo positionId", () => {
  afterEach(() => getDb.mock.restore());

  it("persists positionId on create", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    const saved = await new PlanItemRepo().save({ churchId: "c1", planId: "pl1", label: "Sermon", positionId: "pos1" });
    assert.equal(saved.id, "gen_id");
    assert.equal(firstArg(calls, "insertInto"), "planItems");
    assertObjectContains(firstArg(calls, "values"), { id: "gen_id", planId: "pl1", positionId: "pos1" });
  });

  it("persists positionId on update", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PlanItemRepo().save({ id: "pi1", churchId: "c1", planId: "pl1", label: "Sermon", positionId: "pos2" });
    assert.equal(calls.some((c) => c.method === "insertInto"), false);
    assert.equal(firstArg(calls, "updateTable"), "planItems");
    assertObjectContains(firstArg(calls, "set"), { positionId: "pos2" });
  });

  it("clears positionId on update when the saved item no longer has one", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PlanItemRepo().save({ id: "pi1", churchId: "c1", planId: "pl1", label: "Sermon" });
    const set = firstArg(calls, "set");
    assert.ok("positionId" in set);
    assert.equal(set.positionId, null);
  });
});

describe("PlanItemRepo.loadSongsByDateRange", () => {
  afterEach(() => getDb.mock.restore());

  it("selects only the church's song items on plans in the date range", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PlanItemRepo().loadSongsByDateRange("c1", "2026-10-01", "2026-11-30");
    const wheres = calls.filter((c) => c.method === "where").map((c) => c.args.slice(0, 2));
    for (const expected of [["pi.churchId", "="], ["pi.itemType", "in"], ["pi.relatedId", "is not"], ["p.serviceDate", ">="], ["p.serviceDate", "<="]]) assertContainsEqual(wheres, expected);
    assert.equal(calls.find((c) => c.method === "where" && c.args[0] === "pi.churchId")?.args[2], "c1");
    assert.deepEqual(calls.find((c) => c.method === "where" && c.args[0] === "pi.itemType")?.args[2], ["arrangementKey", "song"]);
    assert.equal(calls.find((c) => c.method === "innerJoin")?.args[0], "plans as p");
  });
});
