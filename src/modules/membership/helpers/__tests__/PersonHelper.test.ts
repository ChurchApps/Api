import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";
import type { GroupMember, Household, Person, UserChurch } from "../../models/index.js";
import type { AuthenticatedUser } from "../../auth/index.js";

const getRepos = mock.fn();
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos } } });
const mockStore = mock.fn();
const mockMove = mock.fn();
mock.module("@churchapps/apihelper", { exports: { PersonHelper: class {}, FileStorageHelper: { store: (...a: unknown[]) => mockStore(...a), move: (...a: unknown[]) => mockMove(...a) } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { people: { edit: "peopleEdit" } } } });
mock.module("../SsoHelper.js", { exports: { SsoHelper: { applyStashedPhoto: mock.fn() } } });
const emit = mock.fn();
mock.module("../../../../shared/webhooks/WebhookDispatcher.js", { exports: { WebhookDispatcher: { emit } } });
// jest's mockReset() in beforeEach: these are replaced with fresh mocks there.
let mockCreatePersonNote = mock.fn();
let mockRecordAttendance = mock.fn();
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMessagingModuleGateway: () => ({ createPersonNote: (...args: unknown[]) => mockCreatePersonNote(...args) }),
    getAttendanceModuleGateway: () => ({ recordAttendance: (...args: unknown[]) => mockRecordAttendance(...args) })
  }
});

const { PersonHelper } = await import("../PersonHelper.js");

interface GuestMatchQuery { firstName: string; email?: string; phone?: string }
interface MockOpts {
  loaded?: Person;
  guestMatch?: (q: GuestMatchQuery) => Person | null;
  householdPeople?: Person[];
  groups?: { id: string }[];
  groupMembers?: GroupMember[];
  publicSettings?: { keyName: string; value: string }[];
}
type MockPersonRepo = ReturnType<typeof mockRepos>["person"];

// Mirrors the real PersonRepo: searchEmail filters `removed = false`, searchEmailIncludingRemoved does not.
// The rows fixture is the whole table for the church, so a test can never hand searchEmail a deleted
// person the real query would have hidden.
function mockRepos(rows: Person[] = [], opts: MockOpts = {}) {
  const person = {
    searchEmail: mock.fn(async () => rows.filter((r) => !r.removed)),
    searchEmailIncludingRemoved: mock.fn(async () => [...rows].sort((a, b) => Number(!!a.removed) - Number(!!b.removed))),
    save: mock.fn(async (p: Person) => { if (!p.id) p.id = "newP"; return p; }),
    load: mock.fn(async (): Promise<Person> => opts.loaded ?? { id: "newP", churchId: "c1", removed: false, name: {} }),
    convertAllToModelWithPermissions: (_c: string, data: Person[]) => data.map((d) => ({ ...d })),
    convertToModel: (_c: string, d: Person) => (d ? { ...d } : null),
    convertToModelWithPermissions: (_c: string, d: Person) => ({ ...d }),
    convertAllToModel: (_c: string, data: Person[]) => data.map((d) => ({ ...d })),
    findGuestMatch: mock.fn(async (_c: string, q: GuestMatchQuery) => (opts.guestMatch ? opts.guestMatch(q) : null)),
    loadByHousehold: mock.fn(async (_c: string, hId: string) => (opts.householdPeople ?? []).filter((p) => p.householdId === hId)),
    updateFieldsByIds: mock.fn(),
    updateHousehold: mock.fn(),
    restore: mock.fn()
  };
  const household = { save: mock.fn(async (h: Household) => { h.id = "h1"; return h; }) };
  const group = { load: mock.fn(async (_c: string, id: string) => (opts.groups ?? []).find((g) => g.id === id) ?? null) };
  const groupMember = {
    save: mock.fn(async (gm: GroupMember) => ({ ...gm, id: "gm-" + gm.personId })),
    loadForGroup: mock.fn(async (_c: string, gId: string) => (opts.groupMembers ?? []).filter((gm) => gm.groupId === gId))
  };
  const groupMemberHistory = { log: mock.fn() };
  const setting = { loadPublicSettings: mock.fn(async () => opts.publicSettings ?? []) };
  getRepos.mock.mockImplementation(async () => ({ person, household, group, groupMember, groupMemberHistory, setting }));
  return { person, household, group, groupMember, groupMemberHistory, setting };
}

