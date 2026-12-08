import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

// Records every statement GdprErasureHelper builds, per database, so the custom-field erasure can be checked.
const statements: { module: string; op: string; table: string; where: unknown[][] }[] = [];
function recorder(module: string) {
  const builder = (op: string, table: string) => {
    const stmt = { module, op, table, where: [] as unknown[][] };
    const b: Record<string, unknown> = new Proxy({}, {
      get: (_t, prop) => {
        if (prop === "then") return undefined;
        if (prop === "where") return (...args: unknown[]) => { stmt.where.push(args); return b; };
        if (prop === "execute") return async () => { statements.push(stmt); return []; };
        if (prop === "executeTakeFirst") return async () => { statements.push(stmt); return undefined; };
        return () => b;
      }
    });
    return b;
  };
  return {
    selectFrom: (t: string) => builder("select", t),
    updateTable: (t: string) => builder("update", t),
    deleteFrom: (t: string) => builder("delete", t),
    insertInto: (t: string) => builder("insert", t)
  };
}
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: (module: string) => recorder(module) } } });
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: { remove: mock.fn() } } });

const { GdprErasureHelper } = await import("../GdprErasureHelper.js");

describe("GdprErasureHelper custom field values", () => {
  it("deletes the person's custom field values, scoped to the church and the person entity type", async () => {
    const repos = { roleMember: { isSoleDomainAdmin: mock.fn(async () => false), deleteSelf: mock.fn() }, user: { delete: mock.fn() } };
    await GdprErasureHelper.anonymize("c1", "p1", null, repos);
    const deletes = statements.filter((s) => s.module === "membership" && s.op === "delete" && s.table === "customFieldValues");
    assert.equal(deletes.length, 1);
    assert.deepEqual(deletes[0].where, [["churchId", "=", "c1"], ["entityType", "=", "person"], ["entityId", "=", "p1"]]);
  });
});
