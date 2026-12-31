import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { ContactInfo, Name, Person } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
let sendTransactional = mock.fn((..._args: unknown[]): unknown => undefined);
const throttleAllow = mock.fn(async (..._args: unknown[]) => true);
const throttleRecord = mock.fn(async (..._args: unknown[]) => {});
const getPerson = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
const registerGuestHousehold = mock.fn(async (_churchId: string, _body: { comments?: string }, ..._args: unknown[]): Promise<unknown> => undefined);
const rateLimitAllow = mock.fn((..._args: unknown[]) => true);
const bindChurch = mock.fn((..._args: unknown[]) => ({ churchId: null as string, mismatch: false }));
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { people: { edit: "peopleEdit", editSelf: "peopleEditSelf", view: "peopleView", viewNames: "peopleViewNames" }, settings: { edit: "settingsEdit" }, attendance: { checkin: "attendanceCheckin" }, server: { admin: "serverAdmin" } },
    UserChurchHelper: { createForPersonEmailUpdate: mock.fn() },
    PersonHelper: { getPerson, registerGuestHousehold, savePhoto: mock.fn(), applyPendingPhoto: mock.fn() },
    Environment: { supportEmail: "support@test" },
    AuditLogHelper: { getClientIp: () => "1.2.3.4" },
    LoginRateLimiter: { getClientIp: () => "1.2.3.4" },
    PublicPersonRateLimiter: { allow: rateLimitAllow, reset: mock.fn() },
    PublicEmailThrottle: { allow: (...args: unknown[]) => throttleAllow(...args), record: (...args: unknown[]) => throttleRecord(...args) },
    PublicChurchContext: { bind: bindChurch },
    PersonConditionHelper: {},
    ListRuleHelper: {}
  }
});
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: (...args: unknown[]) => sendTransactional(...args) } } });
mock.module("../../models/requests.js", { exports: {} });
const emit = mock.fn();
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getIds: (): string[] => [], getUnique: (a: unknown[]) => a }, FileStorageHelper: { store: mock.fn() } } });

const { PersonController } = await import("../PersonController.js");
type PersonController = InstanceType<typeof PersonController>;

// Loose DB-style person row used as repo output in these tests.
interface PersonRow {
  id?: string;
  churchId?: string;
  displayName?: string;
  firstName?: string;
  lastName?: string;
  name?: Name;
  photo?: string;
  contactInfo?: ContactInfo;
  membershipStatus?: string;
  birthDate?: string;
  anniversary?: string;
  optedOut?: boolean;
  householdId?: string;
  householdRole?: string;
  email?: string;
  campusId?: string;
  conversationId?: string;
  donorNumber?: string;
  importKey?: string;
  disablePrivateMessages?: boolean;
}

interface SettingRow { keyName: string; value: string; public?: number }

interface ControllerOpts {
  person?: PersonRow;
  duplicates?: PersonRow[];
  duplicatePairs?: { personId1: string; personId2: string; matchedOn: string[] }[];
  rowsByIds?: PersonRow[];
  isPublicGroupLeader?: boolean;
  church?: { id: string; archivedDate?: Date };
  settings?: SettingRow[];
  churchId?: string;
  userId?: string;
  personId?: string;
  permissions?: string[];
  membershipStatus?: string;
  access?: string[];
}

interface FakeUser {
  churchId: string;
  id: string;
  personId: string;
  permissions?: string[];
  membershipStatus: string;
  groupIds?: string[];
  leaderGroupIds?: string[];
  checkAccess: (perm: string) => boolean;
}

type MockRepos = Record<string, Record<string, ReturnType<typeof mock.fn>>>;

interface JsonOut { obj: unknown; status: number }

const req = {} as express.Request;
const res = {} as express.Response;

function makeReq(r: Partial<express.Request>): express.Request {
  return r as express.Request;
}

function wireActions(controller: PersonController, au: FakeUser) {
  const actionWrapper = (_req: express.Request, _res: express.Response, action: (user: FakeUser) => Promise<unknown>) => action(au);
  Object.assign(controller, { actionWrapper });
}

function personController(opts: ControllerOpts = {}) {
  const repos: MockRepos = {
    person: {
      save: mock.fn(async (p: Person) => { if (!p.id) p.id = "genP"; return p; }),
      convertAllToModelWithPermissions: mock.fn((_c: string, arr: PersonRow[]) => arr),
      convertToModelWithPermissions: mock.fn((_c: string, data: PersonRow) => data),
      convertToModel: mock.fn((_c: string, data: PersonRow) => data),
      convertToPreferenceModel: mock.fn((_c: string, data: PersonRow) => data),
      load: mock.fn(async () => opts.person ?? null),
      delete: mock.fn(),
      deleteByIds: mock.fn(),
      updateFieldsByIds: mock.fn(),
      findPossibleDuplicates: mock.fn(async () => opts.duplicates ?? []),
      findPossibleDuplicatePairs: mock.fn(async () => opts.duplicatePairs ?? []),
      loadByIds: mock.fn(async () => opts.rowsByIds ?? []),
      convertAllToBasicModel: mock.fn((_c: string, rows: PersonRow[]) => rows.map((r) => ({
        id: r.id,
        name: { display: r.displayName ?? r.name?.display ?? "" },
        photo: r.photo,
        contactInfo: r.contactInfo ?? {},
        membershipStatus: r.membershipStatus,
        birthDate: r.birthDate,
        anniversary: r.anniversary
      })))
    },
    groupMember: { isPublicGroupLeader: mock.fn(async () => opts.isPublicGroupLeader ?? false), loadForPeople: mock.fn(async (): Promise<unknown[]> => []), loadForPerson: mock.fn(async (): Promise<unknown[]> => []) },
    auditLog: { loadCount: mock.fn(async () => 0), create: mock.fn() },
    batch: { create: mock.fn(async () => ({ id: "batch" })), complete: mock.fn() },
    household: { deleteUnused: mock.fn(), save: mock.fn(async (h: { id?: string }) => { h.id = "genH"; return h; }) },
    formSubmission: { convertAllToModel: mock.fn((_c: string, rows: unknown[]) => rows), loadForContent: mock.fn(async (): Promise<unknown[]> => []) },
    visibilityPreference: { loadForPerson: mock.fn(async (): Promise<unknown> => null), loadForPeople: mock.fn(async (): Promise<unknown[]> => []) },
    church: { loadById: mock.fn(async () => opts.church ?? { id: "c1" }) },
    setting: {
      loadPublicSettings: mock.fn(async () => (opts.settings ?? []).filter((r) => r.public !== 0)),
      loadAll: mock.fn(async () => opts.settings ?? []),
      convertAllToModel: mock.fn((_c: string, rows: SettingRow[]) => rows)
    }
  };
  const au: FakeUser = { churchId: opts.churchId ?? "c1", id: opts.userId === undefined ? "u1" : opts.userId, personId: opts.personId ?? "p1", permissions: opts.permissions ?? [], membershipStatus: opts.membershipStatus ?? "Guest", checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new PersonController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => Promise<unknown>) => action(),
    json: (obj: unknown, status: number) => ({ obj, status }),
    denyAccess: (errors: string[]) => ({ obj: { errors }, status: 401 })
  });
  wireActions(controller, au);
  return { controller, repos };
}

// Every client sends a name (PersonRepo.save needs one); mutate in place so tests can read back householdId.
function saveReq(body: Person[]) {
  body.forEach((p) => { if (!p.name) p.name = { first: "Sample" }; });
  return makeReq({ body });
}

describe("PersonController.save authorization", () => {
  it("blocks a caller with neither people.edit nor a matching editSelf (401, nothing saved)", async () => {
    const { controller, repos } = personController({ access: [] });
    const result = (await controller.save(saveReq([{ id: "p2" }]) as express.Request, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.save.mock.callCount(), 0);
  });

  it("allows a caller with people.edit to save others", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"] });
    await controller.save(saveReq([{ id: "p2" }]) as express.Request, res);
    assert.equal(repos.person.save.mock.callCount(), 1);
  });

  it("gives a new person a household named from the last name when none is supplied", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"] });
    const person: Person = { name: { first: "Zacchaeus", last: "Smith" } };
    await controller.save(saveReq([person]) as express.Request, res);
    assertCalledWithMatching(repos.household.save, { churchId: "c1", name: "Smith" });
    assert.equal(person.householdId, "genH");
    assertCalledWithMatching(repos.person.save, { householdId: "genH" });
  });

  it("keeps a supplied householdId and never creates one for an existing person", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"] });
    await controller.save(saveReq([{ name: { last: "Smith" }, householdId: "h9" }, { id: "p2", name: { last: "Jones" } }]) as express.Request, res);
    assert.equal(repos.household.save.mock.callCount(), 0);
  });

  it("allows editSelf when body[0].id matches the caller's personId", async () => {
    const { controller, repos } = personController({ access: ["peopleEditSelf"], personId: "p1", person: { id: "p1", membershipStatus: "Guest", householdId: "h1", householdRole: "Head" } });
    await controller.save(saveReq([{ id: "p1" }]) as express.Request, res);
    assert.equal(repos.person.save.mock.callCount(), 1);
  });

  it("keeps membershipStatus and household when a member edits themselves", async () => {
    const { controller, repos } = personController({ access: ["peopleEditSelf"], personId: "p1", person: { id: "p1", membershipStatus: "Guest", householdId: "h1", householdRole: "Head" } });
    await controller.save(saveReq([{ id: "p1", membershipStatus: "Staff", householdId: "victimHousehold", householdRole: "Spouse" }]) as express.Request, res);
    assertCalledWithMatching(repos.person.save, { membershipStatus: "Guest", householdId: "h1", householdRole: "Head" });
  });

  it("keeps internal fields when a member edits themselves", async () => {
    const existing = { id: "p1", campusId: "cam1", conversationId: "conv1", donorNumber: "42", importKey: "imp1" };
    const { controller, repos } = personController({ access: ["peopleEditSelf"], personId: "p1", person: existing });
    await controller.save(saveReq([{ id: "p1", campusId: "cam2", conversationId: "victimConv", donorNumber: "7", importKey: "x" }]) as express.Request, res);
    assertCalledWithMatching(repos.person.save, { campusId: "cam1", conversationId: "conv1", donorNumber: "42", importKey: "imp1" });
  });

  it("keeps an admin's Disable private messages flag when a member edits themselves (#1680)", async () => {
    for (const sent of [false, null, undefined]) {
      const { controller, repos } = personController({ access: ["peopleEditSelf"], personId: "p1", person: { id: "p1", disablePrivateMessages: true } });
      const body: Person = { id: "p1" };
      if (sent !== undefined) (body as unknown as Record<string, unknown>).disablePrivateMessages = sent;
      await controller.save(saveReq([body]) as express.Request, res);
      assertCalledWithMatching(repos.person.save, { disablePrivateMessages: true });
    }
  });

  it("lets people.edit set and clear Disable private messages", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"], person: { id: "p2", disablePrivateMessages: true } });
    await controller.save(saveReq([{ id: "p2", disablePrivateMessages: false }]) as express.Request, res);
    assertCalledWithMatching(repos.person.save, { disablePrivateMessages: false });
  });

  it("blocks editSelf when body[0].id does not match the caller's personId", async () => {
    const { controller, repos } = personController({ access: ["peopleEditSelf"], personId: "p1" });
    const result = (await controller.save(saveReq([{ id: "someoneElse" }]) as express.Request, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.save.mock.callCount(), 0);
  });

  it("blocks editSelf when a second, unrelated person is smuggled in the same array", async () => {
    const { controller, repos } = personController({ access: ["peopleEditSelf"], personId: "p1" });
    const result = (await controller.save(saveReq([{ id: "p1" }, { id: "someoneElse" }]) as express.Request, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.save.mock.callCount(), 0);
  });
});