const removedPerson = { id: "p1", churchId: "c1", email: "a@b.com", removed: true, name: {} };
const livePerson = { id: "p2", churchId: "c1", email: "A@B.com", removed: false, name: {} };

describe("PersonHelper.getPerson with allowRestore (the claim path)", () => {
  it("restores a removed person rather than duplicating them", async () => {
    const { person } = mockRepos([removedPerson]);
    const result = await PersonHelper.getPerson("c1", "a@b.com", "A", "B", false, true);
    assertCalledWith(person.searchEmailIncludingRemoved, "c1", "a@b.com");
    assertCalledWith(person.restore, "c1", "p1");
    assert.equal(result.id, "p1");
    assert.equal(result.removed, false);
    assert.equal(person.save.mock.callCount(), 0);
  });

  it("prefers a live person over a deleted duplicate and restores nothing", async () => {
    const { person } = mockRepos([removedPerson, livePerson]);
    const result = await PersonHelper.getPerson("c1", "a@b.com", "A", "B", false, true);
    assert.equal(result.id, "p2");
    assert.equal(person.restore.mock.callCount(), 0);
    assert.equal(person.save.mock.callCount(), 0);
  });

  it("defaults to allowRestore when the argument is omitted", async () => {
    const { person } = mockRepos([removedPerson]);
    await PersonHelper.getPerson("c1", "a@b.com", "A", "B", false);
    assertCalledWith(person.restore, "c1", "p1");
  });
});

describe("PersonHelper.getPerson without allowRestore (the anon path)", () => {
  it("never queries removed rows, so a deleted person is created fresh instead of restored", async () => {
    const { person, household } = mockRepos([removedPerson]);
    const result = await PersonHelper.getPerson("c1", "a@b.com", "A", "B", false, false);
    assertCalledWith(person.searchEmail, "c1", "a@b.com");
    assert.equal(person.searchEmailIncludingRemoved.mock.callCount(), 0);
    assert.equal(person.restore.mock.callCount(), 0);
    assert.ok(household.save.mock.callCount() > 0);
    assert.ok(person.save.mock.callCount() > 0);
    assert.equal(result.id, "newP");
    assert.equal(result.removed, false);
  });

  it("returns an existing live person without touching restore", async () => {
    const { person } = mockRepos([livePerson]);
    const result = await PersonHelper.getPerson("c1", "a@b.com", "A", "B", false, false);
    assert.equal(result.id, "p2");
    assert.equal(person.restore.mock.callCount(), 0);
    assert.equal(person.save.mock.callCount(), 0);
  });

  it("ignores partial and wildcard email matches", async () => {
    mockRepos([{ id: "p3", churchId: "c1", email: "bob@x.com", removed: false, name: {} }]);
    assert.equal((await PersonHelper.getPerson("c1", "b@x.com", "A", "B", false, false)).id, "newP");
    assert.equal((await PersonHelper.getPerson("c1", "%", "A", "B", false, false)).id, "newP");
  });

  it("creates a new person when no one matches the email", async () => {
    const { person } = mockRepos([]);
    const result = await PersonHelper.getPerson("c1", "a@b.com", "A", "B", false, false);
    assert.equal(result.id, "newP");
    assert.equal(person.restore.mock.callCount(), 0);
  });
});

