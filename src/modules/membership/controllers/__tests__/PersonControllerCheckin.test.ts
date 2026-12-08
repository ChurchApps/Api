import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type express from "express";
import type { HouseholdPickupPerson, Person } from "../../models/index.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: {
      people: { edit: "peopleEdit", editSelf: "peopleEditSelf", view: "peopleView", viewNames: "peopleViewNames" },
      attendance: { checkin: "attendanceCheckin" },
      server: { admin: "serverAdmin" }
    },
    UserChurchHelper: {},
    PersonHelper: { getPhotoPath: () => "" },
    DateHelper: {},
    Environment: {},
    LoginRateLimiter: { getClientIp: () => "1.2.3.4" },
    PublicPersonRateLimiter: { allow: mock.fn(() => true) },
    PublicEmailThrottle: {},
    PublicChurchContext: { bind: mock.fn(() => ({ churchId: null as string, mismatch: false })) },
    // Imported by the loaded code but not used here (Jest returned undefined for them).
    PersonConditionHelper: undefined,
    ListRuleHelper: undefined
  }
});
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../../../shared/helpers/index.js", { exports: { CollectionHelper: { convertAll: (data: unknown, convert: (row: unknown) => unknown) => (Array.isArray(data) ? data.map(convert) : []) } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: {}, ArrayHelper: { getIds: (): string[] => [], getUnique: (a: unknown[]) => a }, FileStorageHelper: { store: mock.fn() } } });

const { PersonController } = await import("../PersonController.js");
const { HouseholdPickupController } = await import("../HouseholdPickupController.js");
const { PersonRepo } = await import("../../repositories/PersonRepo.js");

interface PersonRow {
  id: string;
  churchId: string;
  displayName: string;
  firstName: string;
  lastName: string;
  nickName: string;
  photo: string;
  householdId: string;
  householdRole: string;
  birthDate: string;
  grade: string;
  nametagNotes: string;
  membershipStatus: string;
  email: string;
  mobilePhone: string;
  address1: string;
  optedOut: boolean;
}

interface FakeUser {
  churchId: string;
  personId: string;
  membershipStatus: string;
  checkAccess: (p: string) => boolean;
}

interface JsonOut { obj: unknown; status: number }

const req = {} as express.Request;
const res = {} as express.Response;

function makeReq(r: Partial<express.Request>): express.Request {
  return r as express.Request;
}

// ChurchAppsSupport#1399: the Checkin permission plus View Names (no View People) must be enough for the kiosk.
const row = (id: string, extra: Partial<PersonRow> = {}): PersonRow => ({
  id,
  churchId: "c1",
  displayName: "Donald Clark",
  firstName: "Donald",
  lastName: "Clark",
  nickName: "Don",
  photo: "",
  householdId: "h1",
  householdRole: "Child",
  birthDate: "2018-05-01",
  grade: "2",
  nametagNotes: "Peanuts",
  membershipStatus: "Member",
  email: "don@example.com",
  mobilePhone: "555-0100",
  address1: "1 Main St",
  optedOut: false,
  ...extra
});

function setup(access: string[], rows: PersonRow[]) {
  const realRepo = new PersonRepo();
  const repos = {
    person: {
      search: mock.fn(async () => rows),
      searchPhone: mock.fn(async () => rows),
      loadByHousehold: mock.fn(async () => rows),
      loadByIds: mock.fn(async () => rows),
      load: mock.fn(async (): Promise<PersonRow> => null),
      convertAllToBasicModel: (c: string, d: PersonRow[]) => realRepo.convertAllToBasicModel(c, d),
      convertAllToCheckinModel: (c: string, d: PersonRow[]) => realRepo.convertAllToCheckinModel(c, d),
      convertAllToModelWithPermissions: (c: string, d: PersonRow[], e: boolean) => realRepo.convertAllToModelWithPermissions(c, d, e)
    },
    householdPickupPerson: { loadByHousehold: mock.fn(async () => [{ id: "hp1", name: "Grandma" }]), convertAllToModel: (_c: string, d: HouseholdPickupPerson[]) => d },
    setting: { loadPublicSettings: mock.fn(async (): Promise<unknown[]> => []), convertAllToModel: (_c: string, d: unknown[]) => d }
  };
  const au: FakeUser = { churchId: "c1", personId: "pX", membershipStatus: "Guest", checkAccess: (p: string) => access.includes(p) };
  const wire = <T>(c: T): T => Object.assign(c, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: FakeUser) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { person: wire(new PersonController()), pickup: wire(new HouseholdPickupController()), repos };
}

