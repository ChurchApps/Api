import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { Kysely, MysqlDialect } from "kysely";
import type { CompiledQuery, MysqlPool } from "kysely";

const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "la_gen" } } });

const { LoginAttemptRepo } = await import("../LoginAttemptRepo.js");

interface Call {
  method: string;
  args: unknown[];
}

function recordingDb(opts: { executeTakeFirst?: unknown } = {}) {
  const calls: Call[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => [];
      if (prop === "executeTakeFirst") return async () => opts.executeTakeFirst ?? null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}
const whereCalls = (calls: Call[]) => calls.filter((c) => c.method === "where");

describe("LoginAttemptRepo.loadCount", () => {
  afterEach(() => mock.restoreAll());

  it("reads the counter for the key, ignoring rows older than the window", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: { attemptCount: 7 } });
    getDb.mock.mockImplementation(() => (proxy));
    assert.equal(await new LoginAttemptRepo().loadCount("account|a@b.c", 900), 7);
    assert.equal(calls.find((c) => c.method === "selectFrom")?.args[0], "loginAttempts");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "attemptKey" && c.args[2] === "account|a@b.c"), true);
    assert.equal(wheres.some((c) => c.args[0] === "windowStart" && c.args[1] === ">"), true);
  });

  it("treats a missing row as zero attempts", async () => {
    const { proxy } = recordingDb({ executeTakeFirst: null });
    getDb.mock.mockImplementation(() => (proxy));
    assert.equal(await new LoginAttemptRepo().loadCount("ip|1.1.1.1", 900), 0);
  });
});

// The counter has to survive concurrent Lambda containers, so the increment must be a single
// atomic upsert rather than a read-modify-write. Compile it and check the statement itself.
describe("LoginAttemptRepo.increment", () => {
  afterEach(() => mock.restoreAll());

  it("issues one upsert that rolls the window over when the row has expired", async () => {
    // Real MySQL compiler, no connection: capture the statement instead of running it.
    const mysql = new Kysely<never>({ dialect: new MysqlDialect({ pool: {} as MysqlPool }) });
    const executor = mysql.getExecutor();
    let compiled: CompiledQuery | null = null;
    mock.method(executor, "executeQuery", async (query: CompiledQuery) => { compiled = query; return { rows: [] }; });
    getDb.mock.mockImplementation(() => ({ getExecutor: () => executor }));

    await new LoginAttemptRepo().increment("account|a@b.c", 900);

    const sqlText = compiled.sql.replace(/\s+/g, " ");
    assert.ok(sqlText.includes("INSERT INTO loginAttempts (id, attemptKey, attemptCount, windowStart) VALUES (?, ?, 1, NOW())"));
    assert.ok(sqlText.includes("ON DUPLICATE KEY UPDATE"));
    assert.ok(sqlText.includes("attemptCount = IF(windowStart < DATE_SUB(NOW(), INTERVAL ? SECOND), 1, attemptCount + 1)"));
    assert.ok(sqlText.includes("windowStart = IF(windowStart < DATE_SUB(NOW(), INTERVAL ? SECOND), NOW(), windowStart)"));
    assert.deepEqual(compiled.parameters, ["la_gen", "account|a@b.c", 900, 900]);
  });
});

describe("LoginAttemptRepo cleanup", () => {
  afterEach(() => mock.restoreAll());

  it("clears the given keys", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => (proxy));
    await new LoginAttemptRepo().clear(["account|a@b.c", "ip|1.1.1.1"]);
    assert.equal(calls.find((c) => c.method === "deleteFrom")?.args[0], "loginAttempts");
    assert.deepEqual(whereCalls(calls)[0].args[2], ["account|a@b.c", "ip|1.1.1.1"]);
  });

  it("does not issue a query for an empty key list", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => (proxy));
    await new LoginAttemptRepo().clear([]);
    assert.deepEqual(calls, []);
  });

  it("deleteOld drops rows past the retention cutoff", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => (proxy));
    await new LoginAttemptRepo().deleteOld(1);
    assert.equal(calls.find((c) => c.method === "deleteFrom")?.args[0], "loginAttempts");
    assert.equal(whereCalls(calls)[0].args[0], "windowStart");
    assert.equal(whereCalls(calls)[0].args[1], "<");
  });
});
