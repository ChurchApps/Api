import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { FileRepo } = await import("../FileRepo.js");

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute" || prop === "executeTakeFirst") return async (): Promise<unknown[]> => [];
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

describe("FileRepo.deleteForContent", () => {
  afterEach(() => getDb.mock.restore());

  it("deletes files scoped to church, contentType, and contentId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new FileRepo().deleteForContent("c1", "arrangement", "a1");
    assert.equal(calls.find((c) => c.method === "deleteFrom")?.args[0], "files");
    const church = calls.find((c) => c.method === "where" && c.args[0] === "churchId");
    const type = calls.find((c) => c.method === "where" && c.args[0] === "contentType");
    const id = calls.find((c) => c.method === "where" && c.args[0] === "contentId");
    assert.deepEqual(church?.args, ["churchId", "=", "c1"]);
    assert.deepEqual(type?.args, ["contentType", "=", "arrangement"]);
    assert.deepEqual(id?.args, ["contentId", "=", "a1"]);
  });
});
