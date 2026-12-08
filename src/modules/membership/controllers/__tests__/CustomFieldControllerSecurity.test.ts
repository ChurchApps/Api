import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { JsonResult, TestRepos } from "../../__mocks__/CustomizationTestHarness.js";
import type { CustomField } from "../../models/index.js";

const { InMemoryMembershipDb } = await import("../../__mocks__/InMemoryMembershipDb.js");

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} } });
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });

const { CustomFieldController } = await import("../CustomFieldController.js");
const { CHURCH_ID, req, res, testRepos, testUser, wire } = await import("../../__mocks__/CustomizationTestHarness.js");

// Editing an object's fields (People Edit) must not unlock or take over restricted or pack-owned fields.
const PEOPLE = ["People__View", "People__Edit"];
const CONFIDENTIAL = [...PEOPLE, "People__View Confidential Notes"];
const ADMIN = [...CONFIDENTIAL, "Settings__Edit"];
const PERMS = { view: "MembershipApi.People.View Confidential Notes", edit: "MembershipApi.People.View Confidential Notes" };

let repos: TestRepos;
const api = (perms: string[]) => wire(new CustomFieldController(), repos, testUser(perms));
const save = (perms: string[], body: unknown) => api(perms).save(req({ body }), res) as Promise<JsonResult & CustomField>;
const seed = (keyName: string, extra: Record<string, unknown> = {}) =>
  repos.customField.save({ churchId: CHURCH_ID, entityType: "person", keyName, name: keyName, fieldType: "text", ...extra });

beforeEach(() => {
  mockDb.reset();
  repos = testRepos();
});