describe("PersonController.get authorization", () => {
  it("lets a caller load their own record with no view permission and no member status", async () => {
    const { controller, repos } = personController({ personId: "p1", access: [], membershipStatus: "Guest", person: { id: "p1", name: {} } });
    const result = (await controller.get("p1", req, res)) as Person;
    assert.ok(repos.person.load.mock.callCount() > 0);
    assertObjectContains(result, { id: "p1" });
  });

  it("blocks a non-self caller without view permission or member status (401)", async () => {
    const { controller, repos } = personController({ personId: "p1", access: [], membershipStatus: "Guest" });
    const result = (await controller.get("p2", req, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.load.mock.callCount(), 0);
  });

  it("allows a non-self caller with people.view", async () => {
    const { controller, repos } = personController({ personId: "p1", access: ["peopleView"], person: { id: "p2", name: {} } });
    await controller.get("p2", req, res);
    assert.ok(repos.person.load.mock.callCount() > 0);
  });

  it("uses directory visibility for a member without people.view and does not attach form submissions", async () => {
    const { controller, repos } = personController({ personId: "p1", access: [], membershipStatus: "Member", person: { id: "p2", name: {}, contactInfo: {} } });
    await controller.get("p2", req, res);
    assert.equal(repos.formSubmission.loadForContent.mock.callCount(), 0);
  });
});

describe("PersonController directory profile", () => {
  const member = { personId: "me", membershipStatus: "Member" };
  const family: PersonRow[] = [
    { id: "p1", householdId: "h1", membershipStatus: "Member", name: { display: "Ann Lee" }, householdRole: "Head", email: "ann@example.com", contactInfo: { email: "ann@example.com" } },
    { id: "p2", householdId: "h1", membershipStatus: "Member", name: { display: "Ben Lee" }, optedOut: true },
    { id: "p3", householdId: "h1", membershipStatus: "Visitor", name: { display: "Cam Lee" } },
    { id: "p4", householdId: "h1", membershipStatus: "Member", name: { display: "Dee Lee" }, householdRole: "Child", birthDate: "2015-01-01" }
  ];
  const setup = (id: string, opts: ControllerOpts = member) => {
    const built = personController({ ...opts, person: family.find((p) => p.id === id) });
    built.repos.person.loadByHousehold = mock.fn(async () => family);
    return built.controller;
  };

  it("lists the household the way the directory does: no opted-out people, no unlisted statuses, no contact details", async () => {
    const result = (await setup("p1").getDirectoryHousehold("p1", req, res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p1", "p4"]);
    for (const p of result) for (const field of ["contactInfo", "email", "birthDate", "householdId", "optedOut"]) assert.equal(field in p, false, field);
  });

  it("gives nothing away about the family of someone the directory does not list", async () => {
    assert.deepEqual(await setup("p2").getDirectoryHousehold("p2", req, res), []);
    assert.deepEqual(await setup("p3").getDirectoryHousehold("p3", req, res), []);
  });

  it("blocks a caller who can't open the directory (401)", async () => {
    const result = (await setup("p1", { personId: "me", membershipStatus: "Visitor" }).getDirectoryHousehold("p1", req, res)) as JsonOut;
    assert.equal(result.status, 401);
  });

  it("tells the profile whether the person can be messaged", async () => {
    const open = (await setup("p1").get("p1", req, res)) as Person;
    assert.equal(open.allowDirectMessages, true);
    const { controller } = personController({ ...member, person: { ...family[0], disablePrivateMessages: true } });
    assert.equal(((await controller.get("p1", req, res)) as Person).allowDirectMessages, false);
  });
});

describe("PersonController.apiEmails", () => {
  it("is not registered", () => {
    assert.ok(!Object.getOwnPropertyNames(PersonController.prototype).includes("apiEmails"));
    assert.equal(Reflect.get(new PersonController(), "apiEmails"), undefined);
  });
});

describe("bulk person changes", () => {
  const rowsByIds = [{ id: "p2", email: "two@example.org" }, { id: "p1" }];
  const personIds = [" p1 ", "p2", "p1", 1, null, " "];

  beforeEach(() => emit.mock.resetCalls());

  it("validates all people before starting a batch and reports missing IDs in request order", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"], rowsByIds });
    const request = makeReq({ body: { personIds: ["p2", " p4 ", "p4", "p3"], updates: { optedOut: true } } });
    const failure = { obj: { error: "Some people were not found", missingIds: ["p4", "p3"] }, status: 404 };
    assert.deepEqual(await controller.bulkDelete(request, res), failure);
    assert.deepEqual(await controller.bulkUpdate(request, res), failure);
    assert.equal(repos.batch.create.mock.callCount(), 0);
    assert.equal(emit.mock.callCount(), 0);
  });

  it("rejects invalid IDs and empty updates before reading people", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"] });
    const invalid = makeReq({ body: { personIds: [false, "", " ", {}] } });
    assert.deepEqual(await controller.bulkDelete(invalid, res), { obj: { error: "personIds is required" }, status: 400 });
    assert.deepEqual(await controller.bulkUpdate(makeReq({ body: { personIds, updates: { id: "p3" } } }), res), { obj: { error: "updates is required" }, status: 400 });
    assert.equal(repos.person.loadByIds.mock.callCount(), 0);
    assert.deepEqual(await controller.bulkDelete(makeReq({ body: { personIds } }), res), { obj: { error: "No matching people found" }, status: 404 });
  });

  it("deletes in repository order and keeps the original email for each webhook without reloading", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"], rowsByIds });
    const result = await controller.bulkDelete(makeReq({ body: { personIds } }), res);
    assert.equal(repos.person.loadByIds.mock.callCount(), 1);
    assertCalledWith(repos.person.loadByIds, "c1", ["p1", "p2"]);
    assertCalledWith(repos.person.deleteByIds, "c1", ["p2", "p1"]);
    assertCalledWith(emit, "c1", "person.destroyed", { id: "p2", churchId: "c1", email: "two@example.org" });
    assertCalledWith(emit, "c1", "person.destroyed", { id: "p1", churchId: "c1", email: undefined });
    assertCalledWith(repos.batch.complete, "c1", "batch", 2);
    assert.deepEqual(result, { obj: { success: true, deletedIds: ["p2", "p1"], count: 2, batchId: "batch" }, status: undefined });
  });

  it("updates only allowed fields and includes false values in the event", async () => {
    const { controller, repos } = personController({ access: ["peopleEdit"], rowsByIds });
    const updates = { optedOut: false, membershipStatus: "Member" };
    const body = { personIds, updates: { ...updates, churchId: "c2", email: "override@example.org" } };
    const result = await controller.bulkUpdate(makeReq({ body }), res);
    assertCalledWith(repos.person.updateFieldsByIds, "c1", ["p2", "p1"], updates);
    assertCalledWith(emit, "c1", "person.updated", { ...rowsByIds[0], ...updates, churchId: "c1" });
    assertCalledWith(repos.batch.complete, "c1", "batch", 2);
    assert.deepEqual(result, { obj: { success: true, updatedIds: ["p2", "p1"], count: 2, batchId: "batch" }, status: undefined });
  });
});