describe("PersonHelper.claim", () => {
  it("does not link another church to the caller's person from their current church", async () => {
    const { person } = mockRepos([]);
    const userChurch = { loadByUserId: mock.fn(async (): Promise<UserChurch> => null), save: mock.fn(async (uc: UserChurch) => uc) };
    getRepos.mock.mockImplementation(async () => ({ person, household: { save: mock.fn(async (h: Household) => { h.id = "h1"; return h; }) }, userChurch }));
    const au: Partial<AuthenticatedUser> = { id: "u1", email: "a@b.com", firstName: "A", lastName: "B", churchId: "churchA", personId: "personA", checkAccess: () => false };
    const result = await PersonHelper.claim(au as AuthenticatedUser, "churchB");
    assert.ok(!callArgs(person.load).some((a) => isDeepStrictEqual(a, ["churchA", "personA"])));
    assert.equal(result.userChurch.personId, "newP");
    assert.equal(result.userChurch.churchId, "churchB");
  });
});

describe("PersonHelper.claim login links", () => {
  const au = { id: "u1", email: "mom@b.com", firstName: "Sarah", lastName: "Lee", churchId: "", personId: "", checkAccess: () => false } as unknown as AuthenticatedUser;
  const mom = { id: "mom", churchId: "c1", email: "mom@b.com", firstName: "Sarah", lastName: "Lee", householdRole: "Spouse", removed: false } as Person;
  const kid = { id: "kid", churchId: "c1", email: "mom@b.com", firstName: "Adam", lastName: "Lee", householdRole: "Child", removed: false } as Person;
  function setup(rows: Person[], link: UserChurch | null, links: { userId: string; personId: string }[] = []) {
    const repos = mockRepos(rows);
    repos.person.load.mock.mockImplementation(async (...args: unknown[]) => rows.find((r) => r.id === args[1] && !r.removed) ?? { id: args[1] as string, churchId: "c1", removed: false, name: {} });
    const userChurch = { loadByUserId: mock.fn(async () => link), save: mock.fn(async (uc: UserChurch) => uc), loadLinks: mock.fn(async () => links) };
    getRepos.mock.mockImplementation(async () => ({ ...repos, userChurch }));
    return { ...repos, userChurch };
  }

  it("keeps a login on its live person when the account email now matches someone else", async () => {
    const own = { id: "own", churchId: "c1", email: "old@b.com", removed: false } as Person;
    const { userChurch } = setup([mom, own], { id: "uc1", userId: "u1", churchId: "c1", personId: "own" });
    assert.equal((await PersonHelper.claim(au, "c1")).person.id, "own");
    assert.equal(userChurch.save.mock.callCount(), 0);
  });

  it("opens the parent, not the child, when a family shares an email", async () => {
    setup([kid, mom], null);
    assert.equal((await PersonHelper.claim(au, "c1")).person.id, "mom");
    assert.equal((await PersonHelper.claim({ ...au, firstName: "Sally", checkAccess: () => false } as unknown as AuthenticatedUser, "c1")).person.id, "mom");
  });

  it("does not take over a relative's record that another login opens", async () => {
    setup([mom], null, [{ userId: "u2", personId: "mom" }]);
    const result = await PersonHelper.claim({ ...au, firstName: "Emma", checkAccess: () => false } as unknown as AuthenticatedUser, "c1");
    assert.equal(result.person.id, "newP");
  });

  it("restores a removed person into a household of their own", async () => {
    const { person } = setup([{ ...mom, removed: true, householdId: "family" }], null);
    await PersonHelper.claim(au, "c1");
    assertCalledWith(person.updateHousehold, { id: "mom", churchId: "c1", householdId: "h1", householdRole: "Head" });
    assertCalledWith(person.restore, "c1", "mom");
  });
});

