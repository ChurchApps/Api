import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../index.js", { exports: { Permissions: { people: { view: "peopleView" } } } });

const { ContactVisibilityHelper } = await import("../ContactVisibilityHelper.js");
import type { GroupMember, Person, Setting, VisibilityPreference } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";

function fakeRepos(opts: { settings?: Setting[]; prefs?: VisibilityPreference[]; groupRows?: GroupMember[]; viewerRows?: GroupMember[] } = {}) {
  return Object.assign({} as Repos, {
    setting: {
      loadPublicSettings: mock.fn(async () => opts.settings ?? []),
      convertAllToModel: (_c: string, rows: Setting[]) => rows
    },
    visibilityPreference: { loadForPeople: mock.fn(async () => opts.prefs ?? []) },
    groupMember: {
      loadForPeople: mock.fn(async () => opts.groupRows ?? []),
      loadForPerson: mock.fn(async () => opts.viewerRows ?? [])
    }
  });
}

function viewer(opts: { personId?: string; membershipStatus?: string; groupIds?: string[]; leaderGroupIds?: string[]; access?: unknown[] } = {}) {
  return {
    churchId: "c1",
    personId: opts.personId ?? "viewer",
    membershipStatus: opts.membershipStatus ?? "Member",
    groupIds: opts.groupIds ?? [],
    leaderGroupIds: opts.leaderGroupIds ?? [],
    checkAccess: (perm: unknown) => (opts.access ?? []).includes(perm)
  };
}

function target(id = "t1") {
  return { id, name: { display: "Target " + id }, contactInfo: { email: id + "@x.org", mobilePhone: "111", homePhone: "222", workPhone: "333", address1: "1 Main", address2: "Apt 2", city: "Springfield", state: "IL", zip: "62701" } } as Person;
}

describe("ContactVisibilityHelper.canSee", () => {
  const base = { isSelf: false, isMember: true, isStaff: false, sharesGroup: false, leadsGroup: false };
  it("orders the five levels strictly narrower each step", () => {
    const groupMate = { ...base, sharesGroup: true };
    const leader = { ...base, sharesGroup: true, leadsGroup: true };
    assert.equal(ContactVisibilityHelper.canSee("everyone", { ...base, isMember: false }), true);
    assert.equal(ContactVisibilityHelper.canSee("members", { ...base, isMember: false }), false);
    assert.equal(ContactVisibilityHelper.canSee("members", base), true);
    assert.equal(ContactVisibilityHelper.canSee("groups", base), false);
    assert.equal(ContactVisibilityHelper.canSee("groups", groupMate), true);
    assert.equal(ContactVisibilityHelper.canSee("leaders", groupMate), false);
    assert.equal(ContactVisibilityHelper.canSee("leaders", leader), true);
    assert.equal(ContactVisibilityHelper.canSee("staff", leader), false);
  });

  it("lets church staff (membershipStatus Staff) through every level", () => {
    const staff = { ...base, isStaff: true };
    (["everyone", "members", "groups", "leaders", "staff"] as const).forEach((level) => assert.equal(ContactVisibilityHelper.canSee(level, staff), true));
  });

  it("always lets people see their own record", () => {
    assert.equal(ContactVisibilityHelper.canSee("staff", { ...base, isSelf: true, isMember: false }), true);
  });

  it("treats unknown values as members", () => {
    assert.equal(ContactVisibilityHelper.normalizeLevel("hidden"), "members");
    assert.equal(ContactVisibilityHelper.normalizeLevel(undefined), "members");
    assert.equal(ContactVisibilityHelper.normalizeLevel("staff"), "staff");
  });
});

