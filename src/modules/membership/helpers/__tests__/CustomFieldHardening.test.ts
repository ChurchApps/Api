import "reflect-metadata";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) } }));

import { CustomFieldHelper } from "../CustomFieldHelper";
import { CustomFieldPermissionHelper as Perm } from "../CustomFieldPermissionHelper";
import { CustomFieldValueRepo } from "../../repositories/CustomFieldValueRepo";
import { CustomFieldRepo } from "../../repositories/CustomFieldRepo";
import { testUser } from "../../__mocks__/CustomizationTestHarness";
import type { CustomField } from "../../models";

const C = "church1";
beforeEach(() => mockDb.reset());

describe("CustomFieldHelper reserved keys", () => {
  it("never slugs to, or accepts, a reserved object key", () => {
    expect(CustomFieldHelper.slugify("Constructor")).toBe("constructor_field");
    expect(CustomFieldHelper.slugify("prototype")).toBe("prototype_field");
    expect(CustomFieldHelper.slugify("__proto__")).toBe("proto");
    expect(CustomFieldHelper.isValidKey("constructor")).toBe(false);
    expect(CustomFieldHelper.isValidKey("prototype")).toBe(false);
    expect(CustomFieldHelper.isValidKey("shirt_size")).toBe(true);
  });
});

describe("CustomFieldHelper.validateValue links and references", () => {
  const f = (fieldType: string) => ({ fieldType } as CustomField);
  it("accepts only https:// links or in-app /paths for url and file fields", () => {
    for (const type of ["url", "file"]) {
      expect(CustomFieldHelper.validateValue(f(type), "https://example.org/a.pdf")).toBeNull();
      expect(CustomFieldHelper.validateValue(f(type), "/people/p1")).toBeNull();
      for (const bad of [
        "javascript:alert(1)", "data:text/html,x", "http://example.org", "//evil.example", "/\\evil.example", "https://exa mple.org", "mailto:a@b.c", "https://user:pw@example.org", "ftp://x"
      ]) {
        expect(CustomFieldHelper.validateValue(f(type), bad)).toMatch(/https/);
      }
    }
  });

  it("accepts only record ids for personRef, groupRef and fundRef", () => {
    for (const type of ["personRef", "groupRef", "fundRef"]) {
      expect(CustomFieldHelper.validateValue(f(type), "AbC-12_x")).toBeNull();
      expect(CustomFieldHelper.validateValue(f(type), "../p1")).toMatch(/id/);
      expect(CustomFieldHelper.validateValue(f(type), "x".repeat(37))).toMatch(/id/);
      expect(CustomFieldHelper.validateValue(f(type), "p1; DROP TABLE")).toMatch(/id/);
    }
  });
});

describe("CustomFieldPermissionHelper across APIs", () => {
  const SETTINGS = "MembershipApi.Settings.Edit";
  it("lets real (bare-key) tokens through, as Permissions.settings.edit does everywhere else", () => {
    expect(Perm.hasPermission(testUser(["Settings__Edit"]) as never, SETTINGS)).toBe(true);
    expect(Perm.hasPermission(testUser(["People__Edit"]) as never, SETTINGS)).toBe(false);
  });

  it("doesn't let another API's Settings/Content/Services key pass in an api-qualified token", () => {
    expect(Perm.hasPermission(testUser(["AttendanceApi_Settings__Edit"]) as never, SETTINGS)).toBe(false);
    expect(Perm.hasPermission(testUser(["AttendanceApi_Settings__Edit", "Settings__Edit"]) as never, SETTINGS)).toBe(false);
    expect(Perm.hasPermission(testUser(["MembershipApi_Settings__Edit"]) as never, SETTINGS)).toBe(true);
    expect(Perm.hasPermission(testUser(["GivingApi_Settings__Edit", "ContentApi_Content__Edit"]) as never, "ContentApi.Content.Edit")).toBe(true);
    expect(Perm.hasPermission(testUser(["AttendanceApi_Services__Edit"]) as never, "AttendanceApi.Services.Edit")).toBe(true);
  });

  it("keeps the bare fallback for content types only one API defines", () => {
    expect(Perm.hasPermission(testUser(["AttendanceApi_Attendance__View", "People__Edit"]) as never, "MembershipApi.People.Edit")).toBe(true);
  });
});

