import "reflect-metadata";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} }));
jest.mock("../MembershipBaseController", () => ({ MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../helpers/index", () => ({
  Permissions: {
    people: { view: { contentType: "People", action: "View" }, edit: { contentType: "People", action: "Edit" } },
    settings: { edit: { contentType: "Settings", action: "Edit" } }
  }
}));

import { PersonFieldController } from "../PersonFieldController";
import { PersonFieldValueController } from "../PersonFieldValueController";
import { CHURCH_ID, req, res, testRepos, testUser, wire, type JsonResult, type TestRepos } from "../../__mocks__/CustomizationTestHarness";
import type { PersonField, PersonFieldValue } from "../../models";

// The legacy /personfields and /personfieldvalues routes sit on the unified tables: they must not reach
// non-person fields, nor get around a field's config.permissions or pack ownership.
const PEOPLE = ["People__View", "People__Edit"];
const CONFIDENTIAL = [...PEOPLE, "People__View Confidential Notes"];
const ADMIN = [...CONFIDENTIAL, "Settings__Edit"];
const RESTRICTED = JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes", edit: "MembershipApi.People.View Confidential Notes" } });

let repos: TestRepos;
const fieldsApi = (perms = PEOPLE) => wire(new PersonFieldController(), repos, testUser(perms));
const valuesApi = (perms = PEOPLE) => wire(new PersonFieldValueController(), repos, testUser(perms));
const field = (entityType: string, keyName: string, extra: Record<string, unknown> = {}) =>
  repos.customField.save({ churchId: CHURCH_ID, entityType, keyName, name: keyName, fieldType: "text", ...extra });

beforeEach(() => {
  mockDb.reset();
  repos = testRepos();
});

describe("/membership/personfields security", () => {
  it("DELETE refuses a non-person field id and never touches its values", async () => {
    const gl = await field("fund", "gl_code");
    await repos.customFieldValue.upsert(CHURCH_ID, "fund", "fund1", gl.id, "gl_code", "4000");
    expect(((await fieldsApi().delete(gl.id, req(), res)) as JsonResult).status).toBe(404);
    expect(await repos.customField.loadById(CHURCH_ID, gl.id)).not.toBeNull();
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "fund", gl.id)).toHaveLength(1);
  });

  it("DELETE of a pack-owned field needs Settings Edit and archives it instead of deleting", async () => {
    const owned = await field("person", "bg_status", { source: "manifest", packId: "safety" });
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", owned.id, "bg_status", "Cleared");
    expect(((await fieldsApi().delete(owned.id, req(), res)) as JsonResult).status).toBe(403);
    expect(await fieldsApi(ADMIN).delete(owned.id, req(), res)).toEqual({});
    expect(await repos.customField.loadById(CHURCH_ID, owned.id)).toMatchObject({ archived: true });
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", owned.id)).toHaveLength(1);
  });

  it("DELETE of a permission-restricted field needs the field's permission and Settings Edit", async () => {
    const secret = await field("person", "secret", { configJson: RESTRICTED });
    expect(((await fieldsApi(PEOPLE).delete(secret.id, req(), res)) as JsonResult).status).toBe(403);
    expect(((await fieldsApi(CONFIDENTIAL).delete(secret.id, req(), res)) as JsonResult).status).toBe(403);
    expect(await fieldsApi(ADMIN).delete(secret.id, req(), res)).toEqual({});
    expect(await repos.customField.loadById(CHURCH_ID, secret.id)).toBeNull();
  });

  it("GET hides fields whose view permission the caller lacks", async () => {
    await field("person", "shirt");
    await field("person", "secret", { configJson: RESTRICTED });
    expect(((await fieldsApi(PEOPLE).getAll(req(), res)) as PersonField[]).map((f) => f.name)).toEqual(["shirt"]);
    expect(((await fieldsApi(CONFIDENTIAL).getAll(req(), res)) as PersonField[]).map((f) => f.name).sort()).toEqual(["secret", "shirt"]);
  });

  it("POST ignores client ids: an unknown id creates a fresh field, another church's id is never touched", async () => {
    await repos.customField.save({ churchId: "other", entityType: "person", keyName: "theirs", name: "Theirs", fieldType: "text" });
    const theirs = await repos.customField.loadByKey("other", "person", "theirs");
    const [created] = (await fieldsApi().save(req({ body: [{ id: theirs.id, name: "Mine" }] }) as never, res)) as PersonField[];
    expect(created.id).not.toBe(theirs.id);
    expect(await repos.customField.loadById("other", theirs.id)).toMatchObject({ name: "Theirs" });
    const [fresh] = (await fieldsApi().save(req({ body: [{ id: "chosen-id", name: "Picked" }] }) as never, res)) as PersonField[];
    expect(fresh.id).not.toBe("chosen-id");
  });

  it("POST validates the body, caps the batch and creates sequentially with unique keys", async () => {
    expect(((await fieldsApi().save(req({ body: { name: "x" } }) as never, res)) as JsonResult).status).toBe(400);
    expect(((await fieldsApi().save(req({ body: Array.from({ length: 101 }, () => ({ name: "x" })) }) as never, res)) as JsonResult).status).toBe(400);
    await fieldsApi().save(req({ body: [{ name: "Shirt" }, { name: "Shirt" }, { name: "Shirt" }] }) as never, res);
    expect((await repos.customField.loadByChurch(CHURCH_ID, "person")).map((f) => f.keyName).sort()).toEqual(["shirt", "shirt_2", "shirt_3"]);
  });

  it("POST can't modify a pack-owned or restricted field without Settings Edit", async () => {
    const owned = await field("person", "bg_status", { source: "manifest", packId: "safety" });
    const secret = await field("person", "secret", { configJson: RESTRICTED });
    expect(((await fieldsApi(CONFIDENTIAL).save(req({ body: [{ id: owned.id, name: "Hijacked" }] }) as never, res)) as JsonResult).status).toBe(403);
    expect(((await fieldsApi(CONFIDENTIAL).save(req({ body: [{ id: secret.id, name: "Renamed" }] }) as never, res)) as JsonResult).status).toBe(403);
    expect(await repos.customField.loadById(CHURCH_ID, owned.id)).toMatchObject({ name: "bg_status" });
    await fieldsApi(ADMIN).save(req({ body: [{ id: secret.id, name: "Renamed" }] }) as never, res);
    expect(await repos.customField.loadById(CHURCH_ID, secret.id)).toMatchObject({ name: "Renamed", configJson: RESTRICTED });
  });
});