const checkinNames = ["attendanceCheckin", "peopleViewNames"];

describe("PersonController with Checkin and View Names only", () => {
  it("name search returns the householdId so the kiosk can open the family", async () => {
    const { person } = setup(checkinNames, [row("p1")]);
    const result = (await person.search(makeReq({ query: { term: "Clark" } }), res)) as Person[];
    assert.equal(result[0].householdId, "h1");
    assert.deepEqual(result[0].contactInfo, {});
  });

  it("phone search is allowed and returns only check-in fields", async () => {
    const { person } = setup(checkinNames, [row("p1")]);
    const result = (await person.searchPhone(makeReq({ query: { number: "0100" } }), res)) as Person[] & Partial<JsonOut>;
    assert.equal(result.status, undefined);
    assert.equal(result[0].householdId, "h1");
    assert.deepEqual(result[0].contactInfo, {});
  });

  it("phone search leaves out people who opted out of the directory", async () => {
    const { person } = setup(checkinNames, [row("p1"), row("p2", { optedOut: true })]);
    const result = (await person.searchPhone(makeReq({ query: { number: "0100" } }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p1"]);
  });

  it("household load returns what a label needs and no contact details", async () => {
    const { person } = setup(checkinNames, [row("p1")]);
    const result = (await person.getHouseholdMembers("h1", req, res)) as Person[] & Partial<JsonOut>;
    assert.equal(result.status, undefined);
    // toMatchObject recurses into name, so it is matched as a subset too.
    assertObjectContains(result[0], { id: "p1", householdId: "h1", householdRole: "Child", birthDate: "2018-05-01", grade: "2", nametagNotes: "Peanuts" });
    assertObjectContains(result[0].name, { first: "Donald", last: "Clark", nick: "Don" });
    assert.deepEqual(result[0].contactInfo, {});
    assert.equal(result[0].gender, undefined);
  });

  it("ids load carries the householdId checkout needs", async () => {
    const { person } = setup(checkinNames, [row("p1")]);
    const result = (await person.getMultiple(makeReq({ query: { ids: "p1" } }), res)) as Person[];
    assert.equal(result[0].householdId, "h1");
    assert.deepEqual(result[0].contactInfo, {});
  });

  it("ids load keeps directory opt-outs so checkout can find the household", async () => {
    const { person } = setup(checkinNames, [row("p1"), row("p2", { optedOut: true })]);
    const result = (await person.getMultiple(makeReq({ query: { ids: "p1,p2" } }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p1", "p2"]);
    for (const p of result) {
      assert.equal(p.householdId, "h1");
      assert.deepEqual(p.contactInfo, {});
    }
  });

  it("ids load still hides directory opt-outs from View Names alone", async () => {
    const { person } = setup(["peopleViewNames"], [row("p1"), row("p2", { optedOut: true })]);
    const result = (await person.getMultiple(makeReq({ query: { ids: "p1,p2" } }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p1"]);
    assert.equal(result[0].birthDate, undefined);
  });

  it("household pickup list is readable for checkout", async () => {
    const { pickup } = setup(checkinNames, []);
    const result = (await pickup.getForHousehold("h1", req, res)) as HouseholdPickupPerson[];
    assert.deepEqual(result, [{ id: "hp1", name: "Grandma" }]);
  });

  it("still refuses a household load for a caller with View Names alone", async () => {
    const { person } = setup(["peopleViewNames"], [row("p1")]);
    const result = (await person.getHouseholdMembers("h1", req, res)) as JsonOut;
    assert.equal(result.status, 401);
  });

  it("still refuses phone search for a caller with View Names alone", async () => {
    const { person } = setup(["peopleViewNames"], [row("p1")]);
    const result = (await person.searchPhone(makeReq({ query: { number: "0100" } }), res)) as JsonOut;
    assert.equal(result.status, 401);
  });

  // ChurchAppsSupport#1426: a role holder whose roles grant no Check-in gets none of the kiosk's reads.
  it("refuses the kiosk's person reads for a role holder without Check-in", async () => {
    const { person, repos } = setup([], [row("p1")]);
    assert.equal(((await person.searchPhone(makeReq({ query: { number: "0100" } }), res)) as JsonOut).status, 401);
    assert.equal(((await person.getHouseholdMembers("h1", req, res)) as JsonOut).status, 401);
    assert.equal(repos.person.searchPhone.mock.callCount(), 0);
    assert.equal(repos.person.loadByHousehold.mock.callCount(), 0);
  });
});
