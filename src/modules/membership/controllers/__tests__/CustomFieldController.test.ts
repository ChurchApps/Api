import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb.js";
import type { JsonResult, TestRepos } from "../../__mocks__/CustomizationTestHarness.js";
import type { CustomField } from "../../models/index.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} } });
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });

const { CustomFieldController } = await import("../CustomFieldController.js");
const { CHURCH_ID, req, res, testRepos, testUser, wire } = await import("../../__mocks__/CustomizationTestHarness.js");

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
    const { id, ...rest } = saved;
    assert.equal(typeof id, "string");
    assert.deepEqual(rest, {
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
    assert.deepEqual([a.keyName, b.keyName, b.fieldType], ["shirt", "gl_code", "text"]);
    const [updated] = (await c.save(req({ body: [{ id: a.id, name: "Shirt Size", fieldType: "select", config: { choices: ["S", "M"] } }] }), res)) as CustomField[];
    assertObjectContains(updated, { id: a.id, entityType: "person", keyName: "shirt", name: "Shirt Size", fieldType: "select", config: { choices: ["S", "M"] } });
  });

  it("checks edit permission per entityType and rejects bad input before writing anything", async () => {
    const c = controller(PEOPLE);
    const denied = (await c.save(req({ body: [{ entityType: "person", name: "Ok" }, { entityType: "fund", name: "No" }] }), res)) as JsonResult;
    assert.equal(denied.status, 401);
    assert.deepEqual(await repos.customField.loadByChurch(CHURCH_ID), []);
    assert.equal(((await c.save(req({ body: { entityType: "spaceship", name: "x" } }), res)) as JsonResult).status, 400);
    assert.equal(((await c.save(req({ body: { entityType: "person", name: "x", fieldType: "Textbox" } }), res)) as JsonResult).status, 400);
    assert.equal(((await c.save(req({ body: { entityType: "person", fieldType: "text" } }), res)) as JsonResult).status, 400);
    assert.equal(((await c.save(req({ body: { entityType: "person", name: "x", configJson: "[1]" } }), res)) as JsonResult).status, 400);
  });

  it("won't move a field to another entityType", async () => {
    const c = controller([...PEOPLE, ...GIVING]);
    const f = (await c.save(req({ body: { entityType: "person", name: "A" } }), res)) as CustomField;
    assert.equal(((await c.save(req({ body: { id: f.id, entityType: "fund", name: "A" } }), res)) as JsonResult).status, 400);
  });

  it("GET filters by entityType with its view permission, or returns every type the caller can view", async () => {
    await controller([...PEOPLE, ...GIVING]).save(req({ body: [{ entityType: "person", name: "P" }, { entityType: "fund", name: "F" }] }), res);
    const peopleOnly = controller(["People__View"]);
    assert.deepEqual(((await peopleOnly.getAll(req({ query: { entityType: "person" } }), res)) as CustomField[]).map((f) => f.name), ["P"]);
    assert.equal(((await peopleOnly.getAll(req({ query: { entityType: "fund" } }), res)) as JsonResult).status, 401);
    assert.deepEqual(((await peopleOnly.getAll(req(), res)) as CustomField[]).map((f) => f.entityType), ["person"]);
    assert.deepEqual(((await controller(["MembershipApi_People__View", ...GIVING]).getAll(req(), res)) as CustomField[]).map((f) => f.entityType).sort(), ["fund"]);
    assert.deepEqual(await controller([]).getAll(req(), res), []);
  });

  it("needs Settings Edit to mark a field for the member app or change the mark", async () => {
    const field = await repos.customField.save({ churchId: CHURCH_ID, entityType: "person", keyName: "size", name: "Size", fieldType: "text", configJson: JSON.stringify({ memberApp: "view" }) });
    const c = controller(PEOPLE);
    const denied = [
      { id: field.id, config: null as object | null },
      { id: field.id, configJson: JSON.stringify({ memberApp: "edit" }) },
      { entityType: "person", name: "New", fieldType: "text", config: { memberApp: "edit" } }
    ];
    for (const body of denied) assert.equal(((await c.save(req({ body }), res)) as JsonResult).status, 403, JSON.stringify(body));
    assert.equal((await repos.customField.loadById(CHURCH_ID, field.id)).configJson, JSON.stringify({ memberApp: "view" }));
    const cleared = (await controller([...PEOPLE, "Settings__Edit"]).save(req({ body: denied[0] }), res)) as CustomField;
    assert.equal(cleared.configJson, null);
  });

  it("DELETE archives by default (values kept) and purges with ?purge=true (Settings Edit)", async () => {
    const c = controller(PEOPLE);
    const f = (await c.save(req({ body: { entityType: "person", name: "Temp" } }), res)) as CustomField;
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", f.id, f.keyName, "x");

    assert.deepEqual(await c.delete(f.id, req(), res), {});
    assert.deepEqual(await c.getAll(req({ query: { entityType: "person" } }), res), []);
    assert.equal(((await c.getAll(req({ query: { entityType: "person", includeArchived: "true" } }), res)) as CustomField[])[0].archived, true);
    assert.equal((await repos.customFieldValue.loadForField(CHURCH_ID, "person", f.id)).length, 1);

    assert.equal(((await c.delete(f.id, req({ query: { purge: "true" } }), res)) as JsonResult).status, 403);
    await controller([...PEOPLE, "Settings__Edit"]).delete(f.id, req({ query: { purge: "true" } }), res);
    assert.equal(await repos.customField.loadById(CHURCH_ID, f.id), null);
    assert.deepEqual(await repos.customFieldValue.loadForField(CHURCH_ID, "person", f.id), []);
  });

  it("DELETE needs the field's entity edit permission and is church-scoped", async () => {
    const f = (await controller(GIVING).save(req({ body: { entityType: "fund", name: "GL" } }), res)) as CustomField;
    assert.equal(((await controller(PEOPLE).delete(f.id, req(), res)) as JsonResult).status, 401);
    const otherChurch = wire(new CustomFieldController(), repos, testUser(GIVING, "church2"));
    assert.equal(((await otherChurch.delete(f.id, req(), res)) as JsonResult).status, 404);
    assert.equal((await repos.customField.loadById(CHURCH_ID, f.id)).archived, false);
  });
});
