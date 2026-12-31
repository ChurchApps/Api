import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";
import type express from "express";
import type { Church, LoginUserChurch, RegisterChurchRequest, RegistrationRequest, Setting, Site, User } from "../../models/index.js";

const UserHelper = { replaceDomainAdminPermissions: mock.fn(async (..._args: unknown[]) => {}), addAllReportingPermissions: mock.fn() };
const PersonHelper = { claim: mock.fn(async (au: { email?: string } | null) => (au?.email ? { userChurch: { churchId: "c1", personId: "p1" } } : undefined)) };
const ChurchHelper = { selectSubDomain: mock.fn(async () => "newchurch") };
const AuthenticatedUser = { login: mock.fn(async (churches: LoginUserChurch[], user: User, _reuseResolvedStatuses?: boolean) => ({ user, userChurches: churches })) };
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { server: { admin: "serverAdmin" }, settings: { edit: "settingsEdit" } },
    UserHelper,
    PersonHelper,
    Utils: { isEmpty: (v: unknown) => v === undefined || v === null || v === "" },
    ChurchHelper,
    RoleHelper: class { async init() {} },
    Environment: {},
    HubspotHelper: {},
    MauticHelper: {},
    GeoHelper: {}
  }
});
mock.module("../../helpers/HouseholdActorHelper.js", { exports: { HouseholdActorHelper: { loadActFor: async () => [{ id: "kid", name: "Emma" }] } } });
mock.module("../../auth/index.js", { exports: { AuthenticatedUser } });
mock.module("../../models/index.js", { exports: {} });
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../db/index.js", { exports: { getDb: () => undefined } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: (): null => null, getIds: (): string[] => [] } } });

const { ChurchController } = await import("../ChurchController.js");

// Loosely typed node:test mock, the counterpart of Fn.
type Fn = Mock<(...args: unknown[]) => unknown>;

type TestUser = { id: string; email: string; churchId: string; checkAccess: (perm: string) => boolean };
type JsonResult<T = unknown> = { obj: T; status: number };
type LoginResult = { user: User; userChurches: LoginUserChurch[] };
type TestPermission = { contentType?: string; action?: string };
type TestLoginChurch = Omit<Partial<LoginUserChurch>, "apis"> & { apis?: { keyName?: string; permissions?: TestPermission[] }[] };
type SelectBody = { churchId: string; subDomain: string };
type RequestParts<B> = Omit<Partial<express.Request<{}, {}, B>>, "body"> & { body?: Partial<B> };

interface ChurchControllerOpts {
  membershipPerms?: TestPermission[];
  everyoneApis?: Record<string, { keyName: string; permissions: TestPermission[] }[]>;
  personRecord?: { id: string; membershipStatus?: string; name?: { first?: string; last?: string } } | null;
  churchId?: string;
  fullChurch?: Church;
  churchesById?: Record<string, Church>;
  userChurches?: LoginUserChurch[];
  userPermission?: TestLoginChurch | null;
  subDomainChurch?: Church;
  site?: Site;
  au?: TestUser | null;
  auChurchId?: string;
  access?: string[];
}

interface ChurchTestRepos {
  user: { load: Fn };
  rolePermission: { loadForUser: Fn; loadForChurch: Fn; loadUserPermissionInChurch: Fn; loadEveryoneApis: Fn };
  church: {
    loadBySubDomain: Fn;
    loadById: Fn;
    loadByIds: Fn;
    convertToModel: Fn;
    convertAllToModel: Fn;
    search?: Fn;
    loadForUser?: Fn;
    save?: Fn;
    setArchived?: Fn;
  };
  site: { loadBySubDomain: Fn };
  person: { load: Fn };
  group: { loadAllForPerson: Fn };
  setting?: { save: Fn };
}

const req = {} as express.Request;
const res = {} as express.Response;
const asRequest = <B>(parts: RequestParts<B>) => parts as express.Request<{}, {}, B>;

