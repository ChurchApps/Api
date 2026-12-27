import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "usr_gen" } } });
mock.module("../../helpers/index.js", { exports: { DateHelper: { toMysqlDate: (d: unknown) => d ?? null } } });

const { UserRepo } = await import("../UserRepo.js");
const { AuthGuidHelper } = await import("../../helpers/AuthGuidHelper.js");

type Eb = ((col: string, op: string, val: string) => string) & { or: (arr: string[]) => string[] };

function recordingDb(results: unknown[] = []) {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy<Record<string, unknown>>({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => results;
      if (prop === "executeTakeFirst") return async () => results[0] ?? null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

describe("UserRepo.loadByAuthGuid", () => {
  it("matches legacy plaintext or the hashed prefix", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    const raw = "11111111-1111-4111-8111-111111111111";
    await new UserRepo().loadByAuthGuid(raw);
    const where = calls.find((c) => c.method === "where");
    assert.ok(where);
    const ebCalls: { col: string; op: string; val: string }[] = [];
    const eb: Eb = Object.assign(
      (col: string, op: string, val: string) => { ebCalls.push({ col, op, val }); return `${col}${op}${val}`; },
      { or: (arr: string[]) => arr }
    );
    (where.args[0] as (eb: Eb) => unknown)(eb);
    assert.deepEqual(ebCalls, [
      { col: "authGuid", op: "=", val: raw },
      { col: "authGuid", op: "like", val: AuthGuidHelper.hash(raw) + ":%" }
    ]);
  });

  it("returns null for an empty guid", async () => {
    const { proxy } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new UserRepo().loadByAuthGuid(""), null);
  });

  it("returns null without a query for a guid that is not text", async () => {
    const { proxy, calls } = recordingDb([{ id: "u1" }]);
    getDb.mock.mockImplementation(() => proxy);
    for (const value of [1, true, [0], { authGuid: 1 }]) assert.equal(await new UserRepo().loadByAuthGuid(value as unknown as string), null);
    assert.equal(calls.length, 0);
  });
});

describe("UserRepo.consumeAuthGuid", () => {
  it("swaps the guid only while the stored value still matches", async () => {
    const { proxy, calls } = recordingDb([{ numUpdatedRows: BigInt(1) }]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new UserRepo().consumeAuthGuid("u1", "old", "old:1"), true);
    assert.deepEqual(calls.find((c) => c.method === "updateTable")?.args, ["users"]);
    assert.deepEqual(calls.find((c) => c.method === "set")?.args, [{ authGuid: "old:1" }]);
    assert.deepEqual(calls.filter((c) => c.method === "where").map((c) => c.args), [
      ["id", "=", "u1"],
      ["authGuid", "=", "old"]
    ]);
  });

  it("reports failure when the race was already lost", async () => {
    const { proxy } = recordingDb([{ numUpdatedRows: BigInt(0) }]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new UserRepo().consumeAuthGuid("u1", "old", "old:1"), false);
  });

  it("does not issue a no-op or unguarded update", async () => {
    const { proxy, calls } = recordingDb([{ numUpdatedRows: BigInt(1) }]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new UserRepo().consumeAuthGuid("u1", "same", "same"), false);
    assert.equal(await new UserRepo().consumeAuthGuid("u1", "", "new"), false);
    assert.equal(await new UserRepo().consumeAuthGuid("", "old", "new"), false);
    assert.equal(calls.length, 0);
  });
});

describe("UserRepo.consumeVerification", () => {
  it("clears the code only while the stored hash still matches", async () => {
    const { proxy, calls } = recordingDb([{ numUpdatedRows: BigInt(1) }]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new UserRepo().consumeVerification("u1", "login:hash"), true);
    assert.deepEqual(calls.find((c) => c.method === "set")?.args, [{ verificationCode: null, verificationExpires: null, verificationAttempts: 0 }]);
    assert.deepEqual(calls.filter((c) => c.method === "where").map((c) => c.args), [
      ["id", "=", "u1"],
      ["verificationCode", "=", "login:hash"]
    ]);
  });

  it("reports failure when another request already used the code", async () => {
    const { proxy } = recordingDb([{ numUpdatedRows: BigInt(0) }]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new UserRepo().consumeVerification("u1", "login:hash"), false);
  });

  it("does not issue an unguarded update", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new UserRepo().consumeVerification("u1", ""), false);
    assert.equal(calls.length, 0);
  });
});

describe("UserRepo.recordLogin", () => {
  it("updates only the sign-in timestamp for the authenticated user", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new UserRepo().recordLogin("u1", new Date());
    assert.deepEqual(calls.find(c => c.method === "updateTable")?.args, ["users"]);
    assert.deepEqual(Object.keys(calls.find(c => c.method === "set").args[0] as object), ["lastLogin"]);
    assert.deepEqual(calls.find(c => c.method === "where")?.args, ["id", "=", "u1"]);
  });
});
