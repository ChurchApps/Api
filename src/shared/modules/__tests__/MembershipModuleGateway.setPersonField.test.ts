import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { DynamicDatabase } from "../../infrastructure/KyselyPool.js";

const getDbMock = mock.fn((..._args: unknown[]): unknown => undefined);
const getReposMock = mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: (...args: unknown[]) => getDbMock(...args) } } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: (...args: unknown[]) => getReposMock(...args) } } });
mock.module("../../webhooks/WebhookDispatcher.js", { exports: { WebhookDispatcher: {} } });
mock.module("../../../modules/membership/helpers/GdprErasureHelper.js", { exports: { GdprErasureHelper: {} } });
// Jest gave undefined for the names the factory left out; ESM needs them to exist.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "newValueId" }, PersonHelper: undefined } });

const { getMembershipModuleGateway } = await import("../MembershipModuleGateway.js");
const { PersonFieldValueRepo } = await import("../../../modules/membership/repositories/PersonFieldValueRepo.js");

interface ValueRow { id: string; churchId: string; entityType: string; entityId: string; fieldId: string; fieldKey: string; value: string }

// Church c1 owns field f1 and person p1; field f2 and person p9 belong to church c2.
const FIELDS = [{ id: "f1", churchId: "c1", keyName: "baptized", name: "Baptized", fieldType: "Yes/No" }, { id: "f2", churchId: "c2", keyName: "other", name: "Other church", fieldType: "Textbox" }];
const PEOPLE = [{ id: "p1", churchId: "c1" }, { id: "p9", churchId: "c2" }];

// Answers the selects the gateway and PersonFieldValueRepo run, and records every statement.
function setup(existing: ValueRow[] = []) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      let rows: unknown[] = [];
      if (q.sql.startsWith("select") && q.sql.includes("`people`")) {
        rows = PEOPLE.filter((p) => q.parameters.includes(p.churchId) && q.parameters.includes(p.id));
      } else if (q.sql.startsWith("select") && q.sql.includes("`customFields`")) {
        rows = FIELDS.filter((f) => q.parameters.includes(f.churchId) && q.parameters.includes(f.id)).map((f) => ({ keyName: f.keyName }));
      } else if (q.sql.startsWith("select") && q.sql.includes("`customFieldValues`")) {
        rows = existing.filter((v) => q.parameters.includes(v.churchId) && q.parameters.includes(v.entityId) && q.parameters.includes(v.fieldId));
      }
      return { rows: rows as R[] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<DynamicDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  getDbMock.mock.mockImplementation(() => db);
  const loadField = mock.fn(async (churchId: string, id: string) => FIELDS.find((f) => f.churchId === churchId && f.id === id) ?? null);
  getReposMock.mock.mockImplementation(async () => ({ personField: { load: loadField }, personFieldValue: new PersonFieldValueRepo() }));
  const writes = () => queries.filter((q) => !q.sql.startsWith("select"));
  return { queries, writes, loadField };
}

describe("MembershipModuleGateway.setPersonField", () => {
  beforeEach(() => { getDbMock.mock.resetCalls(); getReposMock.mock.resetCalls(); });

  it("still updates a built-in people column", async () => {
    const { queries, loadField } = setup();
    await getMembershipModuleGateway().setPersonField("c1", "p1", "membershipStatus", "Member");
    assert.equal(queries.length, 1);
    assert.equal(queries[0].sql, "update `people` set `membershipStatus` = ? where `churchId` = ? and `id` = ?");
    assert.deepEqual(queries[0].parameters, ["Member", "c1", "p1"]);
    assert.equal(loadField.mock.callCount(), 0);
  });

  it("still rejects a field that is not an allowed people column", async () => {
    const { queries } = setup();
    await assert.rejects(getMembershipModuleGateway().setPersonField("c1", "p1", "removed", "1"), (e: Error) => e.message.includes("Invalid person field: removed"));
    assert.equal(queries.length, 0);
  });

  // Person field values live in customFieldValues (entityType "person"); one upsert on the
  // (churchId, entityType, entityId, fieldId) unique key covers both first write and update.
  it("upserts a value row when a custom field is set", async () => {
    const { writes, loadField } = setup();
    await getMembershipModuleGateway().setPersonField("c1", "p1", "personField_f1", "True");
    assertCalledWith(loadField, "c1", "f1");
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].sql, "insert into `customFieldValues` (`id`, `churchId`, `entityType`, `entityId`, `fieldId`, `fieldKey`, `value`) values (?, ?, ?, ?, ?, ?, ?) on duplicate key update `fieldKey` = VALUES(`fieldKey`), `value` = VALUES(`value`)");
    assert.deepEqual(writes()[0].parameters, ["newValueId", "c1", "person", "p1", "f1", "baptized", "True"]);
  });

  it("updates the person's existing row instead of adding a second one", async () => {
    const { writes } = setup([{ id: "v1", churchId: "c1", entityType: "person", entityId: "p1", fieldId: "f1", fieldKey: "baptized", value: "False" }]);
    await getMembershipModuleGateway().setPersonField("c1", "p1", "personField_f1", "True");
    assert.equal(writes().length, 1);
    assert.ok(writes()[0].sql.includes("on duplicate key update `fieldKey` = VALUES(`fieldKey`), `value` = VALUES(`value`)"));
  });

  it("clears the row when the value is blank, as the person edit form does", async () => {
    const { writes } = setup([{ id: "v1", churchId: "c1", entityType: "person", entityId: "p1", fieldId: "f1", fieldKey: "baptized", value: "True" }]);
    await getMembershipModuleGateway().setPersonField("c1", "p1", "personField_f1", "");
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].sql, "delete from `customFieldValues` where `churchId` = ? and `entityType` = ? and `entityId` = ? and `fieldId` in (?)");
    assert.deepEqual(writes()[0].parameters, ["c1", "person", "p1", "f1"]);
  });

  it("rejects another church's field id and writes nothing", async () => {
    const { queries, loadField } = setup();
    await assert.rejects(getMembershipModuleGateway().setPersonField("c1", "p1", "personField_f2", "x"), (e: Error) => e.message.includes("Invalid person field: personField_f2"));
    assertCalledWith(loadField, "c1", "f2");
    assert.equal(queries.length, 0);
  });

  it("rejects an unknown or empty field id and writes nothing", async () => {
    const { queries } = setup();
    await assert.rejects(getMembershipModuleGateway().setPersonField("c1", "p1", "personField_missing", "x"), (e: Error) => e.message.includes("Invalid person field: personField_missing"));
    await assert.rejects(getMembershipModuleGateway().setPersonField("c1", "p1", "personField_", "x"), (e: Error) => e.message.includes("Invalid person field: personField_"));
    assert.equal(queries.length, 0);
  });

  it("writes nothing for a person outside the church", async () => {
    const { writes } = setup();
    await getMembershipModuleGateway().setPersonField("c1", "p9", "personField_f1", "True");
    assert.equal(writes().length, 0);
  });
});
