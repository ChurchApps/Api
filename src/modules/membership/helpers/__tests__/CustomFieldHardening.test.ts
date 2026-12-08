import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb.js";
import type { CustomField } from "../../models/index.js";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) } } });

const { CustomFieldHelper } = await import("../CustomFieldHelper.js");
const { CustomFieldPermissionHelper: Perm } = await import("../CustomFieldPermissionHelper.js");
const { CustomFieldValueRepo } = await import("../../repositories/CustomFieldValueRepo.js");
const { CustomFieldRepo } = await import("../../repositories/CustomFieldRepo.js");
const { testUser } = await import("../../__mocks__/CustomizationTestHarness.js");

const C = "church1";
beforeEach(() => mockDb.reset());

describe("CustomFieldHelper reserved keys", () => {
  it("never slugs to, or accepts, a reserved object key", () => {
    assert.equal(CustomFieldHelper.slugify("Constructor"), "constructor_field");
    assert.equal(CustomFieldHelper.slugify("prototype"), "prototype_field");
    assert.equal(CustomFieldHelper.slugify("__proto__"), "proto");
    assert.equal(CustomFieldHelper.isValidKey("constructor"), false);
    assert.equal(CustomFieldHelper.isValidKey("prototype"), false);
    assert.equal(CustomFieldHelper.isValidKey("shirt_size"), true);
  });
});

describe("CustomFieldHelper.validateValue links and references", () => {
  const f = (fieldType: string) => ({ fieldType } as CustomField);
  it("accepts only https:// links or in-app /paths for url and file fields", () => {
    for (const type of ["url", "file"]) {
      assert.equal(CustomFieldHelper.validateValue(f(type), "https://example.org/a.pdf"), null);
      assert.equal(CustomFieldHelper.validateValue(f(type), "/people/p1"), null);
      for (const bad of [
        "javascript:alert(1)", "data:text/html,x", "http://example.org", "//evil.example", "/\\evil.example", "https://exa mple.org", "mailto:a@b.c", "https://user:pw@example.org", "ftp://x"
      ]) {
        assert.match(CustomFieldHelper.validateValue(f(type), bad), /https/);
      }
    }
  });

  it("accepts only record ids for personRef, groupRef and fundRef", () => {
    for (const type of ["personRef", "groupRef", "fundRef"]) {
      assert.equal(CustomFieldHelper.validateValue(f(type), "AbC-12_x"), null);
      assert.match(CustomFieldHelper.validateValue(f(type), "../p1"), /id/);
      assert.match(CustomFieldHelper.validateValue(f(type), "x".repeat(37)), /id/);
      assert.match(CustomFieldHelper.validateValue(f(type), "p1; DROP TABLE"), /id/);
    }
  });
});

describe("CustomFieldPermissionHelper across APIs", () => {
  const SETTINGS = "MembershipApi.Settings.Edit";
  it("lets real (bare-key) tokens through, as Permissions.settings.edit does everywhere else", () => {
    assert.equal(Perm.hasPermission(testUser(["Settings__Edit"]) as never, SETTINGS), true);
    assert.equal(Perm.hasPermission(testUser(["People__Edit"]) as never, SETTINGS), false);
  });

  it("doesn't let another API's Settings/Content/Services key pass in an api-qualified token", () => {
    assert.equal(Perm.hasPermission(testUser(["AttendanceApi_Settings__Edit"]) as never, SETTINGS), false);
    assert.equal(Perm.hasPermission(testUser(["AttendanceApi_Settings__Edit", "Settings__Edit"]) as never, SETTINGS), false);
    assert.equal(Perm.hasPermission(testUser(["MembershipApi_Settings__Edit"]) as never, SETTINGS), true);
    assert.equal(Perm.hasPermission(testUser(["GivingApi_Settings__Edit", "ContentApi_Content__Edit"]) as never, "ContentApi.Content.Edit"), true);
    assert.equal(Perm.hasPermission(testUser(["AttendanceApi_Services__Edit"]) as never, "AttendanceApi.Services.Edit"), true);
  });

  it("keeps the bare fallback for content types only one API defines", () => {
    assert.equal(Perm.hasPermission(testUser(["AttendanceApi_Attendance__View", "People__Edit"]) as never, "MembershipApi.People.Edit"), true);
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
    assert.deepEqual(mockDb.log, [{ kind: "insert", table: "customFieldValues", rows: 3 }]);

    mockDb.log = [];
    await repo.upsertMany(C, [
      { entityType: "person", entityId: "p1", fieldId: "a", fieldKey: "a", value: "2" },
      { entityType: "person", entityId: "p1", fieldId: "b", fieldKey: "b", value: "" },
      { entityType: "person", entityId: "p2", fieldId: "a", fieldKey: "a", value: null }
    ]);
    assert.deepEqual(mockDb.log.map((q) => q.kind).sort(), ["delete", "delete", "insert"]);
    assert.deepEqual((await repo.loadForEntities(C, "person", ["p1", "p2"])).map((v) => `${v.entityId}.${v.fieldId}=${v.value}`), ["p1.a=2"]);
  });

  it("chunks large batches at 500 rows and keeps the last write to the same value", async () => {
    const items = Array.from({ length: 1001 }, (_, i) => ({ entityType: "person", entityId: `p${i}`, fieldId: "a", fieldKey: "a", value: String(i) }));
    items.push({ entityType: "person", entityId: "p0", fieldId: "a", fieldKey: "a", value: "last" });
    await repo.upsertMany(C, items);
    assert.deepEqual(mockDb.log.map((q) => q.rows), [500, 500, 1]);
    assert.equal((await repo.loadForEntity(C, "person", "p0"))[0].value, "last");
  });

  it("single upsert no longer reads the row back", async () => {
    await repo.upsert(C, "person", "p1", "a", "a", "x");
    await repo.upsert(C, "person", "p1", "a", "a", "y");
    assert.deepEqual(mockDb.log.filter((q) => q.kind === "select"), []);
    assert.equal((await repo.loadForEntity(C, "person", "p1"))[0].value, "y");
  });
});

describe("CustomFieldRepo concurrency", () => {
  it("retries an auto-made key a concurrent create took first", async () => {
    const repo = new CustomFieldRepo();
    const insertInto = mockDb.insertInto.bind(mockDb);
    let raced = false;
    mock.method(mockDb, "insertInto", (table: string) => {
      if (table === "customFields" && !raced) {
        raced = true;
        // Another request creates "shirt" between our key check and our insert.
        mockDb.rows("customFields").push({ id: "other", churchId: C, entityType: "person", keyName: "shirt", name: "Shirt", fieldType: "text", archived: false, sort: 0 });
      }
      return insertInto(table);
    });
    const saved = await repo.save({ churchId: C, entityType: "person", name: "Shirt" });
    assert.equal(saved.keyName, "shirt_2");
  });

  it("renames a key on that entity type's values only", async () => {
    const repo = new CustomFieldRepo();
    const values = new CustomFieldValueRepo();
    const f = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt" });
    await values.upsert(C, "person", "p1", f.id, "shirt", "L");
    await values.upsert(C, "fund", "x1", f.id, "stray", "keep");
    await repo.save({ id: f.id, churchId: C, keyName: "tee" });
    assert.equal((await values.loadForEntity(C, "person", "p1"))[0].fieldKey, "tee");
    assert.equal((await values.loadForEntity(C, "fund", "x1"))[0].fieldKey, "stray");
  });
});
