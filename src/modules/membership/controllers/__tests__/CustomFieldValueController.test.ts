import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb.js";
import type { JsonResult, TestRepos } from "../../__mocks__/CustomizationTestHarness.js";
import type { CustomFieldValue } from "../../models/index.js";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} } });
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });

const { CustomFieldValueController } = await import("../CustomFieldValueController.js");
const { CHURCH_ID, req, res, testRepos, testUser, wire } = await import("../../__mocks__/CustomizationTestHarness.js");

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
    assert.deepEqual(values(saved), ["p1.bg_status=Cleared", "p1.shirt=M", "p2.visits=3"]);
    const first = (saved as CustomFieldValue[])[0];
    // expect.any(String) fields: check the type, then compare the whole row.
    for (const key of ["id", "entityId", "fieldId", "fieldKey", "value"] as const) assert.equal(typeof first[key], "string");
    assert.deepEqual(first, { id: first.id, churchId: CHURCH_ID, entityType: "person", entityId: first.entityId, fieldId: first.fieldId, fieldKey: first.fieldKey, value: first.value });

    assert.deepEqual(values(await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "shirt", value: "" }, { entityType: "person", entityId: "p1", fieldKey: "bg_status", value: null }] }), res)), []);
    assert.deepEqual(values(await c.getForEntity("person", "p1", req(), res)), []);
  });

  it("GET one record hides fields whose view permission the caller lacks", async () => {
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", ids.shirt, "shirt", "L");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", ids.bg_status, "bg_status", "Pending");
    assert.deepEqual(values(await controller(["People__View"]).getForEntity("person", "p1", req(), res)), ["p1.shirt=L"]);
    assert.deepEqual(values(await controller(["People__View", "MembershipApi_People__Edit"]).getForEntity("person", "p1", req(), res)), ["p1.bg_status=Pending", "p1.shirt=L"]);
    assert.equal(((await controller(["Donations__View"]).getForEntity("person", "p1", req(), res)) as JsonResult).status, 401);
    assert.equal(((await controller(["People__View"]).getForEntity("nope", "p1", req(), res)) as JsonResult).status, 400);
  });

  it("POST /query batch-loads many records, narrows by fieldKeys and applies field view permission", async () => {
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", ids.shirt, "shirt", "L");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p2", ids.shirt, "shirt", "S");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p2", ids.bg_status, "bg_status", "Cleared");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p3", ids.visits, "visits", "9");
    const c = controller(["People__View"]);
    assert.deepEqual(values(await c.query(req({ body: { entityType: "person", entityIds: ["p1", "p2"] } }), res)), ["p1.shirt=L", "p2.shirt=S"]);
    assert.deepEqual(values(await c.query(req({ body: { entityType: "person", entityIds: ["p1", "p2", "p3"], fieldKeys: ["visits"] } }), res)), ["p3.visits=9"]);
    assert.deepEqual(await c.query(req({ body: { entityType: "person", entityIds: [] } }), res), []);
    assert.equal(((await c.query(req({ body: { entityType: "person" } }), res)) as JsonResult).status, 400);
    assert.equal(((await c.query(req({ body: { entityType: "fund", entityIds: ["f1"] } }), res)) as JsonResult).status, 401);
  });

  it("returns 403 when any field isn't editable, and writes nothing", async () => {
    const c = controller(["People__View", "People__Edit"]);
    const result = (await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "shirt", value: "M" }, { entityType: "person", entityId: "p1", fieldKey: "bg_status", value: "x" }] }), res)) as JsonResult;
    assert.equal(result.status, 403);
    assert.deepEqual(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", "p1"), []);
  });

  it("needs entity edit permission and a field of that entity type", async () => {
    assert.equal(((await controller(["People__View"]).save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "shirt", value: "M" }] }), res)) as JsonResult).status, 401);
    const c = controller(["People__View", "People__Edit"]);
    assert.equal(((await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldId: ids.gl_code, value: "M" }] }), res)) as JsonResult).status, 400);
    assert.equal(((await c.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "missing", value: "M" }] }), res)) as JsonResult).status, 400);
    assert.equal(((await c.save(req({ body: [{ entityType: "person", fieldKey: "shirt", value: "M" }] }), res)) as JsonResult).status, 400);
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
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.obj.errors.map((e) => e.index), [0, 1, 2]);
    assert.deepEqual(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", "p1"), []);
  });
});
