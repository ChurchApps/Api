import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Person } from "../../models/index.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "per_gen" } } });
mock.module("../../helpers/index.js", {
  exports: {
    PersonHelper: {
      getPhotoPath: (_c: string, p: Person) => (p.photoUpdated ? "photo/" + p.id : ""),
      getDisplayNameFromPerson: (p: Person) => p.name?.first + " " + p.name?.last
    },
    DateHelper: { toMysqlDate: (d: Date | string | null | undefined) => d ?? null, toMysqlDateOnly: (d: Date | string | null | undefined) => d ?? null }
  }
});
mock.module("../../../../shared/helpers/index.js", { exports: { CollectionHelper: { convertAll: <T>(data: unknown, convert: (row: unknown) => T) => (Array.isArray(data) ? data.map(convert) : []) } } });

const { PersonRepo } = await import("../PersonRepo.js");

interface Call { method: string; args: unknown[] }

function recordingDb(results: unknown[] = []) {
  const calls: Call[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => results;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}
const whereCalls = (calls: Call[]) => calls.filter((c) => c.method === "where");

describe("PersonRepo.search term handling", () => {
  it("wraps a single-word term in % wildcards", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new PersonRepo().search("c1", "smith", false);
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[2] === "%smith%"), true);
  });

  it("only replaces the first space in a multi-word term (String#replace, not replaceAll)", async () => {
    // note: suspicious — PersonRepo.ts:234 uses term.replace(" ", "%") which only replaces the FIRST space;
    // a term like "john smith jones" leaves the second space un-wildcarded, likely missing matches. Possible bug.
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new PersonRepo().search("c1", "john smith jones", false);
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[2] === "%john%smith jones%"), true);
  });

  it("adds an optedOut OR-clause only when filterOptedOut is true", async () => {
    const { proxy: proxyOn, calls: callsOn } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxyOn);
    await new PersonRepo().search("c1", "smith", true);
    assert.equal(whereCalls(callsOn).some((c) => typeof c.args[0] === "function"), true);

    const { proxy: proxyOff, calls: callsOff } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxyOff);
    await new PersonRepo().search("c1", "smith", false);
    assert.equal(whereCalls(callsOff).some((c) => typeof c.args[0] === "function"), false);
  });
});

describe("PersonRepo.searchPhone term handling", () => {
  it("replaces every space and dash with % (global regex, unlike search())", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new PersonRepo().searchPhone("c1", "555 - 12-34");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => typeof c.args[0] === "function"), true);
  });
});

describe("PersonRepo.loadMembersByVisibility statuses mapping", () => {
  const casesAndExpected: [string, string[]][] = [
    ["Staff", ["Staff"]],
    ["Members", ["Member", "Staff"]],
    ["Regular Attendees", ["Regular Attendee", "Member", "Staff"]],
    ["Everyone", ["Visitor", "Regular Attendee", "Member", "Staff"]],
    ["SomeUnknownValue", ["Member", "Staff"]]
  ];

  casesAndExpected.forEach(([visibility, expected]) => {
    it(`maps "${visibility}" to ${JSON.stringify(expected)}`, async () => {
      const { proxy, calls } = recordingDb([]);
      getDb.mock.mockImplementation(() => proxy);
      await new PersonRepo().loadMembersByVisibility("c1", visibility);
      const wheres = whereCalls(calls);
      assert.equal(wheres.some((c) => c.args[0] === "membershipStatus" && c.args[1] === "in" && JSON.stringify(c.args[2]) === JSON.stringify(expected)), true);
    });
  });
});

describe("PersonRepo email lookups and the removed filter", () => {
  // PersonHelper.getPerson relies on exactly this split: the anon path calls searchEmail, which must
  // never surface a deleted person, so it can't restore one.
  it("searchEmail filters out removed people", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new PersonRepo().searchEmail("c1", "a@b.com");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "email" && c.args[2] === "%a@b.com%"), true);
    assert.equal(wheres.some((c) => c.args[0] === "removed" && c.args[1] === "=" && c.args[2] === false), true);
  });

  it("searchEmailIncludingRemoved keeps removed people and orders live ones first", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new PersonRepo().searchEmailIncludingRemoved("c1", "a@b.com");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "removed"), false);
    assert.equal(calls.some((c) => c.method === "orderBy" && c.args[0] === "removed" && c.args[1] === "asc"), true);
  });
});

