import "reflect-metadata";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} }));
jest.mock("../MembershipBaseController", () => ({ MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));

import { CustomFieldController } from "../CustomFieldController";
import { CHURCH_ID, req, res, testRepos, testUser, wire, type JsonResult, type TestRepos } from "../../__mocks__/CustomizationTestHarness";
import type { CustomField } from "../../models";

const PEOPLE = ["People__View", "People__Edit"];
const GIVING = ["Donations__View", "Donations__Edit"];

let repos: TestRepos;
const controller = (perms: string[]) => wire(new CustomFieldController(), repos, testUser(perms));

beforeEach(() => {
  mockDb.reset();
  repos = testRepos();
});

describe("CustomFieldController", () => {
  it("creates a field from one object with an auto slug and returns the API shape", async () => {
    const saved = (await controller(PEOPLE).save(req({ body: { entityType: "person", name: "Baptism Date", fieldType: "date", config: { helperText: "When" } } }), res)) as CustomField;
    expect(saved).toEqual({
      id: expect.any(String),
      churchId: CHURCH_ID,
      entityType: "person",
      keyName: "baptism_date",
      name: "Baptism Date",
      fieldType: "date",
      configJson: JSON.stringify({ helperText: "When" }),
      config: { helperText: "When" },
      source: "ui",
      packId: null,
      archived: false,
      sort: 0
    });
  });

  it("saves an array and updates by id", async () => {
    const c = controller([...PEOPLE, ...GIVING]);
    const [a, b] = (await c.save(req({ body: [{ entityType: "person", name: "Shirt", fieldType: "text" }, { entityType: "fund", keyName: "gl_code", name: "GL Code" }] }), res)) as CustomField[];
    expect([a.keyName, b.keyName, b.fieldType]).toEqual(["shirt", "gl_code", "text"]);
    const [updated] = (await c.save(req({ body: [{ id: a.id, name: "Shirt Size", fieldType: "select", config: { choices: ["S", "M"] } }] }), res)) as CustomField[];
    expect(updated).toMatchObject({ id: a.id, entityType: "person", keyName: "shirt", name: "Shirt Size", fieldType: "select", config: { choices: ["S", "M"] } });
  });

  it("checks edit permission per entityType and rejects bad input before writing anything", async () => {
    const c = controller(PEOPLE);
    const denied = (await c.save(req({ body: [{ entityType: "person", name: "Ok" }, { entityType: "fund", name: "No" }] }), res)) as JsonResult;
    expect(denied.status).toBe(401);
    expect(await repos.customField.loadByChurch(CHURCH_ID)).toEqual([]);
    expect(((await c.save(req({ body: { entityType: "spaceship", name: "x" } }), res)) as JsonResult).status).toBe(400);
    expect(((await c.save(req({ body: { entityType: "person", name: "x", fieldType: "Textbox" } }), res)) as JsonResult).status).toBe(400);
    expect(((await c.save(req({ body: { entityType: "person", fieldType: "text" } }), res)) as JsonResult).status).toBe(400);
    expect(((await c.save(req({ body: { entityType: "person", name: "x", configJson: "[1]" } }), res)) as JsonResult).status).toBe(400);
  });

  it("won't move a field to another entityType", async () => {
    const c = controller([...PEOPLE, ...GIVING]);
    const f = (await c.save(req({ body: { entityType: "person", name: "A" } }), res)) as CustomField;
    expect(((await c.save(req({ body: { id: f.id, entityType: "fund", name: "A" } }), res)) as JsonResult).status).toBe(400);
  });

  it("GET filters by entityType with its view permission, or returns every type the caller can view", async () => {
    await controller([...PEOPLE, ...GIVING]).save(req({ body: [{ entityType: "person", name: "P" }, { entityType: "fund", name: "F" }] }), res);
    const peopleOnly = controller(["People__View"]);
    expect(((await peopleOnly.getAll(req({ query: { entityType: "person" } }), res)) as CustomField[]).map((f) => f.name)).toEqual(["P"]);
    expect(((await peopleOnly.getAll(req({ query: { entityType: "fund" } }), res)) as JsonResult).status).toBe(401);
    expect(((await peopleOnly.getAll(req(), res)) as CustomField[]).map((f) => f.entityType)).toEqual(["person"]);
    expect(((await controller(["MembershipApi_People__View", ...GIVING]).getAll(req(), res)) as CustomField[]).map((f) => f.entityType).sort()).toEqual(["fund"]);
    expect(await controller([]).getAll(req(), res)).toEqual([]);
  });

  it("DELETE archives by default (values kept) and purges with ?purge=true (Settings Edit)", async () => {
    const c = controller(PEOPLE);
    const f = (await c.save(req({ body: { entityType: "person", name: "Temp" } }), res)) as CustomField;
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", f.id, f.keyName, "x");

    expect(await c.delete(f.id, req(), res)).toEqual({});
    expect(await c.getAll(req({ query: { entityType: "person" } }), res)).toEqual([]);
    expect(((await c.getAll(req({ query: { entityType: "person", includeArchived: "true" } }), res)) as CustomField[])[0].archived).toBe(true);
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", f.id)).toHaveLength(1);

    expect(((await c.delete(f.id, req({ query: { purge: "true" } }), res)) as JsonResult).status).toBe(403);
    await controller([...PEOPLE, "Settings__Edit"]).delete(f.id, req({ query: { purge: "true" } }), res);
    expect(await repos.customField.loadById(CHURCH_ID, f.id)).toBeNull();
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", f.id)).toEqual([]);
  });

  it("DELETE needs the field's entity edit permission and is church-scoped", async () => {
    const f = (await controller(GIVING).save(req({ body: { entityType: "fund", name: "GL" } }), res)) as CustomField;
    expect(((await controller(PEOPLE).delete(f.id, req(), res)) as JsonResult).status).toBe(401);
    const otherChurch = wire(new CustomFieldController(), repos, testUser(GIVING, "church2"));
    expect(((await otherChurch.delete(f.id, req(), res)) as JsonResult).status).toBe(404);
    expect((await repos.customField.loadById(CHURCH_ID, f.id)).archived).toBe(false);
  });
});
