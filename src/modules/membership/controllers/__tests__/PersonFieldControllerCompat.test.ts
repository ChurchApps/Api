import "reflect-metadata";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} }));
jest.mock("../MembershipBaseController", () => ({ MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../helpers/index", () => ({ Permissions: { people: { view: { contentType: "People", action: "View" }, edit: { contentType: "People", action: "Edit" } } } }));

import { PersonFieldController } from "../PersonFieldController";
import { PersonFieldValueController } from "../PersonFieldValueController";
import { CustomFieldValueController } from "../CustomFieldValueController";
import { CHURCH_ID, req, res, testRepos, testUser, wire, type JsonResult, type TestRepos } from "../../__mocks__/CustomizationTestHarness";
import type { CustomFieldValue, PersonField, PersonFieldValue } from "../../models";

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
    expect(all).toEqual([{ id: saved.id, churchId: CHURCH_ID, name: "Member Class", fieldType: "Multiple Choice", choices, sort: 1 }]);
    expect(await repos.customField.loadById(CHURCH_ID, saved.id)).toMatchObject({ entityType: "person", fieldType: "select", keyName: "member_class" });
  });

  it("values saved through /personfieldvalues are visible to /customfieldvalues and back", async () => {
    const [field] = (await fieldsApi().save(req({ body: [{ name: "Baptized", fieldType: "Yes/No" }] }) as never, res)) as PersonField[];
    const saved = (await valuesApi().save(req({ body: [{ personId: "p1", fieldId: field.id, value: "true" }] }) as never, res)) as PersonFieldValue[];
    expect(saved).toEqual([{ id: expect.any(String), churchId: CHURCH_ID, personId: "p1", fieldId: field.id, value: "true" }]);

    const generic = wire(new CustomFieldValueController(), repos, testUser(PEOPLE));
    expect(((await generic.getForEntity("person", "p1", req(), res)) as CustomFieldValue[]).map((v) => [v.fieldKey, v.value])).toEqual([["baptized", "true"]]);
    await generic.save(req({ body: [{ entityType: "person", entityId: "p1", fieldKey: "baptized", value: "false" }] }), res);
    expect(((await valuesApi().getForPerson("p1", req(), res)) as PersonFieldValue[])[0].value).toBe("false");
    expect(((await valuesApi().getForField(field.id, req(), res)) as PersonFieldValue[]).map((v) => v.personId)).toEqual(["p1"]);
  });

  it("a blank value clears it and deleting a field removes its values", async () => {
    const [field] = (await fieldsApi().save(req({ body: [{ name: "Shirt", fieldType: "Textbox" }] }) as never, res)) as PersonField[];
    await valuesApi().save(req({ body: [{ personId: "p1", fieldId: field.id, value: "L" }, { personId: "p2", fieldId: field.id, value: "M" }] }) as never, res);
    expect(await valuesApi().save(req({ body: [{ personId: "p1", fieldId: field.id, value: "" }] }) as never, res)).toEqual([]);
    await fieldsApi().delete(field.id, req(), res);
    expect(await fieldsApi().getAll(req(), res)).toEqual([]);
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", field.id)).toEqual([]);
  });

  it("keeps the legacy People permission checks", async () => {
    expect(((await fieldsApi([]).getAll(req(), res)) as JsonResult).status).toBe(401);
    expect(((await valuesApi(["People__View"]).save(req({ body: [] }) as never, res)) as JsonResult).status).toBe(401);
  });
});