function churchController(opts: ChurchControllerOpts = {}) {
  const membershipPerms = opts.membershipPerms ?? [{ contentType: "People", action: "View" }];
  const churchResult = {
    church: { id: opts.churchId ?? "c1", name: "Test Church", subDomain: "testchurch" },
    person: { id: "p1" },
    apis: [{ keyName: "MembershipApi", permissions: membershipPerms.map((p) => ({ ...p })) }]
  };
  const fullChurch = opts.fullChurch ?? { id: "c1", name: "Test Church", subDomain: "testchurch", address1: "123 Main", city: "Dallas", state: "TX", zip: "75001", latitude: 32.7, longitude: -96.8 };
  const churchesById = opts.churchesById ?? { [fullChurch.id]: fullChurch };
  const repos: ChurchTestRepos = {
    user: { load: mock.fn(async () => ({ id: "u1", email: "a@b.c" })) },
    rolePermission: {
      loadForUser: mock.fn(async () => opts.userChurches ?? []),
      loadForChurch: mock.fn(async () => churchResult),
      loadUserPermissionInChurch: mock.fn(async () => opts.userPermission ?? null),
      loadEveryoneApis: mock.fn(async () => opts.everyoneApis ?? {})
    },
    church: {
      loadBySubDomain: mock.fn(async () => opts.subDomainChurch ?? null),
      loadById: mock.fn(async (id: string) => churchesById[id] ?? null),
      loadByIds: mock.fn(async (ids: string[]) => ids.map((id) => churchesById[id]).filter(Boolean)),
      convertToModel: mock.fn((data: Church) => data ? { ...data } : null),
      convertAllToModel: mock.fn((data: Church[]) => (data || []).map((d: Church) => ({ ...d })))
    },
    site: { loadBySubDomain: mock.fn(async () => opts.site ?? null) },
    person: { load: mock.fn(async () => ("personRecord" in opts ? opts.personRecord : { id: "p1", membershipStatus: "Member", name: { first: "A", last: "B" } })) },
    group: { loadAllForPerson: mock.fn(async (): Promise<unknown[]> => []) }
  };
  const au: TestUser | null = "au" in opts ? opts.au : { id: "u1", email: "a@b.c", churchId: opts.auChurchId ?? "c1", checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new ChurchController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: TestUser | null) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, churchResult };
}

function hasDomainAdmin(loginUserChurch: TestLoginChurch) {
  const membershipApi = (loginUserChurch?.apis || []).find((a) => a.keyName === "MembershipApi");
  return (membershipApi?.permissions || []).some((p) => p.contentType === "Domain" && p.action === "Admin");
}

beforeEach(() => {
  UserHelper.replaceDomainAdminPermissions.mock.resetCalls();
  UserHelper.addAllReportingPermissions.mock.resetCalls();
  AuthenticatedUser.login.mock.resetCalls();
  PersonHelper.claim.mock.resetCalls();
});

