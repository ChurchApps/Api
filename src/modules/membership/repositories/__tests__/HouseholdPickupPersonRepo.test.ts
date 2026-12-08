import "reflect-metadata";
import { describe, it, mock } from "node:test";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "hpp_gen" } } });

const { HouseholdPickupPersonRepo } = await import("../HouseholdPickupPersonRepo.js");

// Records every builder call so we can assert every query is scoped by churchId (+ householdId).
function recordingDb() {
  const wheres: { col: unknown; op: unknown; val: unknown }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (prop === "execute") return async () => [];
      if (prop === "executeTakeFirst") return async () => null;
      if (prop === "where") return (col: unknown, op: unknown, val: unknown) => { wheres.push({ col, op, val }); return proxy; };
      return () => proxy;
    }
  });
  return { proxy, wheres };
}

describe("HouseholdPickupPersonRepo scoping", () => {
  it("loadByHousehold filters on churchId AND householdId (no cross-church/household leak)", async () => {
    const { proxy, wheres } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new HouseholdPickupPersonRepo().loadByHousehold("church1", "house1");
    assertContainsEqual(wheres, { col: "churchId", op: "=", val: "church1" });
    assertContainsEqual(wheres, { col: "householdId", op: "=", val: "house1" });
  });

  it("load is churchId-scoped", async () => {
    const { proxy, wheres } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new HouseholdPickupPersonRepo().load("church1", "id1");
    assertContainsEqual(wheres, { col: "churchId", op: "=", val: "church1" });
    assertContainsEqual(wheres, { col: "id", op: "=", val: "id1" });
  });

  it("delete is churchId-scoped (cannot delete another church's row by id)", async () => {
    const { proxy, wheres } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new HouseholdPickupPersonRepo().delete("church1", "id1");
    assertContainsEqual(wheres, { col: "churchId", op: "=", val: "church1" });
    assertContainsEqual(wheres, { col: "id", op: "=", val: "id1" });
  });
});
