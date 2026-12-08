import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn<(...a: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { MessageReactionRepo } = await import("../MessageReactionRepo.js");

type Call = { method: string; args: unknown[] };

function recordingDb(results: { execute?: unknown; executeTakeFirst?: unknown } = {}) {
  const calls: Call[] = [];
  const proxy: unknown = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => results.execute ?? [];
      if (prop === "executeTakeFirst") return async () => results.executeTakeFirst ?? null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

const firstArg = (calls: Call[], method: string) => calls.find((c) => c.method === method)?.args[0];

describe("MessageReactionRepo", () => {
  // Only the getDb mock; mock.restoreAll() would also undo the mock.module registrations.
  afterEach(() => getDb.mock.restore());

  it("create inserts with a generated id", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    const saved = await new MessageReactionRepo().create({ churchId: "c1", messageId: "m1", conversationId: "conv1", personId: "p1", emoji: "👍" });
    assert.equal(saved.id, "gen_id");
    assert.equal(firstArg(calls, "insertInto"), "messageReactions");
    assertObjectContains(firstArg(calls, "values"), { id: "gen_id", messageId: "m1", emoji: "👍" });
  });

  it("loadOne scopes by message + person + emoji", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: null });
    getDb.mock.mockImplementation(() => proxy);
    await new MessageReactionRepo().loadOne("c1", "m1", "p1", "👍");
    const wheres = calls.filter((c) => c.method === "where").map((c) => c.args[0]);
    for (const w of ["churchId", "messageId", "personId", "emoji"]) assert.ok(wheres.includes(w), `expected where on ${w}`);
  });

  it("loadForMessages returns [] for an empty id list without querying", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    const result = await new MessageReactionRepo().loadForMessages("c1", []);
    assert.deepEqual(result, []);
    assert.equal(calls.length, 0);
  });

  it("loadForMessages filters by churchId and an in() list of message ids", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new MessageReactionRepo().loadForMessages("c1", ["m1", "m2"]);
    const inCall = calls.find((c) => c.method === "where" && c.args[1] === "in");
    assert.equal(inCall?.args[0], "messageId");
    assert.deepEqual(inCall?.args[2], ["m1", "m2"]);
  });
});
