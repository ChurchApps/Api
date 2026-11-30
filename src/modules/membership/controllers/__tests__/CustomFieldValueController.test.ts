import "reflect-metadata";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} }));
jest.mock("../MembershipBaseController", () => ({ MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));

import { CustomFieldValueController } from "../CustomFieldValueController";
import { CHURCH_ID, req, res, testRepos, testUser, wire, type JsonResult, type TestRepos } from "../../__mocks__/CustomizationTestHarness";
import type { CustomFieldValue } from "../../models";

let repos: TestRepos;
const controller = (perms: string[]) => wire(new CustomFieldValueController(), repos, testUser(perms));
const ids: Record<string, string> = {};

beforeEach(async () => {
  mockDb.reset();
  repos = testRepos();
  const save = async (entityType: string, keyName: string, fieldType: string, config?: object) => {
    ids[keyName] = (await repos.customField.save({ churchId: CHURCH_ID, entityType, keyName, name: keyName, fieldType, configJson: config ? JSON.stringify(config) : null })).id;
  };
  await save("person", "shirt", "select", { choices: ["S", "M", "L"] });
  await save("person", "bg_status", "text", { permissions: { view: "MembershipApi.People.Edit", edit: "MembershipApi.Roles.Edit" } });
  await save("person", "visits", "number", { validation: { min: 0 } });
  await save("fund", "gl_code", "text");
});

const values = (r: unknown) => (r as CustomFieldValue[]).map((v) => `${v.entityId}.${v.fieldKey}=${v.value}`).sort();

describe("CustomFieldValueController", () => {
  it("saves by fieldKey or fieldId, returns the touched entities' rows and deletes on empty", async () => {
    const c = controller(["People__View", "People__Edit", "Roles__Edit"]);
    const saved = await c.save(req({
      body: [
        { entityType: "person", entityId: "p1", fieldKey: "shirt", value: "M" },
        { entityType: "person", entityId: "p1", fieldId: ids.bg_status, value: "Cleared" },
        { entityType: "person", entityId: "p2", fieldKey: "visits", value: 3 }
      ]
    }), res);
    expect(values(saved)).toEqual(["p1.bg_status=Cleared", "p1.shirt=M", "p2.visits=3"]);
    expect((saved as CustomFieldValue[])[0]).toEqual({ id: expect.any(String), churchId: CHURCH_ID, entityType: "person", entityId: expect.any(String), fieldId: expect.any(String), fieldKey: expect.any(String), value: expect.any(String) });

    expect(values(await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "shirt", value: "" }, { entityType: "person", entityId: "p1", fieldKey: "bg_status", value: null }] }), res))).toEqual([]);
    expect(values(await c.getForEntity("person", "p1", req(), res))).toEqual([]);
  });

  it("GET one record hides fields whose view permission the caller lacks", async () => {
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", ids.shirt, "shirt", "L");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", ids.bg_status, "bg_status", "Pending");
    expect(values(await controller(["People__View"]).getForEntity("person", "p1", req(), res))).toEqual(["p1.shirt=L"]);
    expect(values(await controller(["People__View", "MembershipApi_People__Edit"]).getForEntity("person", "p1", req(), res))).toEqual(["p1.bg_status=Pending", "p1.shirt=L"]);
    expect(((await controller(["Donations__View"]).getForEntity("person", "p1", req(), res)) as JsonResult).status).toBe(401);
    expect(((await controller(["People__View"]).getForEntity("nope", "p1", req(), res)) as JsonResult).status).toBe(400);
  });

  it("POST /query batch-loads many records, narrows by fieldKeys and applies field view permission", async () => {
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", ids.shirt, "shirt", "L");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p2", ids.shirt, "shirt", "S");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p2", ids.bg_status, "bg_status", "Cleared");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p3", ids.visits, "visits", "9");
    const c = controller(["People__View"]);
    expect(values(await c.query(req({ body: { entityType: "person", entityIds: ["p1", "p2"] } }), res))).toEqual(["p1.shirt=L", "p2.shirt=S"]);
    expect(values(await c.query(req({ body: { entityType: "person", entityIds: ["p1", "p2", "p3"], fieldKeys: ["visits"] } }), res))).toEqual(["p3.visits=9"]);
    expect(await c.query(req({ body: { entityType: "person", entityIds: [] } }), res)).toEqual([]);
    expect(((await c.query(req({ body: { entityType: "person" } }), res)) as JsonResult).status).toBe(400);
    expect(((await c.query(req({ body: { entityType: "fund", entityIds: ["f1"] } }), res)) as JsonResult).status).toBe(401);
  });

  it("returns 403 when any field isn't editable, and writes nothing", async () => {
    const c = controller(["People__View", "People__Edit"]);
    const result = (await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "shirt", value: "M" }, { entityType: "person", entityId: "p1", fieldKey: "bg_status", value: "x" }] }), res)) as JsonResult;
    expect(result.status).toBe(403);
    expect(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", "p1")).toEqual([]);
  });

  it("needs entity edit permission and a field of that entity type", async () => {
    expect(((await controller(["People__View"]).save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "shirt", value: "M" }] }), res)) as JsonResult).status).toBe(401);
    const c = controller(["People__View", "People__Edit"]);
    expect(((await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldId: ids.gl_code, value: "M" }] }), res)) as JsonResult).status).toBe(400);
    expect(((await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "missing", value: "M" }] }), res)) as JsonResult).status).toBe(400);
    expect(((await c.save(req({ body: [{ entityType: "person", fieldKey: "shirt", value: "M" }] }), res)) as JsonResult).status).toBe(400);
  });

  it("validates values against the field type, choices and validation rules", async () => {
    const c = controller(["People__View", "People__Edit"]);
    const bad = (await c.save(req({
      body: [
        { entityType: "person", entityId: "p1", fieldKey: "shirt", value: "XXL" },
        { entityType: "person", entityId: "p1", fieldKey: "visits", value: "lots" },
        { entityType: "person", entityId: "p2", fieldKey: "visits", value: -1 }
      ]
    }), res)) as JsonResult<{ errors: { index: number; message: string }[] }>;
    expect(bad.status).toBe(400);
    expect(bad.obj.errors.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", "p1")).toEqual([]);
  });
});
