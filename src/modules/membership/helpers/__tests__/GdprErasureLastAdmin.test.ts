import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const execute = mock.fn(async (): Promise<unknown[]> => []);
const executeTakeFirst = mock.fn(async (): Promise<null> => null);
const chain: Record<string, unknown> = new Proxy({}, {
  get: (_t, prop) => {
    if (prop === "execute") return execute;
    if (prop === "executeTakeFirst") return executeTakeFirst;
    if (prop === "then") return undefined;
    return () => chain;
  }
});
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: () => chain } } });
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: { remove: mock.fn() } } });

const { GdprErasureHelper } = await import("../GdprErasureHelper.js");

function repos(sole: boolean) {
  return { roleMember: { isSoleDomainAdmin: mock.fn(async () => sole), deleteSelf: mock.fn() }, user: { delete: mock.fn() } };
}

describe("GdprErasureHelper.anonymize and the last Domain Admin (#1627)", () => {
  beforeEach(() => { execute.mock.resetCalls(); });

  it("refuses to erase the church's only Domain Admin and changes nothing", async () => {
    const r = repos(true);
    await assert.rejects(GdprErasureHelper.anonymize("c1", "p1", "u1", r), /only Domain Admin/);
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(r.roleMember.deleteSelf.mock.callCount(), 0);
  });

  it("erases a Domain Admin when another one remains", async () => {
    const r = repos(false);
    await GdprErasureHelper.anonymize("c1", "p1", "u1", r);
    assertCalledWith(r.roleMember.isSoleDomainAdmin, "c1", "u1");
    assertCalledWith(r.roleMember.deleteSelf, "c1", "u1");
  });
});