describe("ContactVisibilityHelper.redactAll", () => {
  it("returns people untouched for a viewer with people.view", async () => {
    const repos = fakeRepos();
    const result = await ContactVisibilityHelper.redactAll(viewer({ access: ["peopleView"] }), [target()], repos);
    assert.equal(result[0].contactInfo.email, "t1@x.org");
    assert.equal(repos.setting.loadPublicSettings.mock.callCount(), 0);
  });

  it("uses the church default 'leaders': a leader of a shared group sees, a plain group-mate does not", async () => {
    const settings = [{ keyName: "emailVisibility", value: "leaders" }, { keyName: "phoneVisibility", value: "leaders" }, { keyName: "addressVisibility", value: "leaders" }];
    const groupRows = [{ churchId: "c1", personId: "t1", groupId: "g1" }];
    const asLeader = await ContactVisibilityHelper.redactAll(viewer({ groupIds: ["g1"], leaderGroupIds: ["g1"] }), [target()], fakeRepos({ settings, groupRows }));
    assert.equal(asLeader[0].contactInfo.email, "t1@x.org");
    assert.equal(asLeader[0].contactInfo.mobilePhone, "111");
    assert.equal(asLeader[0].contactInfo.address1, "1 Main");

    const asMate = await ContactVisibilityHelper.redactAll(viewer({ groupIds: ["g1"] }), [target()], fakeRepos({ settings, groupRows }));
    assert.equal(asMate[0].contactInfo.email, undefined);
    assert.equal(asMate[0].contactInfo.mobilePhone, undefined);
    assert.equal(asMate[0].contactInfo.homePhone, undefined);
    assert.equal(asMate[0].contactInfo.address1, undefined);
    assert.equal(asMate[0].contactInfo.city, undefined);
    assert.equal(asMate[0].contactInfo.zip, undefined);
  });

  it("a person's own 'staff' preference hides from group leaders but not from themselves", async () => {
    const prefs = [{ personId: "t1", address: "staff", phoneNumber: "staff", email: "staff" }];
    const groupRows = [{ churchId: "c1", personId: "t1", groupId: "g1" }];
    const asLeader = await ContactVisibilityHelper.redactAll(viewer({ groupIds: ["g1"], leaderGroupIds: ["g1"] }), [target()], fakeRepos({ prefs, groupRows }));
    assert.equal(asLeader[0].contactInfo.email, undefined);
    assert.equal(asLeader[0].contactInfo.mobilePhone, undefined);
    assert.equal(asLeader[0].contactInfo.address1, undefined);

    const asSelf = await ContactVisibilityHelper.redactAll(viewer({ personId: "t1" }), [target()], fakeRepos({ prefs, groupRows }));
    assert.equal(asSelf[0].contactInfo.email, "t1@x.org");
  });

  it("applies per-field levels independently and falls back to the church default per field", async () => {
    const settings = [{ keyName: "emailVisibility", value: "everyone" }];
    const prefs = [{ personId: "t1", address: "staff", phoneNumber: "", email: "" }];
    const result = await ContactVisibilityHelper.redactAll(viewer({ membershipStatus: "Visitor" }), [target()], fakeRepos({ settings, prefs }));
    assert.equal(result[0].contactInfo.email, "t1@x.org"); // church default everyone
    assert.equal(result[0].contactInfo.mobilePhone, undefined); // default members, viewer is a visitor
    assert.equal(result[0].contactInfo.address1, undefined); // person chose staff
  });

  it("batches lookups: one settings, one prefs and one group query for the whole list", async () => {
    const settings = [{ keyName: "emailVisibility", value: "groups" }];
    const repos = fakeRepos({ settings, groupRows: [{ churchId: "c1", personId: "t2", groupId: "g9" }] });
    const result = await ContactVisibilityHelper.redactAll(viewer({ groupIds: ["g9"] }), [target("t1"), target("t2"), target("t3")], repos);
    assert.equal(repos.setting.loadPublicSettings.mock.callCount(), 1);
    assert.equal(repos.visibilityPreference.loadForPeople.mock.callCount(), 1);
    assertCalledWith(repos.visibilityPreference.loadForPeople, "c1", ["t1", "t2", "t3"]);
    assert.equal(repos.groupMember.loadForPeople.mock.callCount(), 1);
    assert.deepEqual(result.map((p) => p.contactInfo.email), [undefined, "t2@x.org", undefined]);
  });

  it("shows 'staff' and 'leaders' fields to a viewer whose membershipStatus is Staff without People View (#1316)", async () => {
    const prefs = [{ personId: "t1", address: "staff", phoneNumber: "leaders", email: "leaders" }];
    const result = await ContactVisibilityHelper.redactAll(viewer({ membershipStatus: "Staff" }), [target()], fakeRepos({ prefs }));
    assert.equal(result[0].contactInfo.address1, "1 Main");
    assert.equal(result[0].contactInfo.mobilePhone, "111");
    assert.equal(result[0].contactInfo.email, "t1@x.org");
  });

  it("recognizes a leader role granted after sign-in from the live group rows (#1316)", async () => {
    const prefs = [{ personId: "t1", address: "leaders", phoneNumber: "leaders", email: "leaders" }];
    const groupRows = [{ churchId: "c1", personId: "t1", groupId: "g1" }];
    const repos = fakeRepos({ prefs, groupRows, viewerRows: [{ groupId: "g1", leader: true }] });
    const result = await ContactVisibilityHelper.redactAll(viewer(), [target()], repos);
    assertCalledWith(repos.groupMember.loadForPerson, "c1", "viewer");
    assert.equal(result[0].contactInfo.email, "t1@x.org");
    assert.equal(result[0].contactInfo.address1, "1 Main");
  });

  it("skips the group query when no level needs it", async () => {
    const repos = fakeRepos({ settings: [{ keyName: "emailVisibility", value: "staff" }] });
    await ContactVisibilityHelper.redactAll(viewer(), [target()], repos);
    assert.equal(repos.groupMember.loadForPeople.mock.callCount(), 0);
  });

  it("does not mutate the input objects", async () => {
    const input = target();
    await ContactVisibilityHelper.redactAll(viewer(), [input], fakeRepos({ settings: [{ keyName: "emailVisibility", value: "staff" }] }));
    assert.equal(input.contactInfo.email, "t1@x.org");
  });
});
