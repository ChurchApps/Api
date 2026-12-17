import "reflect-metadata";
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";
import type { MembershipDatabase } from "../../db/DatabaseTypes.js";
import type { Person } from "../../models/index.js";

const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gm_gen" } } });
mock.module("../../helpers/index.js", { exports: { PersonHelper: { getPhotoPath: (_c: string, p: Person) => (p.photoUpdated ? "photo/" + p.id : "") } } });

const { GroupMemberRepo } = await import("../GroupMemberRepo.js");

interface Call { method: string; args: unknown[] }

function recordingDb(results: unknown[] = []) {
  const calls: Call[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => results;
      if (prop === "executeTakeFirst") return async () => results[0] ?? null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}
const whereCalls = (calls: Call[]) => calls.filter((c) => c.method === "where");

describe("GroupMemberRepo.loadPublicForGroup gating", () => {
  // jest.restoreAllMocks() (Jest 29): getDb is the only mock, so reset it.
  afterEach(() => { getDb.mock.mockImplementation(() => undefined); getDb.mock.resetCalls(); });

  it("scopes by church + group and requires a non-removed, non-archived, opted-in group", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new GroupMemberRepo().loadPublicForGroup("c1", "g1");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "gm.churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "gm.groupId" && c.args[2] === "g1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "g.removed" && c.args[2] === false), true);
    // roster exposure is an explicit per-group opt-in
    assert.equal(wheres.some((c) => c.args[0] === "g.publicRoster" && c.args[2] === true), true);
    // archived exclusion is expressed as an OR callback
    assert.equal(wheres.some((c) => typeof c.args[0] === "function"), true);
  });
});

describe("GroupMemberRepo.convertAllToPublicModel privacy", () => {
  it("emits only id, name.display, photo, and role for leaders — no contact fields", () => {
    const rows = [
      { id: "GME1", personId: "PER1", leader: true, displayName: "Jane Doe", photoUpdated: new Date(), email: "j@x.com", mobilePhone: "555", address1: "1 St", birthDate: new Date() },
      { id: "GME2", personId: "PER2", leader: false, displayName: "John Roe", photoUpdated: null, email: "j2@x.com" }
    ];
    const result = new GroupMemberRepo().convertAllToPublicModel("c1", rows);

    assert.deepEqual(result[0], { id: "PER1", name: { display: "Jane Doe" }, photo: "photo/PER1", role: "Leader" });
    assert.deepEqual(result[1], { id: "PER2", name: { display: "John Roe" }, photo: "" });
    assert.ok(!("role" in result[1]));

    const forbidden = [
      "email", "mobilePhone", "homePhone", "workPhone", "address1", "address2", "city", "state", "zip", "birthDate", "membershipStatus"
    ];
    const serialized = JSON.stringify(result);
    forbidden.forEach((f) => assert.ok(!serialized.includes(f)));
  });

  it("returns [] for non-array input", () => {
    assert.deepEqual(new GroupMemberRepo().convertAllToPublicModel("c1", null), []);
  });
});

