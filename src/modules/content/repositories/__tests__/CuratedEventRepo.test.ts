import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: undefined, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { CuratedEventRepo } = await import("../CuratedEventRepo.js");

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "execute") return async (): Promise<unknown[]> => [];
        return (...args: unknown[]) => {
          calls.push({ method: prop as string, args });
          return proxy;
        };
      }
    }
  );
  return { proxy, calls };
}

const filtersPublic = (calls: { method: string; args: unknown[] }[]) =>
  calls.some((c) => c.method === "where" && c.args[0] === "e.visibility" && c.args[2] === "public");

describe("CuratedEventRepo.loadForEvents (#1211)", () => {
  it("only returns public events by default (public calendar, ICS feed)", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new CuratedEventRepo().loadForEvents("CAL1", "c1");
    assert.equal(filtersPublic(calls), true);
  });

  it("includes private events when asked (admin curated calendar)", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new CuratedEventRepo().loadForEvents("CAL1", "c1", true);
    assert.equal(filtersPublic(calls), false);
  });
});

describe("CuratedEventRepo.loadForEvents de-duplicates (#1337)", () => {
  it("returns an event once when it is on the calendar on its own and through its group", async () => {
    const rows = [
      { id: "single", eventId: "e1", curatedGroupId: "g1", realEventId: "e1", title: "Kids Night" },
      { id: "group", eventId: null, curatedGroupId: "g1", realEventId: "e1", title: "Kids Night" },
      { id: "group", eventId: null, curatedGroupId: "g1", realEventId: "e2", title: "Other" }
    ];
    const chain: Record<string, unknown> = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : p === "execute" ? async () => rows : () => chain) });
    getDb.mock.mockImplementation(() => chain);
    const result = await new CuratedEventRepo().loadForEvents("CAL1", "c1");
    assert.deepEqual(result.map((r) => r.realEventId), ["e1", "e2"]);
    assert.equal(result[0].id, "group");
  });
});