describe("PersonHelper.registerGuestHousehold", () => {
  it("records every new person as a Visitor and writes the included profile fields", async () => {
    const saved: Person[] = [];
    const { person } = mockRepos();
    person.save.mock.mockImplementation(async (p: Person) => { p.id = "p" + (saved.length + 1); saved.push({ ...p, contactInfo: { ...p.contactInfo } }); return p; });
    await PersonHelper.registerGuestHousehold("c1", {
      members: [
        { firstName: "Pat", lastName: "Visitor", email: "pat@example.com", phone: "555-0100", birthDate: "1990-04-02", gender: "Female", title: "Dr" },
        { firstName: "Sam", lastName: "Visitor", grade: "3" }
      ],
      address: { address1: "1 Main St", city: "Springfield", state: "IL", zip: "62701" },
      maritalStatus: "Married"
    });
    assert.deepEqual(saved.map((p) => p.membershipStatus), ["Visitor", "Visitor"]);
    // toMatchObject is recursive, so the nested contactInfo is matched partially too.
    assertObjectContains(saved[0], { householdRole: "Head", birthDate: "1990-04-02", gender: "Female", maritalStatus: "Married" });
    assertObjectContains(saved[0].contactInfo, { email: "pat@example.com", mobilePhone: "555-0100", address1: "1 Main St", city: "Springfield", state: "IL", zip: "62701" });
    assertObjectContains(saved[1], { householdRole: "Other", grade: "3" });
    assertObjectContains(saved[1].contactInfo, { address1: "1 Main St", city: "Springfield", state: "IL", zip: "62701" });
    assert.deepEqual(saved[0].name, { prefix: "Dr", first: "Pat", last: "Visitor" });
    assert.deepEqual(saved[1].name, { first: "Sam", last: "Visitor" });
    assert.equal(saved[1].maritalStatus, undefined);
    assert.equal(saved[1].contactInfo.email, undefined);
  });
});

// ChurchAppsSupport#1448: the sign-up asks each later person's household role; the first person still heads a new household.
describe("PersonHelper.registerGuestHousehold household roles", () => {
  it("files later people under the role they picked and keeps the first as Head", async () => {
    const saved: Person[] = [];
    const { person } = mockRepos();
    person.save.mock.mockImplementation(async (p: Person) => { p.id = "p" + (saved.length + 1); saved.push({ ...p, contactInfo: { ...p.contactInfo } }); return p; });
    await PersonHelper.registerGuestHousehold("c1", {
      members: [
        { firstName: "Pat", lastName: "Visitor", householdRole: "Child" },
        { firstName: "Lee", lastName: "Visitor", householdRole: "Spouse", phone: "555-0101" },
        { firstName: "Sam", lastName: "Visitor", householdRole: "Child" },
        { firstName: "Max", lastName: "Visitor" }
      ]
    });
    assert.deepEqual(saved.map((p) => p.householdRole), ["Head", "Spouse", "Child", "Other"]);
    assert.equal(saved[1].contactInfo.mobilePhone, "555-0101");
  });
});

describe("PersonHelper.registerGuestHousehold joining a family on file", () => {
  it("does not let the open form add a Spouse to an existing household", async () => {
    const pat = { id: "pat", churchId: "c1", householdId: "hOld", householdRole: "Head", membershipStatus: "Visitor", name: { first: "Pat" } } as Person;
    const { person } = mockRepos([], { guestMatch: (q) => (q.firstName === "Pat" ? pat : null), householdPeople: [pat] });
    await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Pat", lastName: "V", phone: "555-0100" }, { firstName: "Mal", lastName: "V", email: "mal@x.com", householdRole: "Spouse" }] });
    const saved = person.save.mock.calls[0].arguments[0];
    assert.equal(saved.householdId, "hOld");
    assert.equal(saved.householdRole, "Other");
  });
});