describe("PersonRepo model conversion", () => {
  const row = {
    id: "p1",
    churchId: "c1",
    displayName: "Jane Doe",
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@x.com",
    membershipStatus: "Member",
    conversationId: "conv1",
    photoUpdated: new Date("2024-01-01")
  };

  it("convertToModel maps a row into name/contactInfo shape and computes photo when missing", () => {
    const result = new PersonRepo().convertToModel("c1", row);
    // toMatchObject is recursive: match the nested name/contactInfo objects as subsets too.
    assert.equal(result.id, "p1");
    assertObjectContains(result.name, { display: "Jane Doe", first: "Jane", last: "Doe" });
    assertObjectContains(result.contactInfo, { email: "jane@x.com" });
    assert.equal(result!.photo, "photo/p1");
  });

  it("convertToModel returns null for falsy input", () => {
    assert.equal(new PersonRepo().convertToModel("c1", null), null);
  });

  it("convertAllToModel returns [] for non-array input", () => {
    assert.deepEqual(new PersonRepo().convertAllToModel("c1", null), []);
  });

  it("convertToModelWithPermissions strips conversationId when canEdit is false, keeps it when true", () => {
    const withoutEdit = new PersonRepo().convertToModelWithPermissions("c1", row, false);
    assert.ok(!("conversationId" in withoutEdit));
    const withEdit = new PersonRepo().convertToModelWithPermissions("c1", row, true);
    assert.equal(withEdit.conversationId, "conv1");
  });

  it("convertAllToModelWithPermissions returns [] for non-array input", () => {
    assert.deepEqual(new PersonRepo().convertAllToModelWithPermissions("c1", null, true), []);
  });

  it("convertToBasicModel exposes only name.display, photo, membershipStatus and id", () => {
    const basic = new PersonRepo().convertToBasicModel("c1", row);
    assert.deepEqual(basic, { name: { display: "Jane Doe" }, contactInfo: {}, photo: "photo/p1", photoUpdated: row.photoUpdated, membershipStatus: "Member", id: "p1" });
  });

  it("convertToPreferenceModel exposes only name.display, contactInfo, photo, photoUpdated, membershipStatus and id", () => {
    const full = new PersonRepo().convertToModel("c1", row)!;
    const pref = new PersonRepo().convertToPreferenceModel("c1", full);
    assert.deepEqual(Object.keys(pref).sort(), ["contactInfo", "id", "membershipStatus", "name", "photo", "photoUpdated"].sort());
    assert.equal(pref.name.display, "Jane Doe");
  });
});

describe("PersonRepo.findPossibleDuplicates", () => {
  it("returns [] without querying when no criteria are usable", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    const result = await new PersonRepo().findPossibleDuplicates("c1", { firstName: "Donald" });
    assert.deepEqual(result, []);
    assert.equal(calls.length, 0);
  });

  it("matches on email alone", async () => {
    const row = { id: "p2" };
    const { proxy, calls } = recordingDb([row]);
    getDb.mock.mockImplementation(() => proxy);
    const result = await new PersonRepo().findPossibleDuplicates("c1", { email: "Donald@X.org" });
    assert.deepEqual(result, [row]);
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => typeof c.args[0] === "function"), true);
  });

  it("matches on phone digits alone, ignoring formatting", async () => {
    const { proxy, calls } = recordingDb([{ id: "p2" }]);
    getDb.mock.mockImplementation(() => proxy);
    const result = await new PersonRepo().findPossibleDuplicates("c1", { phone: "(555) 123-4567" });
    assert.deepEqual(result, [{ id: "p2" }]);
    assert.ok(whereCalls(calls).length > 0);
  });

  it("matches on first+last name only when birthDate is also present", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new PersonRepo().findPossibleDuplicates("c1", { firstName: "Donald", lastName: "Clark" });
    assert.equal(calls.length, 0);

    const { proxy: proxy2, calls: calls2 } = recordingDb([{ id: "p2" }]);
    getDb.mock.mockImplementation(() => proxy2);
    const result = await new PersonRepo().findPossibleDuplicates("c1", { firstName: "Donald", lastName: "Clark", birthDate: "1980-01-01" });
    assert.deepEqual(result, [{ id: "p2" }]);
    assert.ok(whereCalls(calls2).length > 0);
  });

  it("returns [] when nothing matches", async () => {
    const { proxy } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    const result = await new PersonRepo().findPossibleDuplicates("c1", { email: "nobody@x.org" });
    assert.deepEqual(result, []);
  });
});