describe("PersonController.delete / bulkDelete authorization", () => {
  it("delete blocks a caller without people.edit (401, nothing deleted)", async () => {
    const { controller, repos } = personController({ access: [] });
    const result = (await controller.delete("p1", req, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.delete.mock.callCount(), 0);
  });

  it("bulkDelete blocks a caller without people.edit (401)", async () => {
    const { controller, repos } = personController({ access: [] });
    const result = (await controller.bulkDelete(makeReq({ body: { personIds: ["p1"] } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.deleteByIds.mock.callCount(), 0);
  });
});

const guestBody = { churchId: "c1", members: [{ firstName: "Pat", lastName: "Guest" }] };
const loadBody = { churchId: "c1", email: "pat@example.com", firstName: "Pat", lastName: "Guest" };

describe("PersonController.guestRegister", () => {
  beforeEach(() => {
    bindChurch.mock.mockImplementation(() => ({ churchId: null, mismatch: false }));
    rateLimitAllow.mock.mockImplementation(() => true);
    registerGuestHousehold.mock.resetCalls();
    registerGuestHousehold.mock.mockImplementation(async () => ({ householdId: "h1", people: [] }));
  });

  it("rejects when guest registration is not enabled", async () => {
    const { controller, repos } = personController({ settings: [] });
    const result = (await controller.guestRegister(makeReq({ body: guestBody, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(registerGuestHousehold.mock.callCount(), 0);
    assertCalledWith(repos.church.loadById, "c1");
  });

  it("rejects an archived church", async () => {
    const { controller } = personController({ church: { id: "c1", archivedDate: new Date() }, settings: [{ keyName: "enableQRGuestRegistration", value: "true" }] });
    const result = (await controller.guestRegister(makeReq({ body: guestBody, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(registerGuestHousehold.mock.callCount(), 0);
  });

  it("rate-limits after the church is bound", async () => {
    const { controller } = personController({ settings: [{ keyName: "enableQRGuestRegistration", value: "true" }] });
    rateLimitAllow.mock.mockImplementation(() => false);
    const result = (await controller.guestRegister(makeReq({ body: guestBody, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 429);
    assert.equal(registerGuestHousehold.mock.callCount(), 0);
  });

  it("registers when the church enabled QR guest registration and never leaks person or household IDs", async () => {
    registerGuestHousehold.mock.mockImplementation(async () => ({
      householdId: "hSecret",
      people: [{ id: "pSecret", name: { first: "Pat", last: "Visitor" } }]
    }));
    const { controller } = personController({ settings: [{ keyName: "enableQRGuestRegistration", value: "true" }] });
    const result = await controller.guestRegister(makeReq({ body: guestBody, headers: {} }), res);
    assertCalledWith(registerGuestHousehold, "c1", { members: guestBody.members }, undefined, false);
    assert.deepEqual(result, { ok: true });
  });

  it("uses a signed site/JWT church and ignores the opt-in setting", async () => {
    bindChurch.mock.mockImplementation(() => ({ churchId: "c1", mismatch: false }));
    const { controller } = personController({ settings: [] });
    await controller.guestRegister(makeReq({ body: guestBody, headers: {} }), res);
    assertCalledWith(registerGuestHousehold, "c1", { members: guestBody.members }, undefined, false);
  });

  it("rejects a claimed churchId that does not match the signed context", async () => {
    bindChurch.mock.mockImplementation(() => ({ churchId: null, mismatch: true }));
    const { controller } = personController({ settings: [{ keyName: "enableQRGuestRegistration", value: "true" }] });
    const result = (await controller.guestRegister(makeReq({ body: guestBody, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(registerGuestHousehold.mock.callCount(), 0);
  });
});

describe("PersonController.guestRegister profile fields", () => {
  const enabled = { keyName: "enableQRGuestRegistration", value: "true" };
  const fields = (modes: Record<string, string>) => ({ keyName: "guestRegistrationFields", value: JSON.stringify(modes) });
  const register = (settings: SettingRow[], body: Record<string, unknown>) => {
    const { controller } = personController({ settings });
    return controller.guestRegister(makeReq({ body: { churchId: "c1", ...body }, headers: {} }), res) as Promise<JsonOut>;
  };

  beforeEach(() => {
    bindChurch.mock.mockImplementation(() => ({ churchId: null, mismatch: false }));
    rateLimitAllow.mock.mockImplementation(() => true);
    registerGuestHousehold.mock.resetCalls();
    registerGuestHousehold.mock.mockImplementation(async () => ({ householdId: "h1", people: [] }));
  });

  it("passes included fields through, with an email for every member (#1554)", async () => {
    const settings = [enabled, fields({ address: "required", birthDate: "optional", gender: "optional", maritalStatus: "optional", grade: "optional" })];
    await register(settings, {
      members: [
        { firstName: " Pat ", lastName: "Visitor", email: "pat@example.com", phone: "555-0100", birthDate: "1990-04-02", gender: "Female" },
        { firstName: "Sam", lastName: "Visitor", email: "kid@example.com", grade: "3" }
      ],
      address: { address1: "1 Main St", address2: "", city: "Springfield", state: "IL", zip: "62701" },
      maritalStatus: "Married"
    });
    assertCalledWith(registerGuestHousehold, "c1", {
      members: [
        { firstName: "Pat", lastName: "Visitor", email: "pat@example.com", phone: "555-0100", birthDate: "1990-04-02", gender: "Female" },
        { firstName: "Sam", lastName: "Visitor", email: "kid@example.com", grade: "3" }
      ],
      address: { address1: "1 Main St", city: "Springfield", state: "IL", zip: "62701" },
      maritalStatus: "Married"
    }, undefined, false);
  });

  it("ignores a field the church turned off even when the client sends it", async () => {
    await register([enabled, fields({ email: "off", phone: "off" })], {
      members: [{ firstName: "Pat", lastName: "Visitor", email: "pat@example.com", phone: "555", birthDate: "1990-01-01", gender: "Male", grade: "5" }],
      address: { address1: "1 Main St", city: "X", state: "IL", zip: "1" },
      maritalStatus: "Single"
    });
    assertCalledWith(registerGuestHousehold, "c1", { members: [{ firstName: "Pat", lastName: "Visitor" }] }, undefined, false);
  });

  it("rejects a missing required field", async () => {
    const r1 = await register([enabled, fields({ email: "required" })], { members: [{ firstName: "Pat", lastName: "Visitor" }] });
    assert.equal(r1.status, 400);
    const r2 = await register([enabled, fields({ address: "required" })], { members: [{ firstName: "Pat", lastName: "Visitor" }], address: { address1: "1 Main St", city: "X", state: "IL" } });
    assert.equal(r2.status, 400);
    const r3 = await register([enabled, fields({ grade: "required" })], { members: [{ firstName: "Pat", lastName: "Visitor", grade: "K" }, { firstName: "Sam", lastName: "Visitor" }] });
    assert.equal(r3.status, 400);
    assert.equal(registerGuestHousehold.mock.callCount(), 0);
  });

  it("rejects an unknown gender, marital status or grade", async () => {
    const settings = [enabled, fields({ gender: "optional", maritalStatus: "optional", grade: "optional" })];
    assert.equal((await register(settings, { members: [{ firstName: "Pat", lastName: "V", gender: "Other" }] })).status, 400);
    assert.equal((await register(settings, { members: [{ firstName: "Pat", lastName: "V" }], maritalStatus: "Complicated" })).status, 400);
    assert.equal((await register(settings, { members: [{ firstName: "Pat", lastName: "V", grade: "13" }] })).status, 400);
    assert.equal(registerGuestHousehold.mock.callCount(), 0);
  });

  it("passes each member's title through only when the church includes it, and enforces required", async () => {
    await register([enabled, fields({ title: "optional" })], { members: [{ firstName: "Pat", lastName: "Visitor", title: " Dr " }, { firstName: "Sam", lastName: "Visitor", title: "" }] });
    assert.deepEqual(registerGuestHousehold.mock.calls.at(-1)?.arguments, ["c1", { members: [{ firstName: "Pat", lastName: "Visitor", title: "Dr" }, { firstName: "Sam", lastName: "Visitor" }] }, undefined, false]);
    await register([enabled], { members: [{ firstName: "Pat", lastName: "Visitor", title: "Dr" }] });
    assert.deepEqual(registerGuestHousehold.mock.calls.at(-1)?.arguments, ["c1", { members: [{ firstName: "Pat", lastName: "Visitor" }] }, undefined, false]);
    const r = await register([enabled, fields({ title: "required" })], { members: [{ firstName: "Pat", lastName: "Visitor" }] });
    assert.equal(r.status, 400);
  });

  it("rejects a future, impossible or too-old birth date", async () => {
    const settings = [enabled, fields({ birthDate: "optional" })];
    const nextYear = new Date().getUTCFullYear() + 1;
    for (const birthDate of [`${nextYear}-01-01`, "2001-02-30", "1800-01-01", "01/02/1990"]) {
      const r = await register(settings, { members: [{ firstName: "Pat", lastName: "V", birthDate }] });
      assert.equal(r.status, 400);
    }
    assert.equal(registerGuestHousehold.mock.callCount(), 0);
  });
});

describe("PersonController.guestRegister group and comments", () => {
  const enabled = { keyName: "enableQRGuestRegistration", value: "true" };
  const register = (settings: SettingRow[], body: Record<string, unknown>) => {
    const { controller } = personController({ settings });
    return controller.guestRegister(makeReq({ body: { churchId: "c1", ...body }, headers: {} }), res) as Promise<JsonOut>;
  };

  beforeEach(() => {
    bindChurch.mock.mockImplementation(() => ({ churchId: null, mismatch: false }));
    rateLimitAllow.mock.mockImplementation(() => true);
    registerGuestHousehold.mock.resetCalls();
    registerGuestHousehold.mock.mockImplementation(async () => ({ householdId: "h1", people: [] }));
  });

  it("passes the church's private guest group to the household save", async () => {
    await register([enabled, { keyName: "guestRegistrationGroupId", value: "g1", public: 0 }], { members: [{ firstName: "Pat", lastName: "Visitor" }] });
    assertCalledWith(registerGuestHousehold, "c1", { members: [{ firstName: "Pat", lastName: "Visitor" }] }, "g1", false);
  });

  it("passes the church's private record-attendance switch along with the group", async () => {
    await register([enabled, { keyName: "guestRegistrationGroupId", value: "g1", public: 0 }, { keyName: "guestRegistrationRecordAttendance", value: "true", public: 0 }], { members: [{ firstName: "Pat", lastName: "Visitor" }] });
    assertCalledWith(registerGuestHousehold, "c1", { members: [{ firstName: "Pat", lastName: "Visitor" }] }, "g1", true);
  });

  it("ignores a group the guest sends in the body", async () => {
    await register([enabled], { members: [{ firstName: "Pat", lastName: "Visitor" }], groupId: "g-evil" });
    assertCalledWith(registerGuestHousehold, "c1", { members: [{ firstName: "Pat", lastName: "Visitor" }] }, undefined, false);
  });

  it("keeps the comment only when the church included it, and enforces required", async () => {
    const fields = (modes: Record<string, string>) => ({ keyName: "guestRegistrationFields", value: JSON.stringify(modes) });
    await register([enabled], { members: [{ firstName: "Pat", lastName: "Visitor" }], comments: "Hi" });
    assert.equal(registerGuestHousehold.mock.calls[0].arguments[1].comments, undefined);
    await register([enabled, fields({ comments: "optional" })], { members: [{ firstName: "Pat", lastName: "Visitor" }], comments: "  Loved the picnic  " });
    assert.equal(registerGuestHousehold.mock.calls[1].arguments[1].comments, "Loved the picnic");
    await register([enabled, fields({ comments: "optional" })], { members: [{ firstName: "Pat", lastName: "Visitor" }], comments: "x".repeat(1200) });
    assert.equal(registerGuestHousehold.mock.calls[2].arguments[1].comments?.length, 1000);
    const r = await register([enabled, fields({ comments: "required" })], { members: [{ firstName: "Pat", lastName: "Visitor" }] });
    assert.equal(r.status, 400);
  });
});

describe("PersonController.guestRegisterOptions", () => {
  beforeEach(() => {
    bindChurch.mock.mockImplementation(() => ({ churchId: null, mismatch: false }));
    rateLimitAllow.mock.mockImplementation(() => true);
  });

  it("returns the defaults when the church has not set a checklist", async () => {
    const { controller } = personController({ settings: [{ keyName: "enableQRGuestRegistration", value: "true" }] });
    const result = await controller.guestRegisterOptions(makeReq({ query: { churchId: "c1" }, headers: {} }), res);
    assert.deepEqual(result, { title: "off", email: "optional", phone: "optional", householdRole: "optional", address: "off", birthDate: "off", gender: "off", maritalStatus: "off", grade: "off", comments: "off", photo: "off" });
  });

  it("returns the saved checklist and ignores unknown modes", async () => {
    const settings = [{ keyName: "enableQRGuestRegistration", value: "true" }, { keyName: "guestRegistrationFields", value: JSON.stringify({ address: "required", grade: "optional", gender: "bogus" }) }];
    const { controller } = personController({ settings });
    const result = await controller.guestRegisterOptions(makeReq({ query: { churchId: "c1" }, headers: {} }), res);
    assertObjectContains(result, { address: "required", grade: "optional", gender: "off" });
  });

  it("rejects when guest registration is not enabled", async () => {
    const { controller } = personController({ settings: [] });
    const result = (await controller.guestRegisterOptions(makeReq({ query: { churchId: "c1" }, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
  });
});

describe("PersonController.loadOrCreate", () => {
  beforeEach(() => {
    bindChurch.mock.mockImplementation(() => ({ churchId: null, mismatch: false }));
    rateLimitAllow.mock.mockImplementation(() => true);
    getPerson.mock.resetCalls();
    getPerson.mock.mockImplementation(async () => ({ id: "p1", name: { first: "Pat", last: "Guest" }, contactInfo: { email: "secret@x.com", mobilePhone: "555" } }));
  });

  it("rejects a missing churchId", async () => {
    const { controller } = personController();
    const result = (await controller.loadOrCreate(makeReq({ body: { email: "a@b.com", firstName: "A", lastName: "B" }, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(getPerson.mock.callCount(), 0);
  });

  it("rejects an archived church on the anon path", async () => {
    const { controller } = personController({ church: { id: "c1", archivedDate: new Date() } });
    const result = (await controller.loadOrCreate(makeReq({ body: loadBody, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(getPerson.mock.callCount(), 0);
  });

  it("rate-limits the anon path", async () => {
    const { controller } = personController();
    rateLimitAllow.mock.mockImplementation(() => false);
    const result = (await controller.loadOrCreate(makeReq({ body: loadBody, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 429);
    assert.equal(getPerson.mock.callCount(), 0);
  });

  it("does not restore and does not return contactInfo", async () => {
    const { controller } = personController();
    const result = (await controller.loadOrCreate(makeReq({ body: loadBody, headers: {} }), res)) as Person;
    assertCalledWith(getPerson, "c1", "pat@example.com", "Pat", "Guest", false, false);
    assert.equal(result.contactInfo, undefined);
    assert.deepEqual(result, { id: "p1", name: { first: "Pat", last: "Guest", display: "Pat Guest" } });
  });

  it("echoes the submitted name, not an existing member's stored name", async () => {
    getPerson.mock.mockImplementationOnce(async () => ({ id: "p9", name: { first: "Real", last: "Member", display: "Real Member" } }));
    const { controller } = personController();
    const result = await controller.loadOrCreate(makeReq({ body: loadBody, headers: {} }), res);
    assert.deepEqual(result, { id: "p9", name: { first: "Pat", last: "Guest", display: "Pat Guest" } });
  });

  it("uses the JWT/site church and skips the anon church lookup", async () => {
    bindChurch.mock.mockImplementation(() => ({ churchId: "c1", mismatch: false }));
    const { controller, repos } = personController();
    await controller.loadOrCreate(makeReq({ body: loadBody, headers: {} }), res);
    assert.equal(repos.church.loadById.mock.callCount(), 0);
    assertCalledWith(getPerson, "c1", "pat@example.com", "Pat", "Guest", false, false);
  });

  it("rejects a claimed churchId that does not match the signed context", async () => {
    bindChurch.mock.mockImplementation(() => ({ churchId: null, mismatch: true }));
    const { controller } = personController();
    const result = (await controller.loadOrCreate(makeReq({ body: loadBody, headers: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(getPerson.mock.callCount(), 0);
  });
});

describe("PersonController.publicEmail", () => {
  beforeEach(() => {
    // jest's mockReset(): a fresh mock with no implementation.
    sendTransactional = mock.fn((..._args: unknown[]): unknown => undefined);
    throttleAllow.mock.resetCalls();
    throttleAllow.mock.mockImplementation(async () => true);
    throttleRecord.mock.resetCalls();
    rateLimitAllow.mock.mockImplementation(() => true);
  });

  const emailReq = (body: Record<string, unknown> = {}) => makeReq({ body: { churchId: "c1", personId: "leader1", subject: "Hi", body: "Hello<br />there", appName: "B1", ...body }, headers: {} });

  it("rejects a missing churchId or personId (400, no send)", async () => {
    const { controller } = personController({ isPublicGroupLeader: true, person: { email: "a@x.com" } });
    const result = (await controller.publicEmail(emailReq({ churchId: "", personId: "leader1" }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(sendTransactional.mock.callCount(), 0);
  });

  it("rejects a non-leader personId (401, no send)", async () => {
    const { controller, repos } = personController({ isPublicGroupLeader: false, person: { email: "member@x.com" } });
    const result = (await controller.publicEmail(emailReq({ personId: "member9" }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assertCalledWith(repos.groupMember.isPublicGroupLeader, "c1", "member9", undefined);
    assert.equal(repos.person.load.mock.callCount(), 0);
    assert.equal(sendTransactional.mock.callCount(), 0);
  });

  it("scopes the leader check to the group named in the body", async () => {
    const { controller, repos } = personController({ isPublicGroupLeader: true, person: { email: "leader@x.com" } });
    await controller.publicEmail(emailReq({ groupId: "g1" }), res);
    assertCalledWith(repos.groupMember.isPublicGroupLeader, "c1", "leader1", "g1");
  });

  it("rejects a leader of some other group when a groupId is supplied (401, no send)", async () => {
    const { controller, repos } = personController({ isPublicGroupLeader: false, person: { email: "leader@x.com" } });
    const result = (await controller.publicEmail(emailReq({ groupId: "g2" }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assertCalledWith(repos.groupMember.isPublicGroupLeader, "c1", "leader1", "g2");
    assert.equal(sendTransactional.mock.callCount(), 0);
  });

  it("rejects when the per-IP burst guard is exhausted (429, no send)", async () => {
    rateLimitAllow.mock.mockImplementation(() => false);
    const { controller, repos } = personController({ isPublicGroupLeader: true, person: { email: "a@x.com" } });
    const result = (await controller.publicEmail(emailReq(), res)) as JsonOut;
    assert.equal(result.status, 429);
    assert.equal(repos.groupMember.isPublicGroupLeader.mock.callCount(), 0);
    assert.equal(sendTransactional.mock.callCount(), 0);
  });

  it("rejects when the durable per-target throttle is exhausted (429, no send)", async () => {
    throttleAllow.mock.mockImplementation(async () => false);
    const { controller, repos } = personController({ isPublicGroupLeader: true, person: { email: "a@x.com" } });
    const result = (await controller.publicEmail(emailReq(), res)) as JsonOut;
    assert.equal(result.status, 429);
    assertCalledWith(throttleAllow, repos, "c1", "leader1");
    assert.equal(repos.person.load.mock.callCount(), 0);
    assert.equal(sendTransactional.mock.callCount(), 0);
  });

  it("returns the same error for a public leader with no email as for a non-leader (no oracle)", async () => {
    const noEmail = personController({ isPublicGroupLeader: true, person: { id: "leader1" } });
    const notLeader = personController({ isPublicGroupLeader: false, person: { email: "member@x.com" } });
    const noEmailResult = (await noEmail.controller.publicEmail(emailReq(), res)) as JsonOut;
    const notLeaderResult = (await notLeader.controller.publicEmail(emailReq(), res)) as JsonOut;
    assert.equal(noEmailResult.status, 401);
    assert.deepEqual(noEmailResult, notLeaderResult);
    assert.equal(sendTransactional.mock.callCount(), 0);
  });

  it("sends and records the send when the person is a public group leader", async () => {
    const { controller, repos } = personController({ isPublicGroupLeader: true, person: { email: "leader@x.com" } });
    const result = await controller.publicEmail(emailReq({ subject: "Contact Request For Youth", body: "First Name: Pat<br />Message: hi" }), res);
    assert.deepEqual(result, { success: true });
    assertCalledWith(repos.groupMember.isPublicGroupLeader, "c1", "leader1", undefined);
    assertCalledWith(throttleRecord, repos, "c1", "leader1", "1.2.3.4");
    assertCalledWith(sendTransactional, "support@test", "leader@x.com", "B1", null, "Contact Request For Youth", "First Name: Pat<br />Message: hi");
  });

  it("escapes attacker-supplied html but keeps the form's line breaks", async () => {
    const { controller } = personController({ isPublicGroupLeader: true, person: { email: "leader@x.com" } });
    await controller.publicEmail(emailReq({ subject: "<b>x</b>", body: "a<br />b<script>alert(1)</script>" }), res);
    assertCalledWith(sendTransactional, "support@test", "leader@x.com", "B1", null, "&lt;b&gt;x&lt;/b&gt;", "a<br />b&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

// Contact visibility levels: everyone > members > groups > leaders > staff (ChurchAppsSupport#1058).
interface VisOpts {
  settings?: SettingRow[];
  prefs?: Record<string, string>[];
  groupRows?: Record<string, string>[];
  groupIds?: string[];
  leaderGroupIds?: string[];
}

describe("PersonController contact visibility levels", () => {
  const target = { id: "p2", name: { display: "Donald Clark" }, membershipStatus: "Member", contactInfo: { email: "donald@x.org", mobilePhone: "555", homePhone: "556", workPhone: "557", address1: "1 Main", city: "Springfield", state: "IL", zip: "62701" } };
  const sharedGroup = [{ churchId: "c1", personId: "p2", groupId: "g1" }];

  function visController(opts: VisOpts) {
    const { controller, repos } = personController({ personId: "p1", access: [], membershipStatus: "Member", person: { ...target, contactInfo: { ...target.contactInfo } }, settings: opts.settings ?? [] });
    repos.visibilityPreference = { loadForPerson: mock.fn(async (): Promise<unknown> => null), loadForPeople: mock.fn(async () => opts.prefs ?? []) };
    repos.groupMember.loadForPeople = mock.fn(async () => opts.groupRows ?? []);
    repos.person.loadMembersByVisibility = mock.fn(async () => [{ ...target, contactInfo: { ...target.contactInfo } }]);
    wireActions(controller, { churchId: "c1", id: "u1", personId: "p1", membershipStatus: "Member", groupIds: opts.groupIds ?? [], leaderGroupIds: opts.leaderGroupIds ?? [], checkAccess: () => false });
    return { controller, repos };
  }

  it("'leaders' church default: a leader of a shared group sees email/phone/address", async () => {
    const settings = [{ keyName: "emailVisibility", value: "leaders" }, { keyName: "phoneVisibility", value: "leaders" }, { keyName: "addressVisibility", value: "leaders" }];
    const { controller } = visController({ settings, groupRows: sharedGroup, groupIds: ["g1"], leaderGroupIds: ["g1"] });
    const result = (await controller.get("p2", req, res)) as Person;
    assert.equal(result.contactInfo.email, "donald@x.org");
    assert.equal(result.contactInfo.mobilePhone, "555");
    assert.equal(result.contactInfo.address1, "1 Main");
  });

  it("'leaders' church default: a plain group-mate sees none of it", async () => {
    const settings = [{ keyName: "emailVisibility", value: "leaders" }, { keyName: "phoneVisibility", value: "leaders" }, { keyName: "addressVisibility", value: "leaders" }];
    const { controller } = visController({ settings, groupRows: sharedGroup, groupIds: ["g1"] });
    const result = (await controller.get("p2", req, res)) as Person;
    assert.equal(result.contactInfo.email, undefined);
    assert.equal(result.contactInfo.mobilePhone, undefined);
    assert.equal(result.contactInfo.homePhone, undefined);
    assert.equal(result.contactInfo.address1, undefined);
  });

  it("'staff' person preference: even a group leader sees nothing", async () => {
    const prefs = [{ personId: "p2", address: "staff", phoneNumber: "staff", email: "staff" }];
    const { controller } = visController({ prefs, groupRows: sharedGroup, groupIds: ["g1"], leaderGroupIds: ["g1"] });
    const result = (await controller.get("p2", req, res)) as Person;
    assert.equal(result.contactInfo.email, undefined);
    assert.equal(result.contactInfo.mobilePhone, undefined);
    assert.equal(result.contactInfo.address1, undefined);
  });

  it("staff with people.view bypass every level", async () => {
    const { controller, repos } = personController({ personId: "p1", access: ["peopleView"], person: { ...target, contactInfo: { ...target.contactInfo } }, settings: [{ keyName: "emailVisibility", value: "staff" }] });
    repos.visibilityPreference = { loadForPerson: mock.fn(async (): Promise<unknown> => null), loadForPeople: mock.fn(async () => [{ personId: "p2", email: "staff" }]) };
    const result = (await controller.get("p2", req, res)) as Person;
    assert.equal(result.contactInfo.email, "donald@x.org");
  });

  it("the directory list (GET /people) redacts with the same rules", async () => {
    const settings = [{ keyName: "emailVisibility", value: "leaders" }, { keyName: "phoneVisibility", value: "staff" }, { keyName: "addressVisibility", value: "everyone" }];
    const { controller } = visController({ settings, groupRows: sharedGroup, groupIds: ["g1"] });
    const result = (await controller.getAll(makeReq({ query: {} }), res)) as Person[];
    assert.equal(result.length, 1);
    assert.equal(result[0].name.display, "Donald Clark");
    assert.equal(result[0].contactInfo.email, undefined);
    assert.equal(result[0].contactInfo.mobilePhone, undefined);
    assert.equal(result[0].contactInfo.address1, "1 Main");
  });
});

describe("PersonController.duplicates", () => {
  it("blocks a caller without people.view or member status (401)", async () => {
    const { controller, repos } = personController({ access: [], membershipStatus: "Guest" });
    const result = (await controller.duplicates(makeReq({ body: { email: "a@b.com" } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.findPossibleDuplicates.mock.callCount(), 0);
  });

  it("passes email/phone/name/birthDate through and returns matches", async () => {
    const match = { id: "p2", name: { display: "Donald Clark" } };
    const { controller, repos } = personController({ access: ["peopleView"], duplicates: [match] });
    const result = (await controller.duplicates(makeReq({ body: { email: "donald@x.org", phone: "555-1212", firstName: "Donald", lastName: "Clark", birthDate: "1980-01-01" } }), res)) as Person[];
    assertCalledWith(repos.person.findPossibleDuplicates, "c1", { email: "donald@x.org", phone: "555-1212", firstName: "Donald", lastName: "Clark", birthDate: new Date("1980-01-01") });
    assert.deepEqual(result, [match]);
  });

  it("returns [] when the repo finds no matches", async () => {
    const { controller } = personController({ access: ["peopleView"], duplicates: [] });
    const result = (await controller.duplicates(makeReq({ body: { email: "nobody@x.org" } }), res)) as Person[];
    assert.deepEqual(result, []);
  });
});

describe("PersonController.getPossibleDuplicates", () => {
  it("requires people.edit (401 for view-only)", async () => {
    const { controller, repos } = personController({ access: ["peopleView"] });
    const result = (await controller.getPossibleDuplicates(req, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.findPossibleDuplicatePairs.mock.callCount(), 0);
  });

  it("returns pairs with both people, sorted by the first person's name, dropping pairs with a missing person", async () => {
    const rows = [
      { id: "a", name: { first: "Zed", last: "Young" } },
      { id: "b", name: { first: "Zed", last: "Young" } },
      { id: "c", name: { first: "Ann", last: "Adams" } },
      { id: "d", name: { first: "Ann", last: "Adams" } }
    ];
    const duplicatePairs = [
      { personId1: "a", personId2: "b", matchedOn: ["email"] },
      { personId1: "c", personId2: "d", matchedOn: ["phone", "nameBirthDate"] },
      { personId1: "c", personId2: "gone", matchedOn: ["email"] }
    ];
    const { controller, repos } = personController({ access: ["peopleEdit"], duplicatePairs, rowsByIds: rows });
    const result = await controller.getPossibleDuplicates(req, res);
    assertCalledWith(repos.person.findPossibleDuplicatePairs, "c1");
    assertCalledWith(repos.person.loadByIds, "c1", ["a", "b", "c", "d", "gone"]);
    assert.deepEqual(result, [
      { person1: rows[2], person2: rows[3], matchedOn: ["phone", "nameBirthDate"] },
      { person1: rows[0], person2: rows[1], matchedOn: ["email"] }
    ]);
  });
});

// The directory gate must honour the church's directoryVisibility tier, not a hardcoded
// Member/Staff check (ChurchAppsSupport#1089).
describe("PersonController directory visibility gate", () => {
  function dirController(opts: { directoryVisibility?: string; membershipStatus?: string }) {
    const settings = opts.directoryVisibility ? [{ keyName: "directoryVisibility", value: opts.directoryVisibility }] : [];
    const { controller, repos } = personController({ personId: "p1", access: [], membershipStatus: opts.membershipStatus, settings });
    repos.person.loadAlphabetical = mock.fn(async () => [{ id: "p2", name: { display: "Donald Clark" }, membershipStatus: "Member" }]);
    repos.person.loadMembersByVisibility = mock.fn(async () => [{ id: "p2", name: { display: "Donald Clark" }, membershipStatus: "Member" }]);
    repos.person.convertAllToBasicModel = mock.fn((_c: string, rows: PersonRow[]) => rows);
    return { controller, repos };
  }

  it("lets a Regular Attendee load the directory list when the church allows Regular Attendees", async () => {
    const { controller, repos } = dirController({ membershipStatus: "Regular Attendee", directoryVisibility: "Regular Attendees" });
    const result = (await controller.getList(makeReq({ query: {} }), res)) as JsonOut;
    assert.notEqual(result.status, 401);
    assert.ok(repos.person.loadAlphabetical.mock.callCount() > 0);
  });

  it("lets a Visitor load the directory list when the church allows Everyone", async () => {
    const { controller, repos } = dirController({ membershipStatus: "Visitor", directoryVisibility: "Everyone" });
    const result = (await controller.getList(makeReq({ query: {} }), res)) as JsonOut;
    assert.notEqual(result.status, 401);
    assert.ok(repos.person.loadAlphabetical.mock.callCount() > 0);
  });

  it("lets a Regular Attendee load GET /people/directory/all when the church allows Regular Attendees", async () => {
    const { controller, repos } = dirController({ membershipStatus: "Regular Attendee", directoryVisibility: "Regular Attendees" });
    const result = (await controller.getDirectoryPeople("all", makeReq({ query: {} }), res)) as JsonOut;
    assert.notEqual(result.status, 401);
    assertCalledWith(repos.person.loadMembersByVisibility, "c1", "Regular Attendees", { custom: [], hidden: [] });
  });

  it("still blocks a Regular Attendee when the church is set to Members", async () => {
    const { controller, repos } = dirController({ membershipStatus: "Regular Attendee", directoryVisibility: "Members" });
    const result = (await controller.getList(makeReq({ query: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadAlphabetical.mock.callCount(), 0);
  });

  it("still blocks a Visitor when the church has no directoryVisibility setting (defaults to Members)", async () => {
    const { controller, repos } = dirController({ membershipStatus: "Visitor" });
    const result = (await controller.getList(makeReq({ query: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadAlphabetical.mock.callCount(), 0);
  });

  it("blocks a Staff-status person without People View when the church is set to Admins Only (#1316)", async () => {
    const { controller, repos } = dirController({ membershipStatus: "Staff", directoryVisibility: "Staff" });
    const result = (await controller.getList(makeReq({ query: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadAlphabetical.mock.callCount(), 0);
  });

  it("still blocks a Member when the church is set to Staff only", async () => {
    const { controller, repos } = dirController({ membershipStatus: "Member", directoryVisibility: "Staff" });
    const result = (await controller.getList(makeReq({ query: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadAlphabetical.mock.callCount(), 0);
  });
});

// Church-defined membership statuses behave like the built-in they are based on (#1745).
describe("PersonController church membership statuses", () => {
  const statuses = { keyName: "membershipStatuses", value: JSON.stringify({ custom: [{ name: "Deacon", base: "Member" }, { name: "Op Shop Volunteer", base: "Guest" }] }) };

  it("lists a status based on Member in the directory and leaves out one based on Guest", async () => {
    const { controller, repos } = personController({ personId: "p1", access: [], membershipStatus: "Member", settings: [{ keyName: "directoryVisibility", value: "Members" }, statuses] });
    repos.person.loadMembersByVisibility = mock.fn(async () => [
      { id: "p2", name: { display: "Donald Clark" }, membershipStatus: "Deacon" },
      { id: "p3", name: { display: "Op Shop Helper" }, membershipStatus: "Op Shop Volunteer" }
    ]);
    const result = (await controller.getAll(makeReq({ query: {} }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p2"]);
    const config = repos.person.loadMembersByVisibility.mock.calls[0].arguments[2] as { custom: { name: string }[] };
    assert.deepEqual(config.custom.map((c) => c.name), ["Deacon", "Op Shop Volunteer"]);
  });

  it("renames a church status on every person who has it", async () => {
    const { controller, repos } = personController({ access: ["settingsEdit", "peopleEdit"] });
    repos.person.renameMembershipStatus = mock.fn(async () => 4);
    const result = (await controller.renameMembershipStatus(makeReq({ body: { from: "Op Shop", to: " Op Shop Volunteer " } }), res)) as JsonOut;
    assertCalledWith(repos.person.renameMembershipStatus, "c1", "Op Shop", "Op Shop Volunteer");
    assert.deepEqual(result, { obj: { success: true, count: 4 }, status: undefined });
  });

  it("refuses to rename a built-in, to a built-in, or without both permissions", async () => {
    const both = personController({ access: ["settingsEdit", "peopleEdit"] });
    both.repos.person.renameMembershipStatus = mock.fn(async () => 0);
    assert.equal(((await both.controller.renameMembershipStatus(makeReq({ body: { from: "Member", to: "Partner" } }), res)) as JsonOut).status, 400);
    assert.equal(((await both.controller.renameMembershipStatus(makeReq({ body: { from: "Partner", to: "staff" } }), res)) as JsonOut).status, 400);
    assert.equal(((await both.controller.renameMembershipStatus(makeReq({ body: { from: "Partner", to: "x".repeat(31) } }), res)) as JsonOut).status, 400);
    assert.equal(both.repos.person.renameMembershipStatus.mock.callCount(), 0);
    const settingsOnly = personController({ access: ["settingsEdit"] });
    assert.equal(((await settingsOnly.controller.renameMembershipStatus(makeReq({ body: { from: "A", to: "B" } }), res)) as JsonOut).status, 401);
  });
});

const nameRows = [
  { id: "p1", displayName: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", photo: "a.png", birthDate: "1815-12-10", anniversary: "1835-01-01", contactInfo: { email: "ada@x.org", mobilePhone: "555" }, membershipStatus: "Visitor" },
  { id: "p2", displayName: "Ben Clark", firstName: "Ben", lastName: "Clark", photo: "b.png", birthDate: "1980-02-02", contactInfo: { email: "ben@x.org" }, membershipStatus: "Member" }
];

describe("PersonController names lookup", () => {
  it("returns name and photo for every supplied id in one call when the caller has any church permission", async () => {
    const { controller, repos } = personController({ permissions: ["GivingApi_Donations__Edit"], rowsByIds: nameRows });
    const result = (await controller.postNames(makeReq({ body: { peopleIds: ["p1", " p1 ", "p2"] } }), res)) as Person[];
    assert.equal(repos.person.loadByIds.mock.callCount(), 1);
    assertCalledWith(repos.person.loadByIds, "c1", ["p1", "p2"]);
    assert.deepEqual(result, [
      { id: "p1", name: { display: "Ada Lovelace", first: "Ada", last: "Lovelace" }, photo: "a.png" },
      { id: "p2", name: { display: "Ben Clark", first: "Ben", last: "Clark" }, photo: "b.png" }
    ]);
    assert.doesNotMatch(JSON.stringify(result), /email|birthDate|anniversary|membershipStatus|mobilePhone|contactInfo/);
  });

  it("accepts the same id list on the query string", async () => {
    const { controller, repos } = personController({ permissions: ["AttendanceApi_Attendance__View"], rowsByIds: nameRows });
    const result = (await controller.getNames(makeReq({ query: { ids: "p1,p2" } }), res)) as Person[];
    assertCalledWith(repos.person.loadByIds, "c1", ["p1", "p2"]);
    assert.deepEqual(result, [
      { id: "p1", name: { display: "Ada Lovelace", first: "Ada", last: "Lovelace" }, photo: "a.png" },
      { id: "p2", name: { display: "Ben Clark", first: "Ben", last: "Clark" }, photo: "b.png" }
    ]);
  });

  it("returns 401 for a signed-in caller with no permissions and does not load people", async () => {
    const { controller, repos } = personController({ permissions: [], rowsByIds: nameRows });
    const result = (await controller.postNames(makeReq({ body: { peopleIds: ["p1"] } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadByIds.mock.callCount(), 0);
  });

  it("returns 401 when the caller is not signed in", async () => {
    const { controller, repos } = personController({ userId: "", permissions: ["GivingApi_Donations__View"], rowsByIds: nameRows });
    const result = (await controller.postNames(makeReq({ body: { peopleIds: ["p1"] } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadByIds.mock.callCount(), 0);
  });

  it("returns [] for an empty list without querying", async () => {
    const { controller, repos } = personController({ permissions: ["GivingApi_Donations__Edit"] });
    const result = (await controller.postNames(makeReq({ body: { peopleIds: [] } }), res)) as Person[];
    assert.deepEqual(result, []);
    assert.equal(repos.person.loadByIds.mock.callCount(), 0);
  });
});

describe("PersonController names-only search (View People Names Only)", () => {
  const searchRows = [{ id: "p2", displayName: "Donald Clark", photo: "d.png", membershipStatus: "Visitor", birthDate: "1970-01-01", householdId: "h2", contactInfo: { email: "donald@x.org", mobilePhone: "555" } }];
  function searchController(access: string[]) {
    const { controller, repos } = personController({ access, membershipStatus: "Guest" });
    repos.person.search = mock.fn(async () => searchRows);
    repos.person.searchEmail = mock.fn(async () => searchRows);
    repos.person.convertAllToBasicModel = mock.fn((_c: string, rows: PersonRow[]) => rows.map((r) => ({ id: r.id, name: { display: r.displayName }, contactInfo: {}, photo: r.photo, membershipStatus: r.membershipStatus })));
    repos.person.convertAllToModelWithPermissions = mock.fn((_c: string, rows: PersonRow[]) => rows);
    return { controller, repos };
  }

  it("GET /search returns only id, name, photo and status for a View Names role, with opted-out people filtered", async () => {
    const { controller, repos } = searchController(["peopleViewNames"]);
    const result = (await controller.search(makeReq({ query: { term: "Donald" } }), res)) as Person[];
    assertCalledWith(repos.person.search, "c1", "Donald", true);
    assert.deepEqual(result, [{ id: "p2", name: { display: "Donald Clark" }, contactInfo: {}, photo: "d.png", membershipStatus: "Visitor" }]);
    assert.doesNotMatch(JSON.stringify(result), /donald@x.org|birthDate|householdId|mobilePhone/);
    assert.equal(repos.person.convertAllToModelWithPermissions.mock.callCount(), 0);
  });

  it("POST /search returns the same names-only result for a View Names role", async () => {
    const { controller, repos } = searchController(["peopleViewNames"]);
    const result = (await controller.searchPost(makeReq({ body: { term: "Donald" } }), res)) as Person[];
    assertCalledWith(repos.person.search, "c1", "Donald", true);
    assert.deepEqual(result, [{ id: "p2", name: { display: "Donald Clark" }, contactInfo: {}, photo: "d.png", membershipStatus: "Visitor" }]);
  });

  it("does not allow email lookups with View Names only", async () => {
    const { controller, repos } = searchController(["peopleViewNames"]);
    const result = (await controller.searchPost(makeReq({ body: { email: "donald@x.org" } }), res)) as Person[];
    assert.deepEqual(result, []);
    assert.equal(repos.person.searchEmail.mock.callCount(), 0);
  });

  it("returns 401 from both search endpoints with neither View People nor View Names", async () => {
    const { controller, repos } = searchController([]);
    const getResult = (await controller.search(makeReq({ query: { term: "Donald" } }), res)) as JsonOut;
    const postResult = (await controller.searchPost(makeReq({ body: { term: "Donald" } }), res)) as JsonOut;
    assert.equal(getResult.status, 401);
    assert.equal(postResult.status, 401);
    assert.equal(repos.person.search.mock.callCount(), 0);
  });

  it("returns a visitor for a Member with View Names, because directory access would hide them", async () => {
    const { controller, repos } = personController({ access: ["peopleViewNames"], membershipStatus: "Member" });
    repos.person.search = mock.fn(async () => searchRows);
    repos.person.convertAllToBasicModel = mock.fn((_c: string, rows: PersonRow[]) => rows.map((r) => ({ id: r.id, name: { display: r.displayName }, contactInfo: {}, photo: r.photo, membershipStatus: r.membershipStatus })));
    repos.person.convertAllToModelWithPermissions = mock.fn((_c: string, rows: PersonRow[]) => rows);
    const result = (await controller.searchPost(makeReq({ body: { term: "Donald" } }), res)) as Person[];
    assert.ok(repos.person.convertAllToBasicModel.mock.callCount() > 0);
    assert.equal(repos.person.convertAllToModelWithPermissions.mock.callCount(), 0);
    assert.deepEqual(result, [{ id: "p2", name: { display: "Donald Clark" }, contactInfo: {}, photo: "d.png", membershipStatus: "Visitor" }]);
  });

  it("keeps the full View People result unchanged", async () => {
    const { controller, repos } = searchController(["peopleView"]);
    const result = (await controller.searchPost(makeReq({ body: { term: "Donald" } }), res)) as Person[];
    assert.ok(repos.person.convertAllToModelWithPermissions.mock.callCount() > 0);
    assert.equal(repos.person.convertAllToBasicModel.mock.callCount(), 0);
    assert.equal(result[0].contactInfo.email, "donald@x.org");
  });

  it("GET /recent returns the names-only recent list for a View Names role", async () => {
    const { controller, repos } = searchController(["peopleViewNames"]);
    repos.person.loadRecent = mock.fn(async () => searchRows);
    const result = (await controller.getRecent(makeReq({ query: {} }), res)) as Person[];
    assertCalledWith(repos.person.loadRecent, "c1", true);
    assert.deepEqual(result, [{ id: "p2", name: { display: "Donald Clark" }, contactInfo: {}, photo: "d.png", membershipStatus: "Visitor" }]);
    assert.equal(repos.person.convertAllToModelWithPermissions.mock.callCount(), 0);
  });

  it("GET /recent returns 401 with neither View People nor View Names", async () => {
    const { controller, repos } = searchController([]);
    repos.person.loadRecent = mock.fn(async () => searchRows);
    const result = (await controller.getRecent(makeReq({ query: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadRecent.mock.callCount(), 0);
  });
});

describe("PersonController /ids names-only (issue 1308)", () => {
  const rows = [
    { id: "visitor", displayName: "Zacchaeus Attendance", photo: "z.png", membershipStatus: "Visitor", optedOut: false, contactInfo: { email: "z@x.org" }, birthDate: "1990-01-01" },
    { id: "hidden", displayName: "Opted Out", photo: "o.png", membershipStatus: "Member", optedOut: true, contactInfo: { email: "o@x.org" } }
  ];

  function idsController(access: string[], membershipStatus = "Member") {
    const { controller, repos } = personController({ access, membershipStatus, rowsByIds: rows, personId: "me" });
    repos.person.convertAllToBasicModel = mock.fn((_c: string, list: PersonRow[]) => list.map((r) => ({ id: r.id, name: { display: r.displayName }, photo: r.photo })));
    repos.person.convertAllToModelWithPermissions = mock.fn((_c: string, list: PersonRow[]) => list);
    return { controller, repos };
  }

  it("returns id, name and photo for View Names, keeps visitors, and drops opted-out people", async () => {
    const { controller, repos } = idsController(["peopleViewNames"], "Member");
    const result = (await controller.getMultiple(makeReq({ query: { ids: "visitor,hidden" } }), res)) as Person[];
    const passed = repos.person.convertAllToBasicModel.mock.calls[0].arguments[1] as PersonRow[];
    assert.deepEqual(passed.map((p) => p.id), ["visitor"]);
    assert.equal(repos.person.convertAllToModelWithPermissions.mock.callCount(), 0);
    assert.deepEqual(result, [{ id: "visitor", name: { display: "Zacchaeus Attendance" }, photo: "z.png" }]);
    assert.doesNotMatch(JSON.stringify(result), /email|birthDate|contactInfo|z@x.org/);
  });

  it("returns 401 with neither View People, View Names, nor directory access and does not load people", async () => {
    const { controller, repos } = idsController([], "Guest");
    const result = (await controller.getMultiple(makeReq({ query: { ids: "visitor" } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.person.loadByIds.mock.callCount(), 0);
  });

  it("keeps the full model for View People", async () => {
    const { controller, repos } = idsController(["peopleView"], "Guest");
    const result = (await controller.getMultiple(makeReq({ query: { ids: "visitor,hidden" } }), res)) as Person[];
    assert.ok(repos.person.convertAllToModelWithPermissions.mock.callCount() > 0);
    assert.equal(repos.person.convertAllToBasicModel.mock.callCount(), 0);
    assert.equal(result[0].contactInfo.email, "z@x.org");
  });
});

// ChurchAppsSupport#1448: with no Directory Approval Group a member's Add Family Member saves straight to their household.
describe("PersonController.addFamilyMember", () => {
  const body = { first: "Sam", last: "Clark", prefix: "Mr", mobilePhone: "555-0102", householdRole: "Child" };

  it("creates the person in the caller's household with the role, title and phone", async () => {
    const { controller, repos } = personController({ access: ["peopleEditSelf"], person: { id: "p1", householdId: "h9", name: { last: "Clark" } }, settings: [] });
    const result = (await controller.addFamilyMember(makeReq({ body }), res)) as Person;
    assert.equal(repos.person.save.mock.callCount(), 1);
    // toMatchObject is recursive: name and contactInfo are matched as subsets too.
    const saved = repos.person.save.mock.calls[0].arguments[0] as Person;
    assertObjectContains(saved, { churchId: "c1", householdId: "h9", householdRole: "Child" });
    assertObjectContains(saved.name, { first: "Sam", last: "Clark", prefix: "Mr" });
    assertObjectContains(saved.contactInfo, { mobilePhone: "555-0102" });
    assert.equal(result.id, "genP");
  });

  it("falls back to Other and the caller's last name", async () => {
    const { controller, repos } = personController({ access: ["peopleEditSelf"], person: { id: "p1", householdId: "h9", name: { last: "Clark" } }, settings: [] });
    await controller.addFamilyMember(makeReq({ body: { first: "Sam", householdRole: "Boss" } }), res);
    const saved = repos.person.save.mock.calls[0].arguments[0] as Person;
    assertObjectContains(saved, { householdRole: "Other" });
    assertObjectContains(saved.name, { first: "Sam", last: "Clark" });
  });

  it("only lets a household adult add another adult", async () => {
    for (const [caller, expected] of [["Head", "Spouse"], ["Spouse", "Spouse"], ["Child", "Other"], ["Other", "Other"]]) {
      const { controller, repos } = personController({ access: ["peopleEditSelf"], person: { id: "p1", householdId: "h9", householdRole: caller, name: { last: "Clark" } }, settings: [] });
      await controller.addFamilyMember(makeReq({ body: { first: "Sam", householdRole: "Spouse" } }), res);
      assert.equal((repos.person.save.mock.calls[0].arguments[0] as Person).householdRole, expected);
    }
  });

  it("refuses when the church reviews directory changes", async () => {
    const { controller, repos } = personController({ access: ["peopleEditSelf"], person: { id: "p1", householdId: "h9", name: {} }, settings: [{ keyName: "directoryApprovalGroupId", value: "g1" }] });
    const result = (await controller.addFamilyMember(makeReq({ body }), res)) as JsonOut;
    assert.equal(result.status, 403);
    assert.equal(repos.person.save.mock.callCount(), 0);
  });

  it("refuses a caller without editSelf, and a missing first name", async () => {
    const denied = personController({ access: [], person: { id: "p1", householdId: "h9", name: {} }, settings: [] });
    assert.equal(((await denied.controller.addFamilyMember(makeReq({ body }), res)) as JsonOut).status, 401);
    const blank = personController({ access: ["peopleEditSelf"], person: { id: "p1", householdId: "h9", name: {} }, settings: [] });
    assert.equal(((await blank.controller.addFamilyMember(makeReq({ body: { first: " " } }), res)) as JsonOut).status, 400);
    assert.equal(blank.repos.person.save.mock.callCount(), 0);
  });
});

// "Hide me from the member directory" must only hide a person from the directory,
// not from the staff People list or recent-people picker (ChurchAppsSupport#1648).
describe("PersonController opted-out people in staff lists", () => {
  const rows = [
    { id: "p2", name: { display: "Donald Clark" }, membershipStatus: "Member", optedOut: false },
    { id: "p3", name: { display: "Carol Clark" }, membershipStatus: "Member", optedOut: true }
  ];
  const visible = (filterOptedOut: boolean) => rows.filter((r) => !filterOptedOut || !r.optedOut);
  function listController(access: string[], membershipStatus = "Guest") {
    const settings = [{ keyName: "directoryVisibility", value: "Members" }];
    const { controller, repos } = personController({ access, membershipStatus, settings });
    repos.person.loadAlphabetical = mock.fn(async (_c: string, _size: number, filterOptedOut: boolean) => visible(filterOptedOut));
    repos.person.loadRecent = mock.fn(async (_c: string, filterOptedOut: boolean) => visible(filterOptedOut));
    repos.person.search = mock.fn(async (_c: string, _t: string, filterOptedOut: boolean) => visible(filterOptedOut));
    return { controller, repos };
  }

  it("GET /list includes an opted-out person for a View People caller who is not a server admin", async () => {
    const { controller } = listController(["peopleView"]);
    const result = (await controller.getList(makeReq({ query: {} }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p2", "p3"]);
  });

  it("GET /list passes activeOnly to the repo when the caller asks for active people only (#1742)", async () => {
    const { controller, repos } = listController(["peopleView"]);
    await controller.getList(makeReq({ query: { activeOnly: "1" } }), res);
    assert.equal(repos.person.loadAlphabetical.mock.calls[0].arguments[3], true);
  });

  it("GET /list accepts activeOnly=true (#1742)", async () => {
    const { controller, repos } = listController(["peopleView"]);
    await controller.getList(makeReq({ query: { activeOnly: "true" } }), res);
    assert.equal(repos.person.loadAlphabetical.mock.calls[0].arguments[3], true);
  });

  it("GET /list leaves activeOnly off by default (#1742)", async () => {
    const { controller, repos } = listController(["peopleView"]);
    await controller.getList(makeReq({ query: {} }), res);
    assert.ok(!repos.person.loadAlphabetical.mock.calls[0].arguments[3]);
  });

  it("GET /recent includes an opted-out person for a View People caller who is not a server admin", async () => {
    const { controller } = listController(["peopleView"]);
    const result = (await controller.getRecent(makeReq({ query: {} }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p2", "p3"]);
  });

  it("GET /search includes an opted-out person for a View People caller who is not a server admin", async () => {
    const { controller } = listController(["peopleView"]);
    const result = (await controller.search(makeReq({ query: { term: "Clark" } }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p2", "p3"]);
  });

  it("still hides an opted-out person from a member browsing the directory", async () => {
    const { controller } = listController([], "Member");
    const list = (await controller.getList(makeReq({ query: {} }), res)) as Person[];
    const recent = (await controller.getRecent(makeReq({ query: {} }), res)) as Person[];
    assert.deepEqual(list.map((p) => p.id), ["p2"]);
    assert.deepEqual(recent.map((p) => p.id), ["p2"]);
  });
});

describe("PersonController GET / member directory fields", () => {
  const row = { id: "p2", name: { display: "Donald Clark", first: "Donald", last: "Clark" }, photo: "d.png", membershipStatus: "Member", householdId: "h1", householdRole: "Head", contactInfo: { email: "donald@x.org" }, birthDate: "1980-01-01", anniversary: "2005-06-01", donorNumber: "77", nametagNotes: "Peanuts", grade: "5", school: "Central", importKey: "k1" };
  const load = async (access: string[]) => {
    const { controller, repos } = personController({ access, membershipStatus: "Member", settings: [{ keyName: "directoryVisibility", value: "Members" }] });
    repos.person.loadMembersByVisibility = mock.fn(async () => [{ ...row }]);
    repos.person.loadAll = mock.fn(async () => [{ ...row }]);
    return ((await controller.getAll(makeReq({ query: {} }), res)) as Person[])[0];
  };

  it("gives a member only what the directory uses", async () => {
    const person = await load([]);
    assert.deepEqual(Object.keys(person).sort(), [
      "allowDirectMessages", "contactInfo", "householdId", "householdOrder", "householdRole", "id", "membershipStatus", "name", "photo", "photoUpdated"
    ]);
    assert.equal(person.householdId, "h1");
    assert.equal(person.householdRole, "Head");
    assert.equal(person.contactInfo.email, "donald@x.org");
  });

  it("keeps full records for People View and People Edit", async () => {
    assert.equal((await load(["peopleView"])).donorNumber, "77");
    assert.equal((await load(["peopleEdit"])).donorNumber, "77");
  });

  const family = [
    { ...row, id: "anna", name: { display: "Anna Clark" }, householdRole: "Child", birthDate: "2016-03-01" },
    { ...row, id: "caleb", name: { display: "Caleb Clark" }, householdRole: "Child", birthDate: "2012-03-01" },
    { ...row, id: "hidden", name: { display: "Abel Clark" }, householdRole: "Child", birthDate: "2001-03-01", optedOut: true },
    { ...row, id: "luke", name: { display: "Luke Clark" }, householdRole: "Child", birthDate: "2009-03-01" },
    { ...row, id: "head" }
  ];
  const loadFamily = async (access: string[]) => {
    const { controller, repos } = personController({ access, membershipStatus: "Member", settings: [{ keyName: "directoryVisibility", value: "Members" }] });
    repos.person.loadMembersByVisibility = mock.fn(async () => family.map((p) => ({ ...p })));
    repos.person.loadAll = mock.fn(async () => family.filter((p) => !p.optedOut).map((p) => ({ ...p })));
    return (await controller.getAll(makeReq({ query: {} }), res)) as Person[];
  };
  const orders = (people: Person[]) => Object.fromEntries(people.map((p) => [p.id, p.householdOrder]));

  it("tells a member the family order, oldest child first, without the birth dates (#1893)", async () => {
    const people = await loadFamily([]);
    assert.deepEqual(orders(people), { head: 0, luke: 1, caleb: 2, anna: 3 });
    assert.doesNotMatch(JSON.stringify(people), /birthDate/);
  });

  it("adds the family order to the full record for People View (#1893)", async () => {
    const people = await loadFamily(["peopleView"]);
    assert.deepEqual(orders(people), { head: 0, luke: 1, caleb: 2, anna: 3 });
    assert.equal(people[0].donorNumber, "77");
    assert.equal(people[0].birthDate as unknown, "2016-03-01");
  });
});

describe("PersonController search privacy", () => {
  const member = { access: [] as string[], membershipStatus: "Member" };
  const row = { id: "p2", name: { display: "Ann" }, membershipStatus: "Member", birthDate: "1990-01-01", donorNumber: "7", contactInfo: { mobilePhone: "(555) 123-4567", email: "ann@x.org" } };
  const hidePhoneAndEmail = [{ keyName: "phoneVisibility", value: "staff" }, { keyName: "emailVisibility", value: "staff" }];

  it("gives directory members the directory entry, not the whole record", async () => {
    const { controller, repos } = personController(member);
    repos.person.search = mock.fn(async () => [row]);
    const result = (await controller.search(makeReq({ query: { term: "ann" } }), res)) as Person[];
    assert.equal(result[0].name.display, "Ann");
    assert.equal(result[0].birthDate, undefined);
    assert.equal(result[0].donorNumber, undefined);
  });

  it("does not confirm a phone number or email the person hides", async () => {
    const { controller, repos } = personController({ ...member, settings: hidePhoneAndEmail });
    repos.person.searchPhone = mock.fn(async () => [row]);
    repos.person.searchEmail = mock.fn(async () => [row]);
    assert.deepEqual(await controller.searchPhone(makeReq({ query: { number: "555-123" } }), res), []);
    assert.deepEqual(await controller.search(makeReq({ query: { email: "ann@" } }), res), []);
  });

  it("still finds people by a phone number or email members may see", async () => {
    const { controller, repos } = personController(member);
    repos.person.searchPhone = mock.fn(async () => [row]);
    repos.person.searchEmail = mock.fn(async () => [row]);
    assert.equal(((await controller.searchPhone(makeReq({ query: { number: "555 123" } }), res)) as Person[]).length, 1);
    assert.equal(((await controller.search(makeReq({ query: { email: "Ann@x" } }), res)) as Person[]).length, 1);
  });

  it("timeline gives a signed-in outsider names only", async () => {
    const { controller } = personController({ membershipStatus: "Guest", rowsByIds: [{ id: "p2", displayName: "Ann", donorNumber: "7", householdId: "h1" }] });
    const result = (await controller.timeline(makeReq({ query: { personIds: "p2" } }), res)) as { people: Person[] };
    assert.equal(result.people[0].name.display, "Ann");
    assert.equal(result.people[0].donorNumber, undefined);
    assert.equal(result.people[0].householdId, undefined);
  });
});