describe("/membership/personfieldvalues security", () => {
  it("hides restricted values on getForPerson and refuses getForField", async () => {
    const shirt = await field("person", "shirt");
    const secret = await field("person", "secret", { configJson: RESTRICTED });
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", shirt.id, "shirt", "L");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", secret.id, "secret", "x");
    expect(((await valuesApi(PEOPLE).getForPerson("p1", req(), res)) as PersonFieldValue[]).map((v) => v.value)).toEqual(["L"]);
    expect(((await valuesApi(CONFIDENTIAL).getForPerson("p1", req(), res)) as PersonFieldValue[]).map((v) => v.value).sort()).toEqual(["L", "x"]);
    expect(((await valuesApi(PEOPLE).getForField(secret.id, req(), res)) as JsonResult).status).toBe(403);
    expect(await valuesApi(CONFIDENTIAL).getForField(secret.id, req(), res)).toHaveLength(1);
  });

  it("getForField never returns another entity type's values", async () => {
    const gl = await field("fund", "gl_code");
    await repos.customFieldValue.upsert(CHURCH_ID, "fund", "fund1", gl.id, "gl_code", "4000");
    expect(await valuesApi().getForField(gl.id, req(), res)).toEqual([]);
  });

  it("save enforces edit permission, the field's entity type, value validation and the batch cap", async () => {
    const age = await field("person", "age", { fieldType: "number" });
    const secret = await field("person", "secret", { configJson: RESTRICTED });
    const gl = await field("fund", "gl_code");
    const save = (perms: string[], body: unknown) => valuesApi(perms).save(req({ body }) as never, res) as Promise<JsonResult>;
    expect((await save(PEOPLE, [{ personId: "p1", fieldId: secret.id, value: "x" }])).status).toBe(403);
    expect((await save(PEOPLE, [{ personId: "fund1", fieldId: gl.id, value: "x" }])).status).toBe(400);
    expect((await save(PEOPLE, [{ personId: "p1", fieldId: age.id, value: "abc" }])).status).toBe(400);
    expect((await save(PEOPLE, { personId: "p1", fieldId: age.id, value: "1" })).status).toBe(400);
    expect((await save(PEOPLE, Array.from({ length: 1001 }, () => ({ personId: "p1", fieldId: age.id, value: "1" })))).status).toBe(400);
    expect(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", "p1")).toEqual([]);
    expect(await repos.customFieldValue.loadForEntity(CHURCH_ID, "fund", "fund1")).toEqual([]);
  });

  it("save loads every field in one query, batches the writes and returns only visible rows", async () => {
    const shirt = await field("person", "shirt");
    const age = await field("person", "age", { fieldType: "number" });
    await field("person", "secret", { configJson: RESTRICTED });
    const loadByIds = jest.spyOn(repos.customField, "loadByIds");
    const upsertMany = jest.spyOn(repos.customFieldValue, "upsertMany");
    mockDb.log = [];
    const result = (await valuesApi().save(req({
      body: [
        { personId: "p1", fieldId: shirt.id, value: "M" },
        { personId: "p2", fieldId: shirt.id, value: "S" },
        { personId: "p1", fieldId: age.id, value: "40" }
      ]
    }) as never, res)) as PersonFieldValue[];
    expect(loadByIds).toHaveBeenCalledTimes(1);
    expect(upsertMany).toHaveBeenCalledTimes(1);
    expect(mockDb.log.filter((q) => q.kind === "insert")).toEqual([{ kind: "insert", table: "customFieldValues", rows: 3 }]);
    expect(result.map((v) => `${v.personId}:${v.value}`).sort()).toEqual(["p1:40", "p1:M", "p2:S"]);
  });

  it("a blank value clears the row (upsert and legacy save alike)", async () => {
    const shirt = await field("person", "shirt");
    await valuesApi().save(req({ body: [{ personId: "p1", fieldId: shirt.id, value: "M" }] }) as never, res);
    await valuesApi().save(req({ body: [{ personId: "p1", fieldId: shirt.id, value: "" }] }) as never, res);
    expect(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", "p1")).toEqual([]);

    await repos.personFieldValue.upsert(CHURCH_ID, "p1", shirt.id, "L");
    const [row] = await repos.personFieldValue.loadForPerson(CHURCH_ID, "p1");
    await repos.personFieldValue.save({ id: row.id, churchId: CHURCH_ID, personId: "p1", fieldId: shirt.id, value: "" });
    expect(await repos.customFieldValue.loadForEntity(CHURCH_ID, "person", "p1")).toEqual([]);
  });
});