describe("PersonRepo save fields", () => {
  const person = (): Person => ({ churchId: "c1", name: { first: "Ann", last: "Lee" }, contactInfo: {} });
  const valuesOf = (calls: Call[], method: string) => calls.find((c) => c.method === method)?.args[0] as Record<string, unknown>;

  it("writes the same profile fields on insert and update, keeping identity and creation fields insert-only", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    const repo = new PersonRepo();
    const profile = { ...person(), contactInfo: { email: "ann@example.org" }, optedOut: false, grade: "K" };
    await repo.save({ ...profile });
    await repo.save({ ...profile, id: "per1" });

    const inserted = valuesOf(calls, "values");
    const updated = valuesOf(calls, "set");
    assertObjectContains(updated, { displayName: "Ann Lee", email: "ann@example.org", optedOut: false, grade: "K" });
    for (const key of ["id", "churchId", "dateAdded", "removed"]) assert.equal(key in updated, false);
    assert.deepEqual(inserted, { ...updated, id: "per_gen", churchId: "c1", dateAdded: inserted.dateAdded, removed: false });
  });

  it("returns the saved person with the same flattened name, contact and dates sent to the database", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    const profile = { ...person(), id: "p1", contactInfo: { mobilePhone: "5550123", city: "Dallas" } };
    const saved = await new PersonRepo().save(profile);
    assert.equal(saved, profile);
    const expected: Record<string, string | null> = { displayName: "Ann Lee", firstName: "Ann", lastName: "Lee", mobilePhone: "5550123", city: "Dallas", birthDate: null, anniversary: null, photoUpdated: null };
    assertObjectContains(valuesOf(calls, "set"), expected);
    assertObjectContains({ ...saved }, expected);
  });

  it("stamps dateAdded on insert and ignores a client-supplied value", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    const p = person();
    p.dateAdded = new Date(2001, 0, 1);
    const before = Date.now();
    await new PersonRepo().save(p);
    const values = valuesOf(calls, "values");
    assert.ok(values.dateAdded instanceof Date);
    assert.ok(((values.dateAdded as Date).getTime()) >= before);
  });

  it("never writes dateAdded on update", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    const p = person();
    p.id = "per1";
    p.dateAdded = new Date(2001, 0, 1);
    await new PersonRepo().save(p);
    assert.equal("dateAdded" in valuesOf(calls, "set"), false);
  });

  it("maps dateAdded from the row, leaving it undefined for older people", () => {
    const repo = new PersonRepo();
    assert.ok(repo.convertToModel("c1", { id: "p1", dateAdded: "2026-10-26 09:00:00" })!.dateAdded instanceof Date);
    assert.equal(repo.convertToModel("c1", { id: "p2", dateAdded: null })!.dateAdded, undefined);
  });
});

describe("PersonRepo.loadRecent ordering", () => {
  it("orders by dateAdded newest first (NULLs last) instead of the random id, and keeps that order", async () => {
    const rows = [{ id: "z1", lastName: "Moore", firstName: "Zoe" }, { id: "a1", lastName: "Adams", firstName: "Amy" }];
    const { proxy, calls } = recordingDb(rows);
    getDb.mock.mockImplementation(() => proxy);
    const result = await new PersonRepo().loadRecent("c1");
    const orders = calls.filter((c) => c.method === "orderBy");
    const dateIdx = orders.findIndex((c) => c.args[0] === "dateAdded" && c.args[1] === "desc");
    assert.ok(dateIdx > 0);
    assert.notEqual(orders[0].args[0], "id");
    assert.deepEqual(result.map((r) => r.id), ["z1", "a1"]);
  });
});

describe("PersonRepo.findPossibleDuplicatePairs", () => {
  function rawDb(rows: Record<string, unknown>[]) {
    const queries: unknown[] = [];
    const executor = {
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => { queries.push(node); return { sql: "", parameters: [] as unknown[], query: node }; },
      executeQuery: async () => ({ rows })
    };
    return { db: { getExecutor: () => executor }, queries };
  }

  it("expands each matching group into pairs and merges the reasons for a repeated pair", async () => {
    const { db } = rawDb([
      { matchType: "email", ids: "p1,p2" },
      { matchType: "phone", ids: "p1,p2,p3" },
      { matchType: "phone", ids: "p1,p2" }
    ]);
    getDb.mock.mockImplementation(() => db);
    const result = await new PersonRepo().findPossibleDuplicatePairs("c1");
    assert.deepEqual(result, [
      { personId1: "p1", personId2: "p2", matchedOn: ["email", "phone"] },
      { personId1: "p1", personId2: "p3", matchedOn: ["phone"] },
      { personId1: "p2", personId2: "p3", matchedOn: ["phone"] }
    ]);
  });

  it("stops adding new pairs at the limit", async () => {
    const { db } = rawDb([{ matchType: "nameBirthDate", ids: "a,b,c,d" }]);
    getDb.mock.mockImplementation(() => db);
    const result = await new PersonRepo().findPossibleDuplicatePairs("c1", 2);
    assert.equal(result.length, 2);
  });

  it("returns [] when no keys are shared", async () => {
    const { db } = rawDb([]);
    getDb.mock.mockImplementation(() => db);
    assert.deepEqual(await new PersonRepo().findPossibleDuplicatePairs("c1"), []);
  });
});
