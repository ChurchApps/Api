import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

// A chainable stand-in for the Kysely builder that records the order clauses loadQueue applies.
type Builder = Record<string | symbol, (...args: unknown[]) => unknown>;
const calls: { orderBy: [string, string][]; where: unknown[][] } = { orderBy: [], where: [] };
const builder: Builder = new Proxy({}, {
  get: (_t, prop) => {
    if (prop === "execute") return async (): Promise<Record<string, unknown>[]> => [];
    if (prop === "executeTakeFirst") return async (): Promise<Record<string, unknown> | undefined> => undefined;
    if (prop === "orderBy") return (col: string, dir: string) => { calls.orderBy.push([col, dir]); return builder; };
    if (prop === "where") return (...args: unknown[]) => { calls.where.push(args); return builder; };
    return () => builder;
  }
});
mock.module("../db/index.js", { exports: { getDb: () => builder } });
mock.module("kysely", { exports: { sql: Object.assign(() => ({ as: () => "expr", execute: async () => ({}) }), { ref: () => "ref" }) } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id000000001" } } });
mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });

const { SubmissionRepo } = await import("../repositories/SubmissionRepo.js");

describe("SubmissionRepo.loadQueue", () => {
  it("orders by triage score first, then oldest submitted", async () => {
    calls.orderBy.length = 0;
    await new SubmissionRepo().loadQueue({ status: "pending" });
    assert.deepEqual(calls.orderBy, [
      ["submissions.triageScore", "desc"],
      ["submissions.submittedAt", "asc"],
      ["submissions.createdAt", "asc"]
    ]);
  });
});