// Issue #1374: the guest QR sign-up can add the household to the church's chosen group and save a comment as a note.
describe("PersonHelper.registerGuestHousehold group and comments", () => {
  const registration = { members: [{ firstName: "Pat", lastName: "Visitor" }, { firstName: "Sam", lastName: "Visitor" }] };
  const savePeople = (person: MockPersonRepo) => {
    let n = 0;
    person.save.mock.mockImplementation(async (p: Person) => { if (!p.id) p.id = "p" + (++n); return p; });
  };

  beforeEach(() => { mockCreatePersonNote = mock.fn(async () => "conv1"); emit.mock.resetCalls(); });

  it("adds every new person to the chosen group and fires group.member.added", async () => {
    const { person, groupMember, groupMemberHistory } = mockRepos([], { groups: [{ id: "g1" }] });
    savePeople(person);
    await PersonHelper.registerGuestHousehold("c1", registration, "g1");
    const savedMembers = groupMember.save.mock.calls.map((c) => c.arguments[0]);
    assert.equal(savedMembers.length, 2);
    assertObjectContains(savedMembers[0], { churchId: "c1", groupId: "g1", personId: "p1" });
    assertObjectContains(savedMembers[1], { churchId: "c1", groupId: "g1", personId: "p2" });
    assertCalledWith(groupMemberHistory.log, "c1", "g1", "p1", "joined");
    assert.ok(callArgs(emit).some((a) => a.length === 3 && a[0] === "c1" && a[1] === "group.member.added" && objectContains(a[2], { groupId: "g1", personId: "p2" })));
  });

  it("skips a group that no longer exists and still registers", async () => {
    const { person, groupMember } = mockRepos([], { groups: [] });
    savePeople(person);
    const result = await PersonHelper.registerGuestHousehold("c1", registration, "gone");
    assert.equal(groupMember.save.mock.callCount(), 0);
    assert.equal(result.people.length, 2);
  });

  it("saves the comment as a note on the head of household and links it to their Notes tab", async () => {
    const { person } = mockRepos();
    savePeople(person);
    await PersonHelper.registerGuestHousehold("c1", { ...registration, comments: "Loved the picnic" });
    assertCalledWith(mockCreatePersonNote, "c1", "p1", "Pat Visitor Notes", "Loved the picnic");
    const lastSave = person.save.mock.calls.at(-1).arguments;
    assert.equal(lastSave.length, 1);
    assertObjectContains(lastSave[0], { id: "p1", conversationId: "conv1" });
  });

  it("does not fail the sign-up when the note cannot be saved", async () => {
    const { person } = mockRepos();
    savePeople(person);
    mockCreatePersonNote.mock.mockImplementation(async () => { throw new Error("down"); });
    mock.method(console, "error", () => {});
    const result = await PersonHelper.registerGuestHousehold("c1", { ...registration, comments: "Hi" });
    assert.equal(result.people.length, 2);
  });
});

// Issue #1375: with the church's switch on, guests who sign up during one of the group's service times are marked present.
describe("PersonHelper.registerGuestHousehold attendance", () => {
  const registration = { members: [{ firstName: "Pat", lastName: "Visitor" }, { firstName: "Sam", lastName: "Visitor" }] };
  const savePeople = (person: MockPersonRepo) => {
    let n = 0;
    person.save.mock.mockImplementation(async (p: Person) => { if (!p.id) p.id = "p" + (++n); return p; });
  };

  beforeEach(() => { mockRecordAttendance = mock.fn(async () => 1); });

  it("records attendance in the guest group for every new person when the switch is on", async () => {
    const { person } = mockRepos([], { groups: [{ id: "g1" }] });
    savePeople(person);
    await PersonHelper.registerGuestHousehold("c1", registration, "g1", true);
    assert.deepEqual(mockRecordAttendance.mock.calls.map((c) => c.arguments.slice(0, 3)), [["c1", "p1", "g1"], ["c1", "p2", "g1"]]);
    assert.ok(mockRecordAttendance.mock.calls[0].arguments[3] instanceof Date);
  });

  it("does not record attendance when the switch is off, or without a group", async () => {
    const { person } = mockRepos([], { groups: [{ id: "g1" }] });
    savePeople(person);
    await PersonHelper.registerGuestHousehold("c1", registration, "g1", false);
    await PersonHelper.registerGuestHousehold("c1", registration, undefined, true);
    assert.equal(mockRecordAttendance.mock.callCount(), 0);
  });

  it("still registers when attendance cannot be recorded", async () => {
    const { person, groupMember } = mockRepos([], { groups: [{ id: "g1" }] });
    savePeople(person);
    mockRecordAttendance.mock.mockImplementation(async () => { throw new Error("down"); });
    mock.method(console, "error", () => {});
    const result = await PersonHelper.registerGuestHousehold("c1", registration, "g1", true);
    assert.equal(groupMember.save.mock.callCount(), 2);
    assert.equal(result.people.length, 2);
  });
});

