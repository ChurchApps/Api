import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { Kysely } from "kysely";
import { KyselyPool } from "../../../../shared/infrastructure/KyselyPool.js";
import { demoStore, registerLocalWorker } from "../../../../shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../../../shared/infrastructure/demo/DemoDialect.js";
import { ChurchRepo } from "../ChurchRepo.js";
import { RolePermissionRepo } from "../RolePermissionRepo.js";
import { UserChurchRepo } from "../UserChurchRepo.js";

test("SQLite directory hydrates people only from assigned files and keeps server roles in the directory", async (t) => {
  const previousEnvironment = process.env.ENVIRONMENT;
  process.env.ENVIRONMENT = "dev";
  t.after(() => {
    if (previousEnvironment === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = previousEnvironment;
  });
  const first = "CHU00000001", second = "CHU00000002", archived = "CHU00000003";
  const directory = new DatabaseSync(":memory:");
  const tenant = new DatabaseSync(":memory:");
  t.after(() => { directory.close(); tenant.close(); });
  directory.exec(`
    CREATE TABLE churches (id TEXT PRIMARY KEY, name TEXT, subDomain TEXT, archivedDate TEXT, address1 TEXT, address2 TEXT,
      city TEXT, state TEXT, zip TEXT, country TEXT, registrationDate TEXT, latitude REAL, longitude REAL, firstDayOfWeek INTEGER);
    CREATE TABLE userChurches (id TEXT, churchId TEXT, userId TEXT, personId TEXT);
    CREATE TABLE demoChurchStorage (churchId TEXT PRIMARY KEY, engine TEXT);
    CREATE TABLE demoOwnedRoutes (kind TEXT, entityId TEXT, churchId TEXT, routeKey TEXT);
    CREATE TABLE roles (id TEXT, churchId TEXT);
    CREATE TABLE roleMembers (roleId TEXT, churchId TEXT, userId TEXT);
    CREATE TABLE rolePermissions (roleId TEXT, churchId TEXT, apiName TEXT, contentType TEXT, contentId TEXT, action TEXT);
    INSERT INTO churches (id, name, subDomain, archivedDate) VALUES ('${first}', 'First', 'first', NULL),
      ('${second}', 'Second', 'second', NULL), ('${archived}', 'Archived', 'archived', '2026-01-01');
    INSERT INTO userChurches VALUES ('LINK1', '${first}', 'user', 'PERSON'), ('LINK2', '${second}', 'user', 'PERSON'),
      ('LINK3', '${archived}', 'user', 'PERSON');
    INSERT INTO demoChurchStorage VALUES ('${first}', 'sqlite2'), ('${second}', 'sqlite2');
    INSERT INTO demoOwnedRoutes VALUES ('roleUser', 'user', '${first}', 'user/${first}');
    INSERT INTO roles VALUES ('global', '0'), ('legacy', '${second}');
    INSERT INTO roleMembers VALUES ('global', '0', 'user'), ('legacy', '${second}', 'user');
    INSERT INTO rolePermissions VALUES ('global', '0', 'MembershipApi', 'Server', '', 'View'),
      ('legacy', '${second}', 'MembershipApi', 'People', '', 'Edit');
  `);
  tenant.exec(`
    CREATE TABLE people (id TEXT, churchId TEXT, firstName TEXT, lastName TEXT, displayName TEXT, membershipStatus TEXT, removed INTEGER);
    CREATE TABLE roles (id TEXT, churchId TEXT);
    CREATE TABLE roleMembers (roleId TEXT, churchId TEXT, userId TEXT);
    CREATE TABLE rolePermissions (roleId TEXT, churchId TEXT, apiName TEXT, contentType TEXT, contentId TEXT, action TEXT);
    INSERT INTO people VALUES ('PERSON', '${first}', 'First', 'Person', 'First Person', 'Member', NULL),
      ('PERSON', '${second}', 'Second', 'Person', 'Second Person', 'Visitor', 1);
    INSERT INTO roles VALUES ('local', '${first}');
    INSERT INTO roleMembers VALUES ('local', '${first}', 'user');
    INSERT INTO rolePermissions VALUES ('local', '${first}', 'MembershipApi', 'People', '', 'Edit');
  `);

  const layout = [{ module: "membership", name: "people" }];
  const calls: string[] = [];
  registerLocalWorker(async (input) => {
    calls.push(input.op);
    if (input.op === "create") {
      assert.deepEqual(input.layout, layout);
      return { ok: true, church: input.church };
    }
    assert.equal(input.op, "query");
    assert.equal(input.args[0], input.church);
    return { ok: true, church: input.church, rows: tenant.prepare(input.sql).all(...input.args as SQLInputValue[]) };
  }, { sqliteDirectory: true, layout });
  const store = demoStore();
  const pool = {
    getConnection(callback: Function) {
      callback(null, {
        query(statement: string, params: SQLInputValue[], done: Function) {
          try {
            done(null, directory.prepare(statement).all(...params));
          } catch (error) {
            done(error);
          }
        },
        release() {}
      });
    },
    end(callback: Function) { callback(); }
  };
  const config = { pool } as unknown as ConstructorParameters<typeof DemoDialect>[0];
  const db = new Kysely<unknown>({ dialect: new DemoDialect(config, store, "membership") });
  t.after(() => db.destroy());

  await KyselyPool.withDatabases(new Map([["membership", db]]), async () => {
    await assert.rejects(store.provision(first, false), /requires owned church storage/);
    await store.provision(first);
    assert.deepEqual(calls, ["create"]);

    const churches = new ChurchRepo(), links = new UserChurchRepo();
    const unhydrated = await churches.loadForUser("user", false);
    assert.equal(unhydrated.length, 2);
    assert.ok(unhydrated.every((row) => "directoryPersonId" in row && row.directoryPersonId === "PERSON" && row.person.id === null));
    assert.deepEqual(calls, ["create"]);
    const byChurch = new Map((await churches.loadForUser("user")).map((row) => [row.church.id, row.person]));
    assert.deepEqual(byChurch.get(first), { id: "PERSON", membershipStatus: "Member" });
    assert.deepEqual(byChurch.get(second), { id: null, membershipStatus: null });
    const byLink = new Map((await links.loadForUser("user")).map((row) => [row.church.id, row.person]));
    assert.deepEqual(byLink.get(first), { id: "PERSON", name: { first: "First", last: "Person", display: "First Person" } });
    assert.equal(byLink.get(second), null);
    const roles = await new RolePermissionRepo().loadForUser("user", false);
    assert.deepEqual(roles.map((row) => row.church.id), ["0", first]);
    assert.equal(roles[0].apis.find((api) => api.keyName === "MembershipApi")?.permissions[0].contentType, "Server");
    assert.deepEqual(roles[1].apis.find((api) => api.keyName === "MembershipApi")?.permissions.map((permission) => permission.contentType), ["People", "Server"]);

    directory.exec(`DELETE FROM demoChurchStorage WHERE churchId='${first}'`);
    await assert.rejects(churches.loadForUser("user"), /Missing SQLite storage assignment/);
    await assert.rejects(links.loadForUser("user"), /Missing SQLite storage assignment/);
  });
});