describe("CustomFieldValueRepo.upsertMany", () => {
  const repo = new CustomFieldValueRepo();
  it("writes many values in one multi-row upsert and one delete per entity, with no read-back", async () => {
    await repo.upsertMany(C, [
      { entityType: "person", entityId: "p1", fieldId: "a", fieldKey: "a", value: "1" },
      { entityType: "person", entityId: "p1", fieldId: "b", fieldKey: "b", value: true },
      { entityType: "person", entityId: "p2", fieldId: "a", fieldKey: "a", value: ["x"] }
    ]);
    expect(mockDb.log).toEqual([{ kind: "insert", table: "customFieldValues", rows: 3 }]);

    mockDb.log = [];
    await repo.upsertMany(C, [
      { entityType: "person", entityId: "p1", fieldId: "a", fieldKey: "a", value: "2" },
      { entityType: "person", entityId: "p1", fieldId: "b", fieldKey: "b", value: "" },
      { entityType: "person", entityId: "p2", fieldId: "a", fieldKey: "a", value: null }
    ]);
    expect(mockDb.log.map((q) => q.kind).sort()).toEqual(["delete", "delete", "insert"]);
    expect((await repo.loadForEntities(C, "person", ["p1", "p2"])).map((v) => `${v.entityId}.${v.fieldId}=${v.value}`)).toEqual(["p1.a=2"]);
  });

  it("chunks large batches at 500 rows and keeps the last write to the same value", async () => {
    const items = Array.from({ length: 1001 }, (_, i) => ({ entityType: "person", entityId: `p${i}`, fieldId: "a", fieldKey: "a", value: String(i) }));
    items.push({ entityType: "person", entityId: "p0", fieldId: "a", fieldKey: "a", value: "last" });
    await repo.upsertMany(C, items);
    expect(mockDb.log.map((q) => q.rows)).toEqual([500, 500, 1]);
    expect((await repo.loadForEntity(C, "person", "p0"))[0].value).toBe("last");
  });

  it("single upsert no longer reads the row back", async () => {
    await repo.upsert(C, "person", "p1", "a", "a", "x");
    await repo.upsert(C, "person", "p1", "a", "a", "y");
    expect(mockDb.log.filter((q) => q.kind === "select")).toEqual([]);
    expect((await repo.loadForEntity(C, "person", "p1"))[0].value).toBe("y");
  });
});

describe("CustomFieldRepo concurrency", () => {
  it("retries an auto-made key a concurrent create took first", async () => {
    const repo = new CustomFieldRepo();
    const insertInto = mockDb.insertInto.bind(mockDb);
    let raced = false;
    jest.spyOn(mockDb, "insertInto").mockImplementation((table: string) => {
      if (table === "customFields" && !raced) {
        raced = true;
        // Another request creates "shirt" between our key check and our insert.
        mockDb.rows("customFields").push({ id: "other", churchId: C, entityType: "person", keyName: "shirt", name: "Shirt", fieldType: "text", archived: false, sort: 0 });
      }
      return insertInto(table);
    });
    const saved = await repo.save({ churchId: C, entityType: "person", name: "Shirt" });
    expect(saved.keyName).toBe("shirt_2");
  });

  it("renames a key on that entity type's values only", async () => {
    const repo = new CustomFieldRepo();
    const values = new CustomFieldValueRepo();
    const f = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt" });
    await values.upsert(C, "person", "p1", f.id, "shirt", "L");
    await values.upsert(C, "fund", "x1", f.id, "stray", "keep");
    await repo.save({ id: f.id, churchId: C, keyName: "tee" });
    expect((await values.loadForEntity(C, "person", "p1"))[0].fieldKey).toBe("tee");
    expect((await values.loadForEntity(C, "fund", "x1"))[0].fieldKey).toBe("stray");
  });
});