// Issue #1408: a guest who signs up again by QR reuses their profile instead of becoming a duplicate.
describe("PersonHelper.registerGuestHousehold reuses existing people", () => {
  const donald = { id: "pDonald", churchId: "c1", householdId: "hClark", householdRole: "Head", membershipStatus: "Visitor", name: { first: "Donald", last: "Clark" }, conversationId: null as string };
  const carol = { id: "pCarol", churchId: "c1", householdId: "hClark", householdRole: "Spouse", membershipStatus: "Visitor", name: { first: "Carol", last: "Clark" } };
  const savePeople = (person: MockPersonRepo) => {
    let n = 0;
    person.save.mock.mockImplementation(async (p: Person) => { if (!p.id) p.id = "new" + (++n); return p; });
  };

  beforeEach(() => { mockCreatePersonNote = mock.fn(async () => "conv1"); emit.mock.resetCalls(); });

  it("reuses the one person with the same first name and email, and changes nothing on them", async () => {
    const { person, household } = mockRepos([], { guestMatch: (q: GuestMatchQuery) => (q.email === "donald@example.com" ? { ...donald } : null) });
    savePeople(person);
    const result = await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Donald", lastName: "Clarke", email: "donald@example.com" }] });
    assertCalledWith(person.findGuestMatch, "c1", { firstName: "Donald", email: "donald@example.com", phone: undefined });
    assert.equal(person.save.mock.callCount(), 0);
    assert.equal(household.save.mock.callCount(), 0);
    // expect.anything(): any value but null/undefined.
    assert.ok(!callArgs(emit).some((a) => a.length === 3 && a[0] === "c1" && a[1] === "person.created" && a[2] != null));
    // The public response echoes what was typed, never the stored record.
    assert.deepEqual(result, { householdId: "hClark", people: [{ id: "pDonald", name: { first: "Donald", last: "Clarke" } }] });
  });

  it("reuses a person matched by phone", async () => {
    const { person } = mockRepos([], { guestMatch: (q: GuestMatchQuery) => (q.phone === "(555) 010-0101" ? { ...donald } : null) });
    savePeople(person);
    const result = await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Donald", lastName: "Clark", phone: "(555) 010-0101" }] });
    assert.deepEqual(result.people.map((p) => p.id), ["pDonald"]);
    assert.equal(person.save.mock.callCount(), 0);
  });

  it("creates a new person when no single match is found", async () => {
    const { person, household } = mockRepos([], { guestMatch: () => null });
    savePeople(person);
    const result = await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Dana", lastName: "Clark", email: "donald@example.com" }] });
    assert.ok(household.save.mock.callCount() > 0);
    assert.deepEqual(result.people.map((p) => p.id), ["new1"]);
  });

  it("reuses a child without contact details inside the matched household and adds new people to it", async () => {
    const { person, household } = mockRepos([], {
      guestMatch: (q: GuestMatchQuery) => (q.firstName === "Donald" ? { ...donald } : null),
      householdPeople: [donald, carol]
    });
    savePeople(person);
    const result = await PersonHelper.registerGuestHousehold("c1", {
      members: [
        { firstName: "Donald", lastName: "Clark", email: "donald@example.com" },
        { firstName: "carol", lastName: "Clark" },
        { firstName: "Timmy", lastName: "Clark" }
      ]
    });
    assert.equal(household.save.mock.callCount(), 0);
    assert.deepEqual(result.people.map((p) => p.id), ["pDonald", "pCarol", "new1"]);
    assert.equal(person.save.mock.callCount(), 1);
    assertCalledWithMatching(person.save, { householdId: "hClark", householdRole: "Other", name: { first: "Timmy", last: "Clark" } });
  });

  it("does not re-add someone who is already in the group", async () => {
    const { person, groupMember } = mockRepos([], {
      guestMatch: (q: GuestMatchQuery) => (q.firstName === "Donald" ? { ...donald } : null),
      groups: [{ id: "g1" }],
      groupMembers: [{ groupId: "g1", personId: "pDonald" }]
    });
    savePeople(person);
    await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Donald", lastName: "Clark", email: "donald@example.com" }, { firstName: "Timmy", lastName: "Clark" }] }, "g1");
    assert.deepEqual(groupMember.save.mock.calls.map((c) => c.arguments[0].personId), ["new1"]);
  });

  it("links a comment to a reused head only when they have no notes conversation yet", async () => {
    const { person } = mockRepos([], { guestMatch: () => ({ ...donald }) });
    savePeople(person);
    await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Donald", lastName: "Clark", email: "donald@example.com" }], comments: "Back again" });
    assertCalledWith(mockCreatePersonNote, "c1", "pDonald", "Donald Clark Notes", "Back again");
    assertCalledWith(person.updateFieldsByIds, "c1", ["pDonald"], { conversationId: "conv1" });
    assert.equal(person.save.mock.callCount(), 0);

    const linked = mockRepos([], { guestMatch: () => ({ ...donald, conversationId: "convOld" }) });
    await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Donald", lastName: "Clark", email: "donald@example.com" }], comments: "Again" });
    assert.equal(linked.person.updateFieldsByIds.mock.callCount(), 0);
  });

  it("never injects new unmatched people into a Member, Regular Attendee, Staff, or Inactive household", async () => {
    for (const status of ["Member", "Regular Attendee", "Staff", "Inactive", undefined]) {
      const memberHead = { id: "pMember", churchId: "c1", householdId: "hMember", householdRole: "Head", membershipStatus: status, name: { first: "Donald", last: "Clark" } };
      const { person, household } = mockRepos([], {
        guestMatch: (q: GuestMatchQuery) => (q.email === "donald@example.com" ? { ...memberHead } : null),
        householdPeople: [memberHead]
      });
      household.save.mock.mockImplementation(async (h: Household) => { h.id = "hFreshVisitor"; return h; });
      savePeople(person);

      const result = await PersonHelper.registerGuestHousehold("c1", {
        members: [
          { firstName: "Donald", lastName: "Clark", email: "donald@example.com" },
          { firstName: "Stranger", lastName: "Intruder" }
        ]
      });
      assert.equal(household.save.mock.callCount(), 1, `status=${status} should create a separate household for unmatched extras`);
      assert.equal(person.save.mock.callCount(), 1);
      assertCalledWithMatching(person.save, { householdId: "hFreshVisitor", householdRole: "Head", membershipStatus: "Visitor", name: { first: "Stranger", last: "Intruder" } });
      assert.deepEqual(result.people.map((p) => p.id), ["pMember", "new1"]);
    }
  });

  it("resolves custom membership statuses (#1745) before deciding household reuse and ignores Deceased matches", async () => {
    const elder = { id: "pElder", churchId: "c1", householdId: "hElder", householdRole: "Head", membershipStatus: "Elder", name: { first: "Donald", last: "Clark" } };
    const { person, household } = mockRepos([], {
      guestMatch: (q: GuestMatchQuery) => (q.email === "donald@example.com" ? { ...elder } : null),
      publicSettings: [{ keyName: "membershipStatuses", value: JSON.stringify({ custom: [{ name: "Elder", base: "Staff" }] }) }]
    });
    household.save.mock.mockImplementation(async (h: Household) => { h.id = "hNew"; return h; });
    savePeople(person);
    await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Donald", lastName: "Clark", email: "donald@example.com" }, { firstName: "Extra", lastName: "Person" }] });
    assert.equal(household.save.mock.callCount(), 1);
    assertCalledWithMatching(person.save, { householdId: "hNew" });

    // Deceased match is never reused at all.
    const deceased = { id: "pDead", churchId: "c1", householdId: "hOld", membershipStatus: "Deceased", name: { first: "Donald", last: "Clark" } };
    const deadRepos = mockRepos([], { guestMatch: () => ({ ...deceased }) });
    savePeople(deadRepos.person);
    const deadResult = await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Donald", lastName: "Clark", email: "donald@example.com" }] });
    assert.deepEqual(deadResult.people.map((p) => p.id), ["new1"]);
  });
});

