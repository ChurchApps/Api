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
jest.mock("../../../../shared/infrastructure/KyselyPool.js", () => ({ KyselyPool: { getDb: (module: string) => recorder(module) } }));
jest.mock("@churchapps/apihelper", () => ({ FileStorageHelper: { remove: jest.fn() } }));

import { GdprErasureHelper } from "../GdprErasureHelper.js";

describe("GdprErasureHelper custom field values", () => {
  it("deletes the person's custom field values, scoped to the church and the person entity type", async () => {
    const repos = { roleMember: { isSoleDomainAdmin: jest.fn(async () => false), deleteSelf: jest.fn() }, user: { delete: jest.fn() } };
    await GdprErasureHelper.anonymize("c1", "p1", null, repos);
    const deletes = statements.filter((s) => s.module === "membership" && s.op === "delete" && s.table === "customFieldValues");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].where).toEqual([["churchId", "=", "c1"], ["entityType", "=", "person"], ["entityId", "=", "p1"]]);
  });
});