describe("ChurchController.impersonate authorization", () => {
  it("returns 401 for a non-server-admin whose JWT churchId matches the target", async () => {
    const { controller, repos } = churchController({ access: [], auChurchId: "c1" });
    const result = (await controller.impersonate("c1", req, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.rolePermission.loadForChurch.mock.callCount(), 0);
    assert.equal(AuthenticatedUser.login.mock.callCount(), 0);
  });

  it("returns 401 for a non-server-admin targeting a different church", async () => {
    const { controller, repos } = churchController({ access: [], auChurchId: "c1" });
    const result = (await controller.impersonate("otherChurch", req, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.rolePermission.loadForChurch.mock.callCount(), 0);
  });

  it("lets a server admin impersonate and mint a login for the target church", async () => {
    const { controller, repos } = churchController({ access: ["serverAdmin"], auChurchId: "adminChurch" });
    const result = (await controller.impersonate("c1", req, res)) as LoginResult;
    assertCalledWith(repos.rolePermission.loadForChurch, "c1", null);
    assert.ok(UserHelper.replaceDomainAdminPermissions.mock.callCount() > 0);
    assert.ok(UserHelper.addAllReportingPermissions.mock.callCount() > 0);
    assert.ok(AuthenticatedUser.login.mock.callCount() > 0);
    assert.equal(result.userChurches[0].church.id, "c1");
  });

  it("does not fabricate Domain Admin when the church roles do not include it", async () => {
    const { controller } = churchController({ access: ["serverAdmin"], membershipPerms: [{ contentType: "People", action: "View" }] });
    const result = (await controller.impersonate("c1", req, res)) as LoginResult;
    const passedToReplace = (UserHelper.replaceDomainAdminPermissions.mock.calls[0].arguments[0] as TestLoginChurch[])[0];
    const passedToLogin = AuthenticatedUser.login.mock.calls[0].arguments[0][0];
    assert.equal(hasDomainAdmin(passedToReplace), false);
    assert.equal(hasDomainAdmin(passedToLogin), false);
    assert.equal(hasDomainAdmin(result.userChurches[0]), false);
  });

  it("still expands a Domain Admin that already exists on the church", async () => {
    const { controller } = churchController({ access: ["serverAdmin"], membershipPerms: [{ contentType: "Domain", action: "Admin" }] });
    await controller.impersonate("c1", req, res);
    const passedToReplace = (UserHelper.replaceDomainAdminPermissions.mock.calls[0].arguments[0] as TestLoginChurch[])[0];
    assert.equal(hasDomainAdmin(passedToReplace), true);
    assert.ok(UserHelper.replaceDomainAdminPermissions.mock.callCount() > 0);
  });
});

describe("ChurchController.select authorization", () => {
  it("returns 401 for an anonymous caller", async () => {
    const { controller, repos } = churchController({ au: null });
    const result = (await controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.equal(result.status, 401);
    assert.equal(AuthenticatedUser.login.mock.callCount(), 0);
    assert.equal(repos.user.load.mock.callCount(), 0);
  });

  // Production: 12 "reading 'userChurch'" 500s on /membership/churches/select from a principal with no email (API keys
  // authenticate without one), because PersonHelper.claim only claims a person for an email.
  it("returns 401 for a principal with no email instead of crashing on the claim", async () => {
    const { controller } = churchController({ au: { id: "u1", email: "", churchId: "c1", checkAccess: () => false }, userPermission: null });
    const result = (await controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.equal(result.status, 401);
    assert.equal(AuthenticatedUser.login.mock.callCount(), 0);
  });

  it("lets a caller with no role in the target church join it", async () => {
    const { controller } = churchController({ userPermission: null });
    const result = (await controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.ok(PersonHelper.claim.mock.callCount() > 0);
    assert.ok(AuthenticatedUser.login.mock.callCount() > 0);
    assert.equal(result.status, 200);
    assert.equal(result.obj.church.id, "c1");
    assert.deepEqual(result.obj.apis, []);
  });

  it("returns 404 when the caller has no role and the church does not exist", async () => {
    const { controller } = churchController({ userPermission: null, churchesById: {} });
    const result = (await controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.equal(result.status, 404);
    assert.equal(PersonHelper.claim.mock.callCount(), 0);
    assert.equal(AuthenticatedUser.login.mock.callCount(), 0);
  });

  it("returns 404 when the caller has no role and the church is archived", async () => {
    const churchesById = { c1: { id: "c1", name: "Test Church", subDomain: "testchurch", archivedDate: new Date("2025-01-01") } };
    const { controller } = churchController({ userPermission: null, churchesById });
    const result = (await controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.equal(result.status, 404);
    assert.equal(PersonHelper.claim.mock.callCount(), 0);
  });

  it("lets a caller who already belongs to the church (post-registration owner) select it", async () => {
    const userPermission = { church: { id: "c1", name: "Test Church" }, person: { id: "p1" }, apis: [{ keyName: "MembershipApi", permissions: [{ contentType: "Domain", action: "Admin" }] }] };
    const { controller } = churchController({ userPermission });
    const result = (await controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.ok(PersonHelper.claim.mock.callCount() > 0);
    assert.ok(AuthenticatedUser.login.mock.callCount() > 0);
    assert.equal(result.status, 200);
    assert.equal(result.obj.church.id, "c1");
  });

  it("returns 400 when no church is specified", async () => {
    const { controller } = churchController();
    const result = (await controller.select(asRequest<SelectBody>({ body: {} }), res)) as JsonResult<LoginUserChurch>;
    assert.equal(result.status, 400);
    assert.equal(AuthenticatedUser.login.mock.callCount(), 0);
  });

  it("overlaps independent reads only after the claim and resolves custom status before signing", async () => {
    const { controller, repos } = churchController();
    const settings = mock.fn(async () => [
      {
        churchId: "c1",
        value: JSON.stringify({ custom: [{ name: "Associate", base: "Member" }] })
      }
    ]);
    Object.assign(repos, { setting: { loadMulipleChurches: settings } });
    repos.person.load.mock.mockImplementation(async () => {
      assert.equal(PersonHelper.claim.mock.callCount(), 1);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(repos.group.loadAllForPerson.mock.callCount(), 1);
      assert.equal(repos.user.load.mock.callCount(), 0);
      return { id: "p1", membershipStatus: "Associate" };
    });
    repos.rolePermission.loadEveryoneApis.mock.mockImplementation(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(repos.user.load.mock.callCount(), 1);
      assert.equal(AuthenticatedUser.login.mock.callCount(), 0);
      return { c1: [{ keyName: "MembershipApi", permissions: [{ contentType: "People", action: "View" }] }] };
    });
    const result = await controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res) as JsonResult<LoginUserChurch>;
    assert.equal(result.status, 200);
    assert.equal(result.obj.person.membershipStatusBase, "Member");
    assert.equal(result.obj.apis[0].permissions[0].action, "View");
    assert.equal(settings.mock.callCount(), 1);
    assert.equal(AuthenticatedUser.login.mock.calls[0].arguments[2], true);
  });

  it("does not sign if the concurrent permission lookup fails", async () => {
    const { controller, repos } = churchController();
    repos.rolePermission.loadEveryoneApis.mock.mockImplementation(async () => { throw Error("Permissions unavailable"); });
    await assert.rejects(controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res), /Permissions unavailable/);
    assert.equal(AuthenticatedUser.login.mock.callCount(), 0);
  });

  it("grants Everyone permissions on select only to active non-Guest people and caps Guests at Edit Self", async () => {
    const everyoneApis = {
      c1: [
        {
          keyName: "MembershipApi",
          permissions: [{ contentType: "People", action: "Edit Self" }, { contentType: "People", action: "View" }]
        }
      ]
    };
    const memberSelect = churchController({ userPermission: null, everyoneApis, personRecord: { id: "p1", membershipStatus: "Member", name: { first: "A", last: "B" } } });
    const memberRes = (await memberSelect.controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.equal(memberRes.obj.apis[0].permissions.length, 2);

    const guestSelect = churchController({ userPermission: null, everyoneApis, personRecord: { id: "p1", membershipStatus: "Guest", name: { first: "A", last: "B" } } });
    const guestRes = (await guestSelect.controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.deepEqual(guestRes.obj.apis, [{ keyName: "MembershipApi", permissions: [{ contentType: "People", action: "Edit Self" }] }]);

    const removedSelect = churchController({ userPermission: null, everyoneApis, personRecord: null });
    const removedRes = (await removedSelect.controller.select(asRequest<SelectBody>({ body: { churchId: "c1" } }), res)) as JsonResult<LoginUserChurch>;
    assert.deepEqual(removedRes.obj.apis, []);
  });
});

describe("ChurchController.get authorization", () => {
  it("returns 401 when a normal JWT requests another church", async () => {
    const { controller, repos } = churchController({ access: [], auChurchId: "c1" });
    const result = (await controller.get("otherChurch", req, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.church.loadById.mock.callCount(), 0);
  });

  it("returns the full record for the caller's own church", async () => {
    const { controller, repos } = churchController({ access: [], auChurchId: "c1" });
    const result = (await controller.get("c1", req, res)) as Church;
    assertCalledWith(repos.church.loadById, "c1");
    assert.equal(result.id, "c1");
    assert.equal(result.address1, "123 Main");
    assert.equal(result.latitude, 32.7);
  });

  it("lets a server admin load another church's full record", async () => {
    const churchesById = {
      c1: { id: "c1", name: "Test Church", subDomain: "testchurch", address1: "123 Main" },
      otherChurch: { id: "otherChurch", name: "Other", subDomain: "other", address1: "999 Oak", latitude: 40.7 }
    };
    const { controller } = churchController({ access: ["serverAdmin"], auChurchId: "c1", churchesById });
    const result = (await controller.get("otherChurch", req, res)) as Church;
    assert.equal(result.id, "otherChurch");
    assert.equal(result.address1, "999 Oak");
    assert.equal(result.latitude, 40.7);
  });

  it("returns 404 when the authorized church is missing", async () => {
    const { controller } = churchController({ access: [], auChurchId: "missing", churchesById: {} });
    const result = (await controller.get("missing", req, res)) as JsonResult;
    assert.equal(result.status, 404);
  });
});

describe("ChurchController.current", () => {
  it("returns only the id, name and subdomain of the caller's church", async () => {
    const { controller, repos } = churchController({ auChurchId: "c1" });
    const result = await controller.current(req, res);
    assertCalledWith(repos.church.loadById, "c1");
    assert.deepEqual(result, { id: "c1", name: "Test Church", subDomain: "testchurch" });
  });

  it("returns 404 when the caller's church does not exist", async () => {
    const { controller } = churchController({ auChurchId: "gone" });
    const result = (await controller.current(req, res)) as JsonResult;
    assert.equal(result.status, 404);
  });
});

describe("ChurchController.loadByIds", () => {
  it("returns only public lookup fields", async () => {
    const churchesById = { c1: { id: "c1", name: "Test Church", subDomain: "testchurch", address1: "123 Main", latitude: 32.7 } };
    const { controller } = churchController({ churchesById });
    const result = (await controller.loadByIds(asRequest<string[]>({ body: ["c1"] }), res)) as JsonResult;
    assert.equal(result.status, 200);
    assert.deepEqual(result.obj, [{ id: "c1", name: "Test Church", subDomain: "testchurch" }]);
  });
});

describe("ChurchController.lookup", () => {
  it("returns id name and subDomain for a public id lookup", async () => {
    const { controller } = churchController();
    const result = (await controller.getBySubDomain(asRequest<RegistrationRequest>({ query: { id: "c1" } }), res)) as JsonResult;
    assert.equal(result.status, 200);
    // The lookup also returns firstDayOfWeek, undefined for this church; toEqual ignored undefined properties.
    assert.deepEqual(result.obj, { id: "c1", name: "Test Church", subDomain: "testchurch", firstDayOfWeek: undefined });
  });
});

describe("ChurchController.archive", () => {
  const active = { id: "c1", name: "Saved church", subDomain: "existing" };
  const archived = { ...active, archivedDate: new Date("2025-01-01") };
  const restore = asRequest<{ archived: boolean }>({ body: { archived: false } });

  it("restores an available archived subdomain without rewriting church fields", async () => {
    const { controller, repos } = churchController({ access: ["serverAdmin"], fullChurch: archived });
    repos.church.setArchived = mock.fn(async () => {});
    const result = (await controller.archive("c1", restore, res)) as JsonResult<Church>;
    assert.equal(result.status, 200);
    assert.deepEqual(result.obj, { ...archived, archivedDate: null });
    assertCalledWith(repos.church.setArchived, "c1", null);
  });

  it("keeps the church archived if an active church or site uses the subdomain", async () => {
    const other = { id: "other", name: "Other", subDomain: archived.subDomain };
    for (const conflict of [{ subDomainChurch: other }, { site: { ...other, churchId: "c1" } }]) {
      const { controller, repos } = churchController({ access: ["serverAdmin"], fullChurch: archived, ...conflict });
      repos.church.setArchived = mock.fn(async () => {});
      const result = (await controller.archive("c1", restore, res)) as JsonResult;
      assert.equal(result.status, 409);
      assert.equal(repos.church.setArchived.mock.callCount(), 0);
    }
  });

  it("reports invalid archived names and a concurrent claim without overwriting the record", async () => {
    const invalid = churchController({ access: ["serverAdmin"], fullChurch: { ...archived, subDomain: "bad host" } });
    invalid.repos.church.setArchived = mock.fn(async () => {});
    assert.equal(((await invalid.controller.archive("c1", restore, res)) as JsonResult).status, 400);
    assert.equal(invalid.repos.church.setArchived.mock.callCount(), 0);

    const race = churchController({ access: ["serverAdmin"], fullChurch: archived });
    race.repos.church.setArchived = mock.fn(async () => { throw Object.assign(new Error("collision"), { code: "ER_DUP_ENTRY" }); });
    assert.equal(((await race.controller.archive("c1", restore, res)) as JsonResult).status, 409);
  });
});

// Production log: GET/POST /membership/churches/search returned 500 when the typed name held a quote
// (JSON.parse of the wrapped name) or a bare "%" (decodeURIComponent).
describe("ChurchController.search name decoding", () => {
  beforeEach(() => { Object.assign(ChurchHelper, { appendLogos: mock.fn(async () => {}) }); });

  const searchedFor = (repos: ChurchTestRepos) => repos.church.search.mock.calls[0].arguments[0];

  for (const [name, expected] of [
    ["St. John's \"Main\" Campus", "St. John's \"Main\" Campus"],
    ["100% Grace", "100% Grace"],
    ["back\\slash", "back\\slash"],
    ["First%20Baptist", "First Baptist"],
    ["Igreja %u00C9den", "Igreja Éden"]
  ]) {
    it(`GET searches for ${JSON.stringify(name)} as ${JSON.stringify(expected)}`, async () => {
      const { controller, repos } = churchController();
      repos.church.search = mock.fn(async (): Promise<Church[]> => []);
      const result = (await controller.search(asRequest<[]>({ query: { name } }), res)) as JsonResult;
      assert.equal(result.status, 200);
      assert.equal(searchedFor(repos), expected);
    });
  }

  it("POST accepts a name with a quote", async () => {
    const { controller, repos } = churchController();
    repos.church.search = mock.fn(async (): Promise<Church[]> => []);
    const result = (await controller.searchPost(asRequest<{ name: string }>({ body: { name: "Grace \"Downtown\"" }, query: {} }), res)) as JsonResult;
    assert.equal(result.status, 200);
    assert.equal(searchedFor(repos), "Grace \"Downtown\"");
  });
});

describe("ChurchController.addChurch currency default", () => {
  const register = async (country: string) => {
    const { controller, repos } = churchController();
    repos.church.loadForUser = mock.fn(async (): Promise<Church[]> => []);
    repos.church.save = mock.fn(async (c: Church) => ({ ...c, id: "NEW1" }));
    repos.setting = { save: mock.fn(async (s: Setting) => s) };
    Object.assign(controller, { validateRegister: mock.fn(async (): Promise<string[]> => []) });
    const result = (await controller.addChurch(asRequest<RegisterChurchRequest>({ body: { name: "New Church", country } }), res)) as Church;
    return { result, repos };
  };

  it("seeds the church currency setting from the country", async () => {
    const { result, repos } = await register("Kenya");
    assert.equal(result.id, "NEW1");
    assertCalledWithMatching(repos.setting.save, { churchId: "NEW1", keyName: "currency", value: "kes", public: "1" });
  });

  it("does not seed a currency for an unknown country", async () => {
    const { repos } = await register("Narnia");
    assert.equal(repos.setting.save.mock.callCount(), 0);
  });

  it("still registers the church when the seed fails", async () => {
    const { controller, repos } = churchController();
    repos.church.loadForUser = mock.fn(async (): Promise<Church[]> => []);
    repos.church.save = mock.fn(async (c: Church) => ({ ...c, id: "NEW2" }));
    repos.setting = { save: mock.fn(async () => { throw new Error("db down"); }) };
    Object.assign(controller, { validateRegister: mock.fn(async (): Promise<string[]> => []) });
    const result = (await controller.addChurch(asRequest<RegisterChurchRequest>({ body: { name: "New Church", country: "GB" } }), res)) as Church;
    assert.equal(result.id, "NEW2");
  });
});

describe("ChurchController.save body shape", () => {
  // Prod 2026-12-10: POST /membership/churches with a single object answered 500 (req.body is not iterable).
  it("answers 400 when the body is not an array", async () => {
    const { controller, repos } = churchController({ access: ["settingsEdit"], auChurchId: "c1" });
    const result = (await controller.save(asRequest<Church[]>({ body: { id: "c1", name: "Test Church" } as unknown as Church[] }), res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal((repos.church.save as Fn | undefined)?.mock.callCount() ?? 0, 0);
  });
});