// ChurchAppsSupport#1554: a guest's photo is stored as the new person's profile photo.
describe("PersonHelper.registerGuestHousehold photos", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  beforeEach(() => mockStore.mock.resetCalls());

  it("stores each new person's photo at their profile photo path", async () => {
    const saved: Person[] = [];
    const { person } = mockRepos();
    person.save.mock.mockImplementation(async (p: Person) => { if (!p.id) { p.id = "p" + (saved.length + 1); saved.push(p); } return p; });
    await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Pat", lastName: "Visitor", photo: png }, { firstName: "Sam", lastName: "Visitor" }] });
    assert.equal(mockStore.mock.callCount(), 1);
    assertCalledWith(mockStore, "/c1/membership/people/p1.png", "image/png", Buffer.from("iVBORw0KGgo=", "base64"));
    assert.ok(saved[0].photoUpdated instanceof Date);
    assert.equal(saved[1].photoUpdated, undefined);
  });

  it("never replaces the photo of someone the sign-up matched", async () => {
    mockRepos([], { guestMatch: () => ({ id: "p9", householdId: "h9", name: { first: "Pat" } }) });
    await PersonHelper.registerGuestHousehold("c1", { members: [{ firstName: "Pat", lastName: "Visitor", email: "pat@example.com", photo: png }] });
    assert.equal(mockStore.mock.callCount(), 0);
  });
});

