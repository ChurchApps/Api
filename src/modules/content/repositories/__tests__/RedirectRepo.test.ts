import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { RedirectRepo } = await import("../RedirectRepo.js");

function recordingDb(results: { execute?: unknown; executeTakeFirst?: unknown } = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "execute") return async () => results.execute ?? [];
        if (prop === "executeTakeFirst") return async () => results.executeTakeFirst ?? null;
        return (...args: unknown[]) => {
          calls.push({ method: prop as string, args });
          return proxy;
        };
      }
    }
  );
  return { proxy, calls };
}

const firstArg = (calls: { method: string; args: unknown[] }[], method: string) => calls.find((c) => c.method === method)?.args[0] as Record<string, unknown>;
const whereCalls = (calls: { method: string; args: unknown[] }[]) => calls.filter((c) => c.method === "where");

describe("RedirectRepo.normalizePath", () => {
  it("adds a leading slash and lowercases", () => {
    assert.equal(RedirectRepo.normalizePath("About-Us"), "/about-us");
  });
  it("keeps an existing leading slash", () => {
    assert.equal(RedirectRepo.normalizePath("/Foo/Bar"), "/foo/bar");
  });
  it("trims whitespace", () => {
    assert.equal(RedirectRepo.normalizePath("  /Foo  "), "/foo");
  });
  it("strips a trailing slash but preserves root", () => {
    assert.equal(RedirectRepo.normalizePath("/foo/"), "/foo");
    assert.equal(RedirectRepo.normalizePath("/"), "/");
  });
  it("passes through empty values", () => {
    assert.equal(RedirectRepo.normalizePath(""), "");
  });
});

describe("RedirectRepo persistence", () => {
  afterEach(() => getDb.mock.restore());

  const redirect = { churchId: "c1", fromPath: "/old", toPath: "/new" };

  it("inserts into redirects with a generated id and createdDate on create", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new RedirectRepo().save({ ...redirect });
    assert.equal(firstArg(calls, "insertInto"), "redirects");
    const values = firstArg(calls, "values");
    assertObjectContains(values, { id: "gen_id", fromPath: "/old", toPath: "/new" });
    assert.ok(values.createdDate instanceof Date);
  });

  it("updates redirects scoped by id + churchId, without changing churchId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new RedirectRepo().save({ id: "x1", ...redirect });
    assert.equal(firstArg(calls, "updateTable"), "redirects");
    assertObjectContains(firstArg(calls, "set"), { fromPath: "/old", toPath: "/new" });
    assert.equal("churchId" in firstArg(calls, "set"), false);
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "id"), true);
    assert.equal(wheres.some((c) => c.args[0] === "churchId"), true);
  });

  it("delete is scoped by id and churchId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new RedirectRepo().delete("c1", "x1");
    assert.equal(firstArg(calls, "deleteFrom"), "redirects");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "id" && c.args[2] === "x1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
  });

  it("loadByFromPath filters by church and fromPath", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new RedirectRepo().loadByFromPath("c1", "/old");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "fromPath" && c.args[2] === "/old"), true);
  });

  it("count returns a number scoped by church", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: { count: 7 } });
    getDb.mock.mockImplementation(() => proxy);
    const n = await new RedirectRepo().count("c1");
    assert.equal(n, 7);
    assert.equal(whereCalls(calls).some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
  });
});