describe("GroupMemberRepo.isPublicGroupLeader", () => {
  // jest.restoreAllMocks() (Jest 29): getDb is the only mock, so reset it.
  afterEach(() => { getDb.mock.mockImplementation(() => undefined); getDb.mock.resetCalls(); });

  it("requires church, person, leader flag, and a visible non-confidential group", async () => {
    const { proxy, calls } = recordingDb([{ id: "gm1" }]);
    getDb.mock.mockImplementation(() => proxy);
    const result = await new GroupMemberRepo().isPublicGroupLeader("c1", "p9");
    assert.equal(result, true);
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "gm.churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "gm.personId" && c.args[2] === "p9"), true);
    assert.equal(wheres.some((c) => c.args[0] === "gm.leader" && c.args[2] === true), true);
    assert.equal(wheres.some((c) => c.args[0] === "g.churchId" && c.args[2] === "c1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "g.removed" && c.args[2] === false), true);
    assert.ok(wheres.filter((c) => typeof c.args[0] === "function").length >= 2);
  });

  it("does not restrict to a group when no groupId is given", async () => {
    const { proxy, calls } = recordingDb([{ id: "gm1" }]);
    getDb.mock.mockImplementation(() => proxy);
    await new GroupMemberRepo().isPublicGroupLeader("c1", "p9");
    assert.equal(whereCalls(calls).some((c) => c.args[0] === "gm.groupId"), false);
  });

  it("restricts to the supplied group", async () => {
    const { proxy, calls } = recordingDb([{ id: "gm1" }]);
    getDb.mock.mockImplementation(() => proxy);
    const result = await new GroupMemberRepo().isPublicGroupLeader("c1", "p9", "g1");
    assert.equal(result, true);
    assert.equal(whereCalls(calls).some((c) => c.args[0] === "gm.groupId" && c.args[2] === "g1"), true);
  });

  it("returns false when no matching leader row exists", async () => {
    const { proxy } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    assert.equal(await new GroupMemberRepo().isPublicGroupLeader("c1", "p9", "g1"), false);
  });
});

// Issue #1324: removed groups leaked into JWT/API-key groupIds, so their events kept showing in the PWA.
describe("GroupMemberRepo.loadForPeople", () => {
  // jest.restoreAllMocks() (Jest 29): getDb is the only mock, so reset it.
  afterEach(() => { getDb.mock.mockImplementation(() => undefined); getDb.mock.resetCalls(); });

  it("excludes memberships of removed groups", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new GroupMemberRepo().loadForPeople(["p1"]);
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "gm.personId" && c.args[1] === "in"), true);
    assert.equal(wheres.some((c) => c.args[0] === "g.removed" && c.args[2] === false), true);
  });
});

// Issue #1818: leader is saved as 0 or NULL for non-leaders, and the 0 rows sorted above the NULL rows.
describe("GroupMemberRepo roster order", () => {
  const db = sqliteFixture<MembershipDatabase>("membership");

  before(async () => {
    const people = [["p1", "Amy", "Adams"], ["p2", "Ben", "Baker"], ["p3", "Cal", "Harris"], ["p4", "Dee", "Harris"], ["p5", "Zoe", "Young"]];
    const leader: Record<string, number | null> = { p1: null, p2: 0, p3: null, p4: 0, p5: 1 };
    await db.insertInto("groups").values({ id: "g1", churchId: "c1", name: "Choir", removed: 0, publicRoster: 1 } as never).execute();
    for (const [id, firstName, lastName] of people) {
      await db.insertInto("people").values({ id, churchId: "c1", firstName, lastName, displayName: `${firstName} ${lastName}`, removed: 0 } as never).execute();
      await db.insertInto("groupMembers").values({ id: "gm" + id, churchId: "c1", groupId: "g1", personId: id, leader: leader[id] } as never).execute();
    }
  });
  beforeEach(() => getDb.mock.mockImplementation(() => db));
  afterEach(() => { getDb.mock.mockImplementation(() => undefined); getDb.mock.resetCalls(); });
  after(() => db.destroy());

  const loaders: Record<string, () => Promise<{ personId?: string }[]>> = {
    loadForGroup: () => new GroupMemberRepo().loadForGroup("c1", "g1"),
    loadPublicForGroup: () => new GroupMemberRepo().loadPublicForGroup("c1", "g1"),
    loadForGroups: () => new GroupMemberRepo().loadForGroups("c1", ["g1"])
  };
  for (const [name, load] of Object.entries(loaders)) {
    it(`${name} lists leaders first, then everyone else by last and first name`, async () => {
      const rows = await load();
      assert.deepEqual(rows.map((r) => r.personId), ["p5", "p1", "p2", "p3", "p4"]);
    });
  }
});