describe("CustomFieldController permissions and pack ownership", () => {
  it("won't strip, change or add config.permissions without Settings Edit", async () => {
    const secret = await seed("secret", { configJson: JSON.stringify({ permissions: PERMS }) });
    assert.equal((await save(CONFIDENTIAL, { id: secret.id, config: null })).status, 403);
    assert.equal((await save(CONFIDENTIAL, { id: secret.id, config: { helperText: "now public" } })).status, 403);
    assert.equal((await save(CONFIDENTIAL, { id: secret.id, configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View" } }) })).status, 403);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "Hidden", config: { permissions: PERMS } })).status, 403);
    assertObjectContains(await repos.customField.loadById(CHURCH_ID, secret.id), { configJson: JSON.stringify({ permissions: PERMS }) });
    // Same permissions, other settings: fine for someone who can edit the field.
    assert.equal((await save(CONFIDENTIAL, { id: secret.id, config: { permissions: PERMS, helperText: "Private" } })).status, undefined);
    assert.equal((await save(ADMIN, { id: secret.id, config: null })).status, undefined);
  });

  it("needs the field's own edit permission to update or archive it", async () => {
    const secret = await seed("secret", { configJson: JSON.stringify({ permissions: PERMS }) });
    assert.equal((await save(PEOPLE, { id: secret.id, name: "Renamed" })).status, 403);
    assert.equal((await save(PEOPLE, { id: secret.id, archived: true })).status, 403);
    assert.equal(((await api(PEOPLE).delete(secret.id, req(), res)) as JsonResult).status, 403);
  });

  it("resolves an item without id by (entityType, keyName), so a pack's field can't be overwritten by omitting the id", async () => {
    const owned = await seed("bg_status", { source: "manifest", packId: "safety" });
    assert.equal((await save(PEOPLE, { entityType: "person", keyName: "bg_status", name: "Hijacked", config: null })).status, 403);
    assert.equal((await save(PEOPLE, { id: owned.id, name: "Hijacked" })).status, 403);
    assertObjectContains(await repos.customField.loadById(CHURCH_ID, owned.id), { name: "bg_status", source: "manifest" });
    assert.equal((await repos.customField.loadByChurch(CHURCH_ID, "person")).length, 1);
    const updated = await save(ADMIN, { entityType: "person", keyName: "bg_status", name: "Background" });
    assertObjectContains(updated, { id: owned.id, name: "Background" });
  });

  it("archiving a pack field and purging any field need Settings Edit", async () => {
    const owned = await seed("bg_status", { source: "manifest", packId: "safety" });
    const plain = await seed("shirt");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", plain.id, "shirt", "L");
    assert.equal(((await api(PEOPLE).delete(owned.id, req(), res)) as JsonResult).status, 403);
    assert.equal(((await api(PEOPLE).delete(plain.id, req({ query: { purge: "true" } }), res)) as JsonResult).status, 403);
    assert.equal((await repos.customFieldValue.loadForField(CHURCH_ID, "person", plain.id)).length, 1);
    assert.deepEqual(await api(PEOPLE).delete(plain.id, req(), res), {});
    assert.deepEqual(await api(ADMIN).delete(plain.id, req({ query: { purge: "true" } }), res), {});
    assert.deepEqual(await repos.customFieldValue.loadForField(CHURCH_ID, "person", plain.id), []);
  });

  it("purge removes only that entity type's values", async () => {
    const gl = await repos.customField.save({ churchId: CHURCH_ID, entityType: "fund", keyName: "gl", name: "GL", fieldType: "text" });
    await repos.customFieldValue.upsert(CHURCH_ID, "fund", "f1", gl.id, "gl", "4000");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", gl.id, "gl", "stray");
    await api([...ADMIN, "Donations__View", "Donations__Edit"]).delete(gl.id, req({ query: { purge: "true" } }), res);
    assert.deepEqual(await repos.customFieldValue.loadForField(CHURCH_ID, "fund", gl.id), []);
    assert.equal((await repos.customFieldValue.loadForField(CHURCH_ID, "person", gl.id)).length, 1);
  });

  it("GET hides restricted fields unless the caller may view them or holds Settings Edit", async () => {
    await seed("shirt");
    await seed("secret", { configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes" } }) });
    const names = async (perms: string[]) => ((await api(perms).getAll(req({ query: { entityType: "person" } }), res)) as CustomField[]).map((f) => f.keyName).sort();
    assert.deepEqual(await names(PEOPLE), ["shirt"]);
    assert.deepEqual(await names(CONFIDENTIAL), ["secret", "shirt"]);
    assert.deepEqual(await names([...PEOPLE, "Settings__Edit"]), ["secret", "shirt"]);
    assert.deepEqual(((await api(PEOPLE).getAll(req(), res)) as CustomField[]).map((f) => f.keyName), ["shirt"]);
  });
});

describe("CustomFieldController input limits", () => {
  it("caps the batch, sort, config size and config keys", async () => {
    assert.equal((await save(PEOPLE, Array.from({ length: 101 }, (_, i) => ({ entityType: "person", name: `F${i}` })))).status, 400);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "A", sort: 1.5 })).status, 400);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "A", configJson: JSON.stringify({ helperText: "x".repeat(20_000) }) })).status, 400);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "A", config: { helperText: "x".repeat(20_000) } })).status, 400);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "A", config: { __proto__x: 1, onClick: "alert(1)" } })).status, 400);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "A", config: { required: "yes" } })).status, 400);
    assert.deepEqual(await repos.customField.loadByChurch(CHURCH_ID), []);
  });

  it("rejects a validation.pattern that could backtrack exponentially, or isn't a regex", async () => {
    const r1 = await save(PEOPLE, { entityType: "person", name: "Code", config: { validation: { pattern: "^(a+)+$" } } });
    assert.equal(r1.status, 400);
    assert.match(JSON.stringify(r1.obj), /pattern/);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "Code", config: { validation: { pattern: "([a-z" } } })).status, 400);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "Code", config: { validation: { pattern: "^[A-Z]{3}$" } } })).status, undefined);
  });

  it("still accepts a select created before its choices, and legacy choice text", async () => {
    assert.equal((await save(PEOPLE, { entityType: "person", name: "Pick", fieldType: "select", config: {} })).status, undefined);
    assert.equal((await save(PEOPLE, { entityType: "person", name: "Old", fieldType: "select", config: { legacyChoices: "A, B" } })).status, undefined);
  });

  it("never turns a reserved word into a key", async () => {
    const saved = await save(PEOPLE, { entityType: "person", name: "constructor" });
    assert.equal(saved.keyName, "constructor_field");
  });
});
