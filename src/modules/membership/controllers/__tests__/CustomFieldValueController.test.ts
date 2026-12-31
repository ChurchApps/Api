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

// ChurchAppsSupport#1905: fields a church marks with config.memberApp are on the member's own profile in the app.
describe("CustomFieldValueController /self", () => {
  interface SelfView { fields: { key: string; mode: string; [k: string]: unknown }[]; values: Record<string, string> }
  const SELF = ["People__Edit Self"];
  let approvalGroup = "";

  beforeEach(async () => {
    const save = async (entityType: string, keyName: string, fieldType: string, sort: number, config: object, archived = false) => {
      ids[keyName] = (await repos.customField.save({ churchId: CHURCH_ID, entityType, keyName, name: keyName, fieldType, sort, archived, configJson: JSON.stringify(config) })).id;
    };
    await save("person", "skills", "multiSelect", 12, { choices: ["Sound", "Greeting"], memberApp: "edit" });
    await save("person", "size", "select", 11, { choices: ["S", "M"], helperText: "For the team shirt", memberApp: "edit", permissions: { view: "MembershipApi.People.Edit", edit: "MembershipApi.Roles.Edit" } });
    await save("person", "oriented", "date", 13, { memberApp: "view" });
    await save("person", "bad_mode", "text", 14, { memberApp: "yes" });
    await save("person", "mentor", "personRef", 15, { memberApp: "edit" });
    await save("person", "old", "text", 16, { memberApp: "edit" }, true);
    await save("group", "room", "text", 17, { memberApp: "edit" });
    const loadPublicSettings = async () => [{ keyName: "directoryApprovalGroupId", value: approvalGroup }];
    Object.assign(repos, { setting: { loadPublicSettings, convertAllToModel: (_churchId: string, rows: unknown[]) => rows } });
    approvalGroup = "";
  });

  const asPerson = (perms: string[], personId: string | undefined) => wire(new CustomFieldValueController(), repos, { ...testUser(perms), personId });
  const stored = async (personId: string) => values(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", personId));

  it("GET returns only the marked person fields, in order, with the caller's own values", async () => {
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "person1", ids.oriented, "oriented", "2026-02-01");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "person1", ids.shirt, "shirt", "L");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p2", ids.size, "size", "M");
    for (const perms of [[], SELF, ["People__View", "People__Edit", "Settings__Edit"]]) {
      const view = (await controller(perms).getSelf(req(), res)) as SelfView;
      assert.deepEqual(view.fields.map((f) => `${f.key}:${f.mode}`), ["size:edit", "skills:edit", "oriented:view"]);
      assert.deepEqual(view.values, { oriented: "2026-02-01" });
      assert.deepEqual(view.fields[0], { key: "size", label: "size", type: "select", mode: "edit", choices: ["S", "M"], helperText: "For the team shirt" });
    }
  });

  it("GET is a 401 without a person and empty when nothing is marked", async () => {
    assert.equal(((await asPerson(SELF, undefined).getSelf(req(), res)) as JsonResult).status, 401);
    mockDb.reset();
    assert.deepEqual(await controller(SELF).getSelf(req(), res), { fields: [], values: {} });
  });

  it("POST writes the caller's own editable fields, whatever entityId the body names, and clears on blank", async () => {
    const c = controller(SELF);
    const saved = (await c.saveSelf(req({ body: [{ fieldKey: "size", value: "M", entityId: "p2", entityType: "group" }, { fieldKey: "skills", value: ["Sound"] }] }), res)) as SelfView;
    assert.deepEqual(saved.values, { size: "M", skills: "[\"Sound\"]" });
    assert.deepEqual(await stored("person1"), ["person1.size=M", "person1.skills=[\"Sound\"]"]);
    assert.deepEqual(await stored("p2"), []);
    const cleared = (await c.saveSelf(req({ body: [{ fieldKey: "size", value: "" }] }), res)) as SelfView;
    assert.deepEqual(cleared.values, { skills: "[\"Sound\"]" });
  });

  it("POST refuses view-only, unmarked, unsupported, archived, other-object and unknown fields, and writes nothing", async () => {
    const c = controller([...SELF, "People__View", "People__Edit"]);
    for (const fieldKey of [
      "oriented", "shirt", "bad_mode", "mentor", "old", "room", "nope", undefined
    ]) {
      assert.equal(((await c.saveSelf(req({ body: [{ fieldKey: "size", value: "M" }, { fieldKey, value: "2026-01-01" }] }), res)) as JsonResult).status, 400, String(fieldKey));
    }
    assert.equal(((await c.saveSelf(req({ body: [{ fieldKey: "size", value: "M" }, { fieldKey: "skills", value: ["Juggling"] }] }), res)) as JsonResult).status, 400);
    assert.equal(((await c.saveSelf(req({ body: [] }), res)) as JsonResult).status, 400);
    assert.deepEqual(await stored("person1"), []);
  });

  it("POST needs Edit Self and a person, and is refused when the church reviews profile changes", async () => {
    const body = [{ fieldKey: "size", value: "M" }];
    assert.equal(((await controller(["People__View"]).saveSelf(req({ body }), res)) as JsonResult).status, 401);
    assert.equal(((await asPerson(SELF, undefined).saveSelf(req({ body }), res)) as JsonResult).status, 401);
    approvalGroup = "g1";
    assert.equal(((await controller(SELF).saveSelf(req({ body }), res)) as JsonResult).status, 403);
    assert.deepEqual(await stored("person1"), []);
  });
});
