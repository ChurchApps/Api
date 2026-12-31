import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Task } from "../../models/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

type GatewayFn = (...args: unknown[]) => Promise<unknown>;
// Recreated in beforeEach (jest's mockReset); the gateway forwards to whichever mock is current.
let loadSetting = mock.fn<GatewayFn>();
let loadGroup = mock.fn<GatewayFn>();
let loadPerson = mock.fn<GatewayFn>();
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadSetting: (...a: unknown[]) => loadSetting(...a), loadGroup: (...a: unknown[]) => loadGroup(...a), loadPerson: (...a: unknown[]) => loadPerson(...a) }) } });

const { HouseholdRole } = await import("../../../../shared/helpers/HouseholdRole.js");
const { HouseholdEditHelper } = await import("../HouseholdEditHelper.js");

const now = new Date("2026-11-23T12:00:00Z");
const au = { churchId: "c1", personId: "pParent" };
const parent = { id: "pParent", churchId: "c1", householdId: "h1", householdRole: "Head", birthDate: new Date("1988-04-02"), displayName: "Dana Parent" };
const spouse = { id: "pSpouse", churchId: "c1", householdId: "h1", householdRole: "Spouse", birthDate: new Date("1990-01-01"), displayName: "Sam Parent" };
const child = { id: "pChild", churchId: "c1", householdId: "h1", householdRole: "Child", birthDate: new Date("2015-08-20"), displayName: "Alex Parent" };
const changes = JSON.stringify([{ field: "birthDate", label: "Birth Date", value: "2015-08-21" }]);

let people: Record<string, Record<string, unknown>>;
const request = (overrides: Partial<Task> = {}): Task => ({ associatedWithType: "person", associatedWithId: "pChild", status: "Open", data: changes, ...overrides });

beforeEach(() => {
  people = { pParent: { ...parent }, pSpouse: { ...spouse }, pChild: { ...child } };
  loadPerson = mock.fn<GatewayFn>(async (churchId, id) => (churchId === "c1" ? people[id as string] ?? null : null));
  loadSetting = mock.fn<GatewayFn>(async () => "gApprovers");
  loadGroup = mock.fn<GatewayFn>(async () => ({ id: "gApprovers", name: "Directory Approvers" }));
});

describe("HouseholdEditHelper.prepareRequest access", () => {
  it("lets a Head file a change for a child in the same household", async () => {
    const task = request();
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, task, now), {});
    assertCalledWith(loadPerson, "c1", "pParent");
    assertCalledWith(loadPerson, "c1", "pChild");
  });

  it("lets a Spouse file a change for a child", async () => {
    assert.deepEqual(await HouseholdEditHelper.prepareRequest({ churchId: "c1", personId: "pSpouse" }, request(), now), {});
  });

  it("refuses a target in another household", async () => {
    people.pChild.householdId = "h2";
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), { status: 401 });
  });

  it("refuses when either person has no household", async () => {
    people.pParent.householdId = null;
    people.pChild.householdId = null;
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), { status: 401 });
  });

  it("refuses a target in another church", async () => {
    // Person loads are scoped to the caller's church, so another church's child is not found.
    loadPerson.mock.mockImplementation(async (churchId, id) => (id === "pParent" && churchId === "c1" ? people.pParent : null));
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), { status: 401 });
  });

  it("refuses a requester whose role is Child", async () => {
    people.pParent.householdRole = "Child";
    people.pParent.birthDate = new Date("2000-01-01");
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), { status: 401 });
  });

  it("refuses a requester whose role is Other", async () => {
    people.pParent.householdRole = "Other";
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), { status: 401 });
  });

  it("refuses a Head who is under 18", async () => {
    people.pParent.birthDate = new Date("2010-01-01");
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), { status: 401 });
  });

  it("refuses an adult target (Spouse)", async () => {
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request({ associatedWithId: "pSpouse" }), now), { status: 401 });
  });

  it("refuses a target listed as Child who is 18 or older", async () => {
    people.pChild.birthDate = new Date("2008-11-23");
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), { status: 401 });
  });

  it("allows a Child with no birth date on file", async () => {
    people.pChild.birthDate = null;
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request(), now), {});
  });

  it("is not a path for the requester's own record", async () => {
    assert.deepEqual(await HouseholdEditHelper.prepareRequest(au, request({ associatedWithId: "pParent" }), now), { status: 401 });
  });

  it("refuses adding family members through someone else's request", async () => {
    const data = JSON.stringify([{ field: "familyMember", label: "Add Family Member", value: "{\"first\":\"Pat\"}" }]);
    const result = await HouseholdEditHelper.prepareRequest(au, request({ data }), now);
    assert.equal(result.status, 400);
  });
});

describe("HouseholdEditHelper.prepareRequest approval", () => {
  it("refuses when the church has no approval group, so nothing is saved without review", async () => {
    loadSetting.mock.mockImplementation(async () => null);
    const result = await HouseholdEditHelper.prepareRequest(au, request(), now);
    assert.equal(result.status, 400);
    assertCalledWith(loadSetting, "c1", "directoryApprovalGroupId");
  });

  it("routes to the approval group and keeps the task open whatever the client sent", async () => {
    const task = request({ id: "t9", status: "Closed", dateClosed: new Date(), assignedToType: "person", assignedToId: "pParent", createdById: "pChild", associatedWithLabel: "x" });
    await HouseholdEditHelper.prepareRequest(au, task, now);
    assertObjectContains(task, {
      id: undefined,
      churchId: "c1",
      taskType: "directoryUpdate",
      status: "Open",
      dateClosed: undefined,
      assignedToType: "group",
      assignedToId: "gApprovers",
      assignedToLabel: "Directory Approvers"
    });
  });

  it("records who submitted the change and for whom", async () => {
    const task = request();
    await HouseholdEditHelper.prepareRequest(au, task, now);
    assertObjectContains(task, {
      associatedWithType: "person",
      associatedWithId: "pChild",
      associatedWithLabel: "Alex Parent",
      createdByType: "person",
      createdById: "pParent",
      createdByLabel: "Dana Parent",
      title: "Profile changes for Alex Parent (submitted by Dana Parent)",
      data: changes
    });
  });
});

describe("HouseholdRole.age", () => {
  it("counts a birthday that has not come yet this year", () => {
    assert.equal(HouseholdRole.age(new Date("2008-11-24"), now), 17);
    assert.equal(HouseholdRole.age(new Date("2008-11-23"), now), 18);
    assert.equal(HouseholdRole.age(null, now), null);
  });
});
