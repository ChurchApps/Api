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
    expect((await save(CONFIDENTIAL, { id: secret.id, config: null })).status).toBe(403);
    expect((await save(CONFIDENTIAL, { id: secret.id, config: { helperText: "now public" } })).status).toBe(403);
    expect((await save(CONFIDENTIAL, { id: secret.id, configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View" } }) })).status).toBe(403);
    expect((await save(PEOPLE, { entityType: "person", name: "Hidden", config: { permissions: PERMS } })).status).toBe(403);
    expect(await repos.customField.loadById(CHURCH_ID, secret.id)).toMatchObject({ configJson: JSON.stringify({ permissions: PERMS }) });
    // Same permissions, other settings: fine for someone who can edit the field.
    expect((await save(CONFIDENTIAL, { id: secret.id, config: { permissions: PERMS, helperText: "Private" } })).status).toBeUndefined();
    expect((await save(ADMIN, { id: secret.id, config: null })).status).toBeUndefined();
  });

  it("needs the field's own edit permission to update or archive it", async () => {
    const secret = await seed("secret", { configJson: JSON.stringify({ permissions: PERMS }) });
    expect((await save(PEOPLE, { id: secret.id, name: "Renamed" })).status).toBe(403);
    expect((await save(PEOPLE, { id: secret.id, archived: true })).status).toBe(403);
    expect(((await api(PEOPLE).delete(secret.id, req(), res)) as JsonResult).status).toBe(403);
  });

  it("resolves an item without id by (entityType, keyName), so a pack's field can't be overwritten by omitting the id", async () => {
    const owned = await seed("bg_status", { source: "manifest", packId: "safety" });
    expect((await save(PEOPLE, { entityType: "person", keyName: "bg_status", name: "Hijacked", config: null })).status).toBe(403);
    expect((await save(PEOPLE, { id: owned.id, name: "Hijacked" })).status).toBe(403);
    expect(await repos.customField.loadById(CHURCH_ID, owned.id)).toMatchObject({ name: "bg_status", source: "manifest" });
    expect(await repos.customField.loadByChurch(CHURCH_ID, "person")).toHaveLength(1);
    const updated = await save(ADMIN, { entityType: "person", keyName: "bg_status", name: "Background" });
    expect(updated).toMatchObject({ id: owned.id, name: "Background" });
  });

  it("archiving a pack field and purging any field need Settings Edit", async () => {
    const owned = await seed("bg_status", { source: "manifest", packId: "safety" });
    const plain = await seed("shirt");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", plain.id, "shirt", "L");
    expect(((await api(PEOPLE).delete(owned.id, req(), res)) as JsonResult).status).toBe(403);
    expect(((await api(PEOPLE).delete(plain.id, req({ query: { purge: "true" } }), res)) as JsonResult).status).toBe(403);
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", plain.id)).toHaveLength(1);
    expect(await api(PEOPLE).delete(plain.id, req(), res)).toEqual({});
    expect(await api(ADMIN).delete(plain.id, req({ query: { purge: "true" } }), res)).toEqual({});
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", plain.id)).toEqual([]);
  });

  it("purge removes only that entity type's values", async () => {
    const gl = await repos.customField.save({ churchId: CHURCH_ID, entityType: "fund", keyName: "gl", name: "GL", fieldType: "text" });
    await repos.customFieldValue.upsert(CHURCH_ID, "fund", "f1", gl.id, "gl", "4000");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", gl.id, "gl", "stray");
    await api([...ADMIN, "Donations__View", "Donations__Edit"]).delete(gl.id, req({ query: { purge: "true" } }), res);
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "fund", gl.id)).toEqual([]);
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", gl.id)).toHaveLength(1);
  });

  it("GET hides restricted fields unless the caller may view them or holds Settings Edit", async () => {
    await seed("shirt");
    await seed("secret", { configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes" } }) });
    const names = async (perms: string[]) => ((await api(perms).getAll(req({ query: { entityType: "person" } }), res)) as CustomField[]).map((f) => f.keyName).sort();
    expect(await names(PEOPLE)).toEqual(["shirt"]);
    expect(await names(CONFIDENTIAL)).toEqual(["secret", "shirt"]);
    expect(await names([...PEOPLE, "Settings__Edit"])).toEqual(["secret", "shirt"]);
    expect(((await api(PEOPLE).getAll(req(), res)) as CustomField[]).map((f) => f.keyName)).toEqual(["shirt"]);
  });
});

describe("CustomFieldController input limits", () => {
  it("caps the batch, sort, config size and config keys", async () => {
    expect((await save(PEOPLE, Array.from({ length: 101 }, (_, i) => ({ entityType: "person", name: `F${i}` })))).status).toBe(400);
    expect((await save(PEOPLE, { entityType: "person", name: "A", sort: 1.5 })).status).toBe(400);
    expect((await save(PEOPLE, { entityType: "person", name: "A", configJson: JSON.stringify({ helperText: "x".repeat(20_000) }) })).status).toBe(400);
    expect((await save(PEOPLE, { entityType: "person", name: "A", config: { helperText: "x".repeat(20_000) } })).status).toBe(400);
    expect((await save(PEOPLE, { entityType: "person", name: "A", config: { __proto__x: 1, onClick: "alert(1)" } })).status).toBe(400);
    expect((await save(PEOPLE, { entityType: "person", name: "A", config: { required: "yes" } })).status).toBe(400);
    expect(await repos.customField.loadByChurch(CHURCH_ID)).toEqual([]);
  });

  it("rejects a validation.pattern that could backtrack exponentially, or isn't a regex", async () => {
    const r1 = await save(PEOPLE, { entityType: "person", name: "Code", config: { validation: { pattern: "^(a+)+$" } } });
    expect(r1.status).toBe(400);
    expect(JSON.stringify(r1.obj)).toMatch(/pattern/);
    expect((await save(PEOPLE, { entityType: "person", name: "Code", config: { validation: { pattern: "([a-z" } } })).status).toBe(400);
    expect((await save(PEOPLE, { entityType: "person", name: "Code", config: { validation: { pattern: "^[A-Z]{3}$" } } })).status).toBeUndefined();
  });

  it("still accepts a select created before its choices, and legacy choice text", async () => {
    expect((await save(PEOPLE, { entityType: "person", name: "Pick", fieldType: "select", config: {} })).status).toBeUndefined();
    expect((await save(PEOPLE, { entityType: "person", name: "Old", fieldType: "select", config: { legacyChoices: "A, B" } })).status).toBeUndefined();
  });

  it("never turns a reserved word into a key", async () => {
    const saved = await save(PEOPLE, { entityType: "person", name: "constructor" });
    expect(saved.keyName).toBe("constructor_field");
  });
});
