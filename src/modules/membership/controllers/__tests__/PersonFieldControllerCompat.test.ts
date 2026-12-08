import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb.js";
import type { JsonResult, TestRepos } from "../../__mocks__/CustomizationTestHarness.js";
import type { CustomFieldValue, PersonField, PersonFieldValue } from "../../models/index.js";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} } });
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { people: { view: { contentType: "People", action: "View" }, edit: { contentType: "People", action: "Edit" } } } } });

const { PersonFieldController } = await import("../PersonFieldController.js");
const { PersonFieldValueController } = await import("../PersonFieldValueController.js");
const { CustomFieldValueController } = await import("../CustomFieldValueController.js");
const { CHURCH_ID, req, res, testRepos, testUser, wire } = await import("../../__mocks__/CustomizationTestHarness.js");

const PEOPLE = ["People__View", "People__Edit"];
let repos: TestRepos;
const fieldsApi = (perms = PEOPLE) => wire(new PersonFieldController(), repos, testUser(perms));
const valuesApi = (perms = PEOPLE) => wire(new PersonFieldValueController(), repos, testUser(perms));

beforeEach(() => {
  mockDb.reset();
  repos = testRepos();
});

describe("/membership/personfields and /personfieldvalues on the unified tables", () => {
  it("round-trips fields in the legacy shape", async () => {
    const choices = JSON.stringify([{ value: "Y", text: "Yes" }]);
    const [saved] = (await fieldsApi().save(req({ body: [{ name: "Member Class", fieldType: "Multiple Choice", choices, sort: 1 }] }) as never, res)) as PersonField[];
    const all = (await fieldsApi().getAll(req(), res)) as PersonField[];
    assert.deepEqual(all, [{ id: saved.id, churchId: CHURCH_ID, name: "Member Class", fieldType: "Multiple Choice", choices, sort: 1 }]);
    assertObjectContains(await repos.customField.loadById(CHURCH_ID, saved.id), { entityType: "person", fieldType: "select", keyName: "member_class" });
  });

  it("values saved through /personfieldvalues are visible to /customfieldvalues and back", async () => {
    const [field] = (await fieldsApi().save(req({ body: [{ name: "Baptized", fieldType: "Yes/No" }] }) as never, res)) as PersonField[];
    const saved = (await valuesApi().save(req({ body: [{ personId: "p1", fieldId: field.id, value: "true" }] }) as never, res)) as PersonFieldValue[];
    // expect.any(String) id: check its type, then compare the whole row.
    assert.equal(typeof saved[0]?.id, "string");
    assert.deepEqual(saved, [{ id: saved[0].id, churchId: CHURCH_ID, personId: "p1", fieldId: field.id, value: "true" }]);

    const generic = wire(new CustomFieldValueController(), repos, testUser(PEOPLE));
    assert.deepEqual(((await generic.getForEntity("person", "p1", req(), res)) as CustomFieldValue[]).map((v) => [v.fieldKey, v.value]), [["baptized", "true"]]);
    await generic.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "baptized", value: "false" }] }), res);
    assert.equal(((await valuesApi().getForPerson("p1", req(), res)) as PersonFieldValue[])[0].value, "false");
    assert.deepEqual(((await valuesApi().getForField(field.id, req(), res)) as PersonFieldValue[]).map((v) => v.personId), ["p1"]);
  });

  it("a blank value clears it and deleting a field removes its values", async () => {
    const [field] = (await fieldsApi().save(req({ body: [{ name: "Shirt", fieldType: "Textbox" }] }) as never, res)) as PersonField[];
    await valuesApi().save(req({ body: [{ personId: "p1", fieldId: field.id, value: "L" }, { personId: "p2", fieldId: field.id, value: "M" }] }) as never, res);
    assert.deepEqual(await valuesApi().save(req({ body: [{ personId: "p1", fieldId: field.id, value: "" }] }) as never, res), []);
    await fieldsApi().delete(field.id, req(), res);
    assert.deepEqual(await fieldsApi().getAll(req(), res), []);
    assert.deepEqual(await repos.customFieldValue.loadForField(CHURCH_ID, "person", field.id), []);
  });

  it("keeps the legacy People permission checks", async () => {
    assert.equal(((await fieldsApi([]).getAll(req(), res)) as JsonResult).status, 401);
    assert.equal(((await valuesApi(["People__View"]).save(req({ body: [] }) as never, res)) as JsonResult).status, 401);
  });
});
