import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { sql, type RawBuilder } from "kysely";
import { assertContainsEqual, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "gen_id" },
    DateHelper: { toMysqlDate: (d: Date) => new Date(d).toISOString().slice(0, 19).replace("T", " ") }
  }
});

const { EventRsvpRepo } = await import("../EventRsvpRepo.js");

function recordingDb(results: { execute?: unknown; executeTakeFirst?: unknown } = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => results.execute ?? [];
      if (prop === "executeTakeFirst") return async () => results.executeTakeFirst ?? null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

const firstArg = (calls: { method: string; args: unknown[] }[], method: string) => calls.find((c) => c.method === method)?.args[0];

describe("EventRsvpRepo upsert", () => {
  afterEach(() => getDb.mock.restore());

  const base = { churchId: "c1", eventId: "e1", personId: "p1", occurrenceStart: new Date("2026-08-02T09:00:00Z"), response: "yes" as const };

  it("inserts a new row when no existing response (round-trip, generated id)", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: null });
    getDb.mock.mockImplementation(() => proxy);
    const saved = await new EventRsvpRepo().save({ ...base });
    assert.equal(saved.id, "gen_id");
    assert.equal(firstArg(calls, "insertInto"), "eventRsvps");
    assertObjectContains(firstArg(calls, "values"), { id: "gen_id", eventId: "e1", personId: "p1", response: "yes" });
  });

  it("updates in place (no duplicate) when a response already exists", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: { id: "existing1" } });
    getDb.mock.mockImplementation(() => proxy);
    const saved = await new EventRsvpRepo().save({ ...base, response: "maybe" });
    assert.equal(saved.id, "existing1");
    assert.equal(calls.some((c) => c.method === "insertInto"), false);
    assert.equal(firstArg(calls, "updateTable"), "eventRsvps");
    assertObjectContains(firstArg(calls, "set"), { response: "maybe" });
  });

  it("deleteOwn scopes by all four natural-key columns", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new EventRsvpRepo().deleteOwn("c1", "e1", "p1", base.occurrenceStart);
    assert.equal(firstArg(calls, "deleteFrom"), "eventRsvps");
    // occurrenceStart is compared in its stored string form, so it is passed as sql.ref("occurrenceStart").
    const wheres = calls.filter((c) => c.method === "where").map((c) => (typeof c.args[0] === "string" ? c.args[0] : (c.args[0] as RawBuilder<unknown>).toOperationNode()));
    for (const expected of ["churchId", "eventId", "personId", sql.ref("occurrenceStart").toOperationNode()]) assertContainsEqual(wheres, expected);
  });

  it("loadForGroupWindow joins events and filters by groupId + window", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new EventRsvpRepo().loadForGroupWindow("c1", "g1", new Date("2026-08-01"), new Date("2026-09-01"));
    assert.equal(firstArg(calls, "innerJoin"), "events");
    const wheres = calls.filter((c) => c.method === "where").map((c) => c.args[0]);
    for (const expected of ["eventRsvps.churchId", "events.groupId"]) assertContainsEqual(wheres, expected);
  });
});
