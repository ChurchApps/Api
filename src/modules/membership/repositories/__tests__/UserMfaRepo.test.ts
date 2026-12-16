import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

let getDbResult: unknown;
const getDb = mock.fn(() => getDbResult);
mock.module("../../db/index.js", { exports: { getDb } });

const { UserMfaRepo } = await import("../UserMfaRepo.js");

function dbReturning(executeTakeFirst: () => Promise<unknown>) {
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "executeTakeFirst") return executeTakeFirst;
      return () => proxy;
    }
  });
  return proxy;
}

describe("UserMfaRepo.isEnabled", () => {
  afterEach(() => mock.restoreAll());

  it("is true only when the row is enabled", async () => {
    getDbResult = dbReturning(async () => ({ enabled: 1 }));
    assert.equal(await new UserMfaRepo().isEnabled("u1"), true);
    getDbResult = dbReturning(async () => ({ enabled: 0 }));
    assert.equal(await new UserMfaRepo().isEnabled("u1"), false);
    getDbResult = dbReturning(async () => null);
    assert.equal(await new UserMfaRepo().isEnabled("u1"), false);
  });

  it("fails closed on missing schema, including errors returned by a worker", async () => {
    for (const error of [new Error("no such table: userMfa"), Object.assign(new Error("query failed"), { code: "ER_NO_SUCH_TABLE" })]) {
      getDbResult = dbReturning(async () => { throw error; });
      await assert.rejects(new UserMfaRepo().isEnabled("u1"), error);
    }
  });

  it("still throws any other database error", async () => {
    getDbResult = dbReturning(async () => { throw Object.assign(new Error("connection lost"), { errno: 2013 }); });
    await assert.rejects(new UserMfaRepo().isEnabled("u1"), { message: /connection lost/ });
  });
});
