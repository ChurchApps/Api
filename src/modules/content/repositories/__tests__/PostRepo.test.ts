import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { PostRepo } = await import("../PostRepo.js");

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

const firstArg = (calls: { method: string; args: unknown[] }[], method: string) => calls.find((c) => c.method === method)?.args[0];
const whereCalls = (calls: { method: string; args: unknown[] }[]) => calls.filter((c) => c.method === "where");

describe("PostRepo persistence", () => {
  afterEach(() => getDb.mock.restore());

  const post = { churchId: "c1", title: "Hello", slug: "hello", excerpt: "hi", content: "Hello **world**", category: "News", tags: "a,b", publishDate: new Date() };

  it("inserts into posts with a generated id on create", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().save({ ...post });
    assert.equal(firstArg(calls, "insertInto"), "posts");
    assertObjectContains(firstArg(calls, "values"), { id: "gen_id", content: "Hello **world**", slug: "hello", category: "News", tags: "a,b" });
  });

  it("updates posts scoped by id + churchId, without changing churchId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().save({ id: "x1", ...post });
    assert.equal(firstArg(calls, "updateTable"), "posts");
    assertObjectContains(firstArg(calls, "set"), { slug: "hello", title: "Hello" });
    assert.equal("churchId" in (firstArg(calls, "set") as object), false);
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "id"), true);
    assert.equal(wheres.some((c) => c.args[0] === "churchId"), true);
  });

  it("delete is scoped by id and churchId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().delete("c1", "x1");
    assert.equal(firstArg(calls, "deleteFrom"), "posts");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "id" && c.args[2] === "x1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
  });
});

describe("PostRepo published queries", () => {
  afterEach(() => getDb.mock.restore());

  it("loadPublished filters to church, published-and-past, newest first", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().loadPublished("c1");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "publishDate" && c.args[1] === "is not" && c.args[2] === null), true);
    assert.equal(wheres.some((c) => c.args[0] === "publishDate" && c.args[1] === "<="), true);
    assert.equal(firstArg(calls, "orderBy"), "publishDate");
    const order = calls.find((c) => c.method === "orderBy");
    assert.equal(order?.args[1], "desc");
  });

  it("loadPublished applies category, tag, pagination when provided", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().loadPublished("c1", { categories: ["News"], tag: "worship", limit: 10, offset: 20 });
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => typeof c.args[0] !== "string" && c.args[1] === "=" && c.args[2] === "News"), true);
    const predicate = wheres.find(c => c.args.length === 1)?.args[0] as { toOperationNode(): { sqlFragments: string[]; parameters: { value: string }[] } };
    const expression = predicate.toOperationNode();
    assert.equal(expression.sqlFragments[0], "tags REGEXP ");
    assert.equal(expression.parameters[0].value, "(^|,)[[:space:]]*worship[[:space:]]*(,|$)");
    assert.equal(firstArg(calls, "limit"), 10);
    assert.equal(firstArg(calls, "offset"), 20);
  });

  it("excludeIds drops posts in the query so paging stays correct", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().loadPublished("c1", { limit: 10, excludeIds: ["p1", "p2"] });
    await new PostRepo().loadPublishedCategories("c1", ["p3"]);
    assert.deepEqual(whereCalls(calls).filter((c) => c.args[0] === "id").map((c) => c.args), [["id", "not in", ["p1", "p2"]], ["id", "not in", ["p3"]]]);
  });

  it("an empty excludeIds adds no condition", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().loadPublished("c1", { excludeIds: [] });
    await new PostRepo().loadPublishedCategories("c1", []);
    assert.equal(whereCalls(calls).some((c) => c.args[0] === "id"), false);
  });

  it("never writes the audience to the posts table", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().save({ churchId: "c1", title: "A", visibility: "members" });
    await new PostRepo().save({ id: "x1", churchId: "c1", title: "A", visibility: "members" });
    assert.equal("visibility" in (firstArg(calls, "values") as object), false);
    assert.equal("visibility" in (firstArg(calls, "set") as object), false);
  });

  it("loadPublishedBySlug requires a published, past slug", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: null });
    getDb.mock.mockImplementation(() => proxy);
    await new PostRepo().loadPublishedBySlug("c1", "hello");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "slug" && c.args[2] === "hello"), true);
    assert.equal(wheres.some((c) => c.args[0] === "publishDate" && c.args[1] === "is not"), true);
  });
});
