import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { Kysely } from "kysely";
import { KyselyPool } from "../../../../shared/infrastructure/KyselyPool.js";
import { demoStore, registerLocalWorker } from "../../../../shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../../../shared/infrastructure/demo/DemoDialect.js";
import { LoginChurchReader } from "../LoginQueries.js";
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
    CREATE TABLE settings (id TEXT, churchId TEXT, userId TEXT, keyName TEXT, value TEXT, public INTEGER);
    CREATE TABLE groupMembers (personId TEXT, groupId TEXT, churchId TEXT, leader INTEGER);
    CREATE TABLE groups (id TEXT, churchId TEXT, name TEXT, tags TEXT, removed INTEGER);
    CREATE TABLE people (id TEXT, churchId TEXT, firstName TEXT, lastName TEXT, displayName TEXT, membershipStatus TEXT, removed INTEGER, householdId TEXT, householdRole TEXT, birthDate TEXT);
    CREATE TABLE roles (id TEXT, churchId TEXT);
    CREATE TABLE roleMembers (roleId TEXT, churchId TEXT, userId TEXT);
    CREATE TABLE rolePermissions (roleId TEXT, churchId TEXT, apiName TEXT, contentType TEXT, contentId TEXT, action TEXT);
    INSERT INTO people (id, churchId, firstName, lastName, displayName, membershipStatus, removed) VALUES ('PERSON', '${first}', 'First', 'Person', 'First Person', 'Member', NULL),
      ('PERSON', '${second}', 'Second', 'Person', 'Second Person', 'Visitor', 1);
    INSERT INTO roles VALUES ('local', '${first}');
    INSERT INTO roleMembers VALUES ('local', '${first}', 'user');
    INSERT INTO rolePermissions VALUES ('local', '${first}', 'MembershipApi', 'People', '', 'Edit');
  `);

  const layout = [{ module: "membership", name: "people" }];
  let batchRead: (done: () => void) => void;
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
            const rows = directory.prepare(statement).all(...params);
            if (batchRead) batchRead(() => done(null, rows));
            else done(null, rows);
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

    // Release all outstanding directory reads together on the next turn.
    // Independent reads should occupy the same round, regardless of host speed.
    const rounds: number[] = [];
    const pending: (() => void)[] = [];
    batchRead = (done) => {
      if (!pending.length) {
        setImmediate(() => {
          const reads = pending.splice(0);
          rounds.push(reads.length);
          reads.forEach(read => read());
        });
      }
      pending.push(done);
    };
    const linked = new Map([[first, "PERSON"]]);
    const beforeLogin = calls.length;
    const reader = new LoginChurchReader(Promise.resolve(), linked, first);
    const selected = await new RolePermissionRepo().loadForUser("user", false, undefined, reader);
    assert.deepEqual(rounds, [2, 2]);
    assert.deepEqual(selected, roles);
    assert.deepEqual(calls.slice(beforeLogin), ["query"]);
    assert.equal(reader.results.get(first)?.roles[0].contentType, "People");
    batchRead = undefined;

    // A church can be archived after the role route query and before the
    // user's links resolve. No permissions should be fetched from that file.
    const changed = new Promise<void>(resolve => setImmediate(() => {
      directory.prepare("UPDATE churches SET archivedDate='2026-01-02' WHERE id=?").run(first);
      resolve();
    }));
    const archivedReader = new LoginChurchReader(changed, linked, first);
    const afterArchive = await new RolePermissionRepo().loadForUser("user", false, undefined, archivedReader);
    assert.deepEqual(afterArchive.map(row => row.church.id), ["0"]);
    assert.equal(archivedReader.results.size, 0);
    assert.deepEqual(calls.slice(beforeLogin), ["query"]);
    directory.prepare("UPDATE churches SET archivedDate=NULL WHERE id=?").run(first);

    const unassigned = new Promise<void>(resolve => setImmediate(() => {
      directory.prepare("DELETE FROM demoChurchStorage WHERE churchId=?").run(first);
      resolve();
    }));
    const missingReader = new LoginChurchReader(unassigned, linked, first);
    const unavailable = new Set<string>();
    const afterRemoval = await new RolePermissionRepo().loadForUser("user", false, unavailable, missingReader);
    assert.deepEqual(afterRemoval.map(row => row.church.id), ["0"]);
    assert.deepEqual([...unavailable], [first]);
    assert.equal(missingReader.results.size, 0);
    assert.deepEqual(calls.slice(beforeLogin), ["query"]);

    await assert.rejects(churches.loadForUser("user"), /Missing SQLite storage assignment/);
    await assert.rejects(links.loadForUser("user"), /Missing SQLite storage assignment/);
  });
});
