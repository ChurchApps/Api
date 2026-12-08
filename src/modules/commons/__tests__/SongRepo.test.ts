import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";

// A chainable stand-in for the Kysely builder that records what insertInto(...).values() receives.
type Row = Record<string, unknown>;
type Builder = Record<string | symbol, (...args: unknown[]) => unknown>;
const inserted: Row[] = [];
const builder: Builder = new Proxy({}, {
  get: (_t, prop) => {
    if (prop === "execute") return async (): Promise<Row[]> => [];
    if (prop === "executeTakeFirst") return async (): Promise<Row | undefined> => undefined;
    if (prop === "values") return (row: Row) => { inserted.push(row); return builder; };
    return () => builder;
  }
});
mock.module("../db/index.js", { exports: { getDb: () => builder } });
mock.module("kysely", { exports: { sql: Object.assign(() => ({ as: () => "expr", execute: async () => ({}) }), { ref: () => "ref" }) } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id000000001" } } });
mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });

const { SongRepo } = await import("../repositories/SongRepo.js");

describe("SongRepo.upsert", () => {
  it("keeps a co-written song's full writer credit on the first publish", async () => {
    inserted.length = 0;
    await new SongRepo().upsert({ assetId: "a1", authorId: "w1", writerCredit: "Elton Smith and Larry Holder" });
    assert.equal(inserted.length, 1);
    assertObjectContains(inserted[0], { assetId: "a1", authorId: "w1", writerCredit: "Elton Smith and Larry Holder" });
  });
});