// ChurchAppsSupport#1554: approving a requested photo moves the pending file onto the person.
describe("PersonHelper.applyPendingPhoto", () => {
  beforeEach(() => mockMove.mock.resetCalls());

  it("moves this church's pending photo to the person's photo path", async () => {
    mockRepos();
    const p: Person = { id: "p5", churchId: "c1", photo: "http://localhost:8084/content/c1/membership/people/pending/p1-family-1700000000000.png?dt=1700000000000" };
    assert.equal(await PersonHelper.applyPendingPhoto("c1", p), true);
    assertCalledWith(mockMove, "/c1/membership/people/pending/p1-family-1700000000000.png", "/c1/membership/people/p5.png");
    assert.ok(p.photoUpdated instanceof Date);
  });

  it("ignores another church's file and anything outside the pending folder", async () => {
    mockRepos();
    assert.equal(await PersonHelper.applyPendingPhoto("c1", { id: "p5", photo: "http://x/content/c2/membership/people/pending/p1-1.png" }), false);
    assert.equal(await PersonHelper.applyPendingPhoto("c1", { id: "p5", photo: "http://x/content/c1/membership/people/pending/../p7.png" }), false);
    assert.equal(await PersonHelper.applyPendingPhoto("c1", { id: "p5", photo: "/c1/membership/people/p5.png?dt=1" }), false);
    assert.equal(mockMove.mock.callCount(), 0);
  });
});
