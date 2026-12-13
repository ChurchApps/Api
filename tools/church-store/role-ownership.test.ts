import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Kysely } from "kysely";
import { createPool } from "mysql2";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { ensurePublicRegistry } from "../../deploy/church-store/registry.mjs";
import { demoStore, registerLocalWorker } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.js";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { RepoManager } from "../../src/shared/infrastructure/RepoManager.js";
import { UserController } from "../../src/modules/membership/controllers/UserController.js";
import { MembershipStatusHelper } from "../../src/modules/membership/helpers/MembershipStatusHelper.js";
import type { Church } from "../../src/modules/membership/models/index.js";
import type { Repos } from "../../src/modules/membership/repositories/Repos.js";
import { RoleHelper } from "../../src/modules/membership/helpers/RoleHelper.js";
import { ChurchRepo } from "../../src/modules/membership/repositories/ChurchRepo.js";
import { MemberPermissionRepo } from "../../src/modules/membership/repositories/MemberPermissionRepo.js";
import { RoleMemberRepo } from "../../src/modules/membership/repositories/RoleMemberRepo.js";
import { RolePermissionRepo } from "../../src/modules/membership/repositories/RolePermissionRepo.js";
import { RoleRepo } from "../../src/modules/membership/repositories/RoleRepo.js";
import { UserChurchRepo } from "../../src/modules/membership/repositories/UserChurchRepo.js";

const source = process.env.MEMBERSHIP_CONNECTION_STRING;

test("demo registration, authentication and membership use owned roles while SQLite v1 and MySQL keep directory roles", { skip: !source }, async (t) => {
  const connection = new URL(source);
  assert(["localhost", "127.0.0.1"].includes(connection.hostname));
  assert.match(connection.pathname, /^\/\w+$/);
  assert(!process.env.AWS_LAMBDA_FUNCTION_NAME);
  const sourceSchema = connection.pathname.slice(1);
  const db = await createConnection(connection.toString());
  const schema = "role_owner_" + randomBytes(6).toString("hex");
  const directory = mkdtempSync(join(tmpdir(), "role-owner-test-"));
  const mysql = "MYC00000001";
  const sqlite1 = "OLD00000001";
  const owner = "UsR00000001";
  const invited = "UsR00000002";
  const person = "PER00000001";
  const localTables = ["roles", "roleMembers", "rolePermissions", "memberPermissions", "people", "groups", "groupMembers", "settings"];
  let scoped: Kysely<unknown>;
  try {
    await db.query("CREATE DATABASE " + schema + " CHARACTER SET utf8mb4");
    await db.changeUser({ database: schema });
    for (const table of [...localTables, "churches", "users", "userChurches"]) {
      await db.query("CREATE TABLE `" + table + "` LIKE `" + sourceSchema + "`.`" + table + "`");
    }
    await db.query("CREATE TABLE demoChurchStorage (churchId VARCHAR(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine VARCHAR(8) NOT NULL)");
    await ensurePublicRegistry(db);
    await db.query("UPDATE demoStorageSettings SET newChurchEngine='sqlite2' WHERE id=1");
    await db.execute("INSERT INTO users (id,email) VALUES (?, 'owner@example.test'), (?, 'invited@example.test')", [owner, invited]);
    await db.execute("INSERT INTO churches (id,name) VALUES (?, 'Legacy'), (?, 'V1')", [mysql, sqlite1]);
    await db.execute("INSERT INTO demoChurchStorage VALUES (?, 'sqlite')", [sqlite1]);
    const [columns] = await db.query<RowDataPacket[]>(
      `SELECT table_name AS tbl, column_name AS name, data_type AS kind, is_nullable = 'NO' AS required,
        column_key = 'PRI' AS pk, column_default AS def FROM information_schema.columns
        WHERE table_schema = ? AND table_name IN (?) ORDER BY table_name, ordinal_position`,
      [schema, localTables],
    );
    const layout = localTables.map((name) => ({
      module: "membership", name, indexes: [], columns: columns.filter((c) => c.tbl === name)
    }));
    process.env.STORE_DIR = directory;
    process.env.ENVIRONMENT = "dev";
    const worker = createRequire(import.meta.url)("../../deploy/church-store/store.cjs");
    let offline: string | undefined;
    let profile: { calls: number } | undefined;
    const simulatedTransportMs = Number(process.env.LOGIN_PROFILE_LATENCY_MS ?? 0);
    registerLocalWorker(async (input) => {
      if (input.church === offline) throw new Error("Worker unavailable");
      if (profile && input.op === "query") {
        profile.calls++;
        if (simulatedTransportMs > 0) await new Promise((resolve) => setTimeout(resolve, simulatedTransportMs));
      }
      return worker.execute(input);
    });
    const store = demoStore();
    assert(store);
    t.mock.method(store, "provision", async (church: string, owned: boolean) => {
      assert.equal(owned, true);
      await store.call({ op: "create", church, layout });
    });
    connection.pathname = "/" + schema;
    scoped = new Kysely({ dialect: new DemoDialect({ pool: createPool(connection.toString()) }, store, "membership") });

    await KyselyPool.withDatabases(new Map([["membership", scoped]]), async () => {
      const churches = new ChurchRepo();
      const members = new RoleMemberRepo();
      const permissions = new RolePermissionRepo();
      const roleRepo = new RoleRepo();
      const links = new UserChurchRepo();
      const memberPermissions = new MemberPermissionRepo();
      const createLegacyRole = async (churchId: string) => store.run(churchId, async () => {
        const role = await roleRepo.save({ churchId, name: "Domain Admins" });
        await permissions.save({ churchId, roleId: role.id, apiName: "MembershipApi", contentType: "Domain", action: "Admin" });
        await members.save({ churchId, roleId: role.id, userId: owner });
      });
      await createLegacyRole(mysql);
      await createLegacyRole(sqlite1);

      const registered = await churches.save({ name: "Owned", subDomain: "owned" }, async (churchId) => {
        assert.equal(store.current()?.owned, true);
        const [rows] = await db.execute<RowDataPacket[]>("SELECT id FROM churches WHERE id=?", [churchId]);
        assert.equal(rows.length, 0);
        await new RoleHelper(churchId, owner).init();
      });
      const church = registered.id;
      assert(await store.owns(church));
      const [registeredRows] = await db.query<RowDataPacket[]>("SELECT engine FROM demoChurchStorage WHERE churchId = ?", [church]);
      assert.equal(registeredRows[0]?.engine, "sqlite2");
      for (const table of ["roles", "roleMembers", "rolePermissions"]) {
        const [rows] = await db.query<RowDataPacket[]>("SELECT COUNT(*) n FROM " + table + " WHERE churchId=?", [church]);
        assert.equal(rows[0].n, 0);
      }

      // Directory membership is optional when a role itself grants access.
      assert.deepEqual((await permissions.loadForUser(owner, true)).map((uc) => uc.church.id), [mysql, church, sqlite1]);
      assert.equal((await permissions.loadUserPermissionInChurch(owner, church))?.apis[0].permissions[0].action, "Admin");
      assert.equal((await members.loadSoleDomainAdminChurchIds(owner)).length, 3);
      const roles = await roleRepo.loadByChurchId(church);
      const admin = roles.find(({ name }) => name === "Domain Admins");
      assert(admin);
      const invite = await store.run(church, () => members.save({ churchId: church, roleId: admin.id, userId: invited.toLowerCase() }));
      assert.equal(invite.userId, invited);
      assert.equal((await permissions.loadForUser(invited, true))[0]?.church.id, church);
      assert.equal(await members.isSoleDomainAdmin(church, owner), false);
      await store.run(church, () => members.delete(invite.id, church));
      await db.execute("INSERT INTO roles (id,churchId,name) VALUES ('STALE000001',?,'Stale')", [church]);
      await db.execute(
        "INSERT INTO rolePermissions (id,churchId,roleId,apiName,contentType,action) VALUES ('STALE000002',?,'STALE000001','MembershipApi','Domain','Admin')",
        [church],
      );
      await db.execute("INSERT INTO roleMembers (id,churchId,roleId,userId) VALUES ('STALE000003',?,'STALE000001',?)", [church, invited]);
      assert.deepEqual(await permissions.loadForUser(invited, true), []);
      assert(await members.isSoleDomainAdmin(church, owner));

      await store.call({
        op: "query", church, module: "membership",
        sql: "INSERT INTO people (id,churchId,displayName,membershipStatus,removed) VALUES (?,?,'Real Person','Member',0)",
        args: [person, church]
      });
      await links.save({ userId: owner, churchId: church, personId: person });
      await store.run(church, () => memberPermissions.save({ churchId: church, memberId: person, contentType: "form", contentId: "FOR00000001", action: "view" }));
      assert.equal((await churches.loadForUser(owner))[0].person.membershipStatus, "Member");
      assert.equal((await links.loadForUser(owner))[0].person.name.display, "Real Person");
      assert.equal((await members.loadByRoleId(admin.id, church))[0]["personId"], person);
      assert.equal((await memberPermissions.loadFormsByPerson(church, person))[0].personName, "Real Person");
      assert.equal((await permissions.loadEveryoneApis([church]))[church][0].permissions[0].action, "Edit Self");
      const [sharedPermissions] = await db.query<RowDataPacket[]>("SELECT id FROM memberPermissions WHERE churchId=?", [church]);
      assert.deepEqual(sharedPermissions, []);

      // Use the same real repositories and routing as interactive login, with synthetic memberships only.
      await store.call({ op: "create", church: sqlite1, layout: layout.filter(({ name }) => ["people", "groups", "groupMembers", "settings"].includes(name)) });
      await links.save({ userId: owner, churchId: sqlite1, personId: person });
      const statuses = JSON.stringify({ custom: [{ name: "Regular", base: "Member" }] });
      for (const churchId of [church, sqlite1]) {
        const query = (sql: string, args: unknown[]) => store.call({ op: "query", church: churchId, module: "membership", sql, args });
        if (churchId === church) {
          await query("UPDATE people SET membershipStatus = 'Regular' WHERE id = ?", [person]);
        } else {
          await query("INSERT INTO people (id,churchId,membershipStatus,removed) VALUES (?,?,'Regular',0)", [person, churchId]);
        }
        await query("INSERT INTO groups (id,churchId,name,removed) VALUES ('GRP00000001',?,?,0), ('GRP00000002',?,'Removed Group',1)", [churchId, churchId === church ? "V2 Group" : "V1 Group", churchId]);
        await query("INSERT INTO groupMembers (id,churchId,groupId,personId,leader) VALUES ('GMB00000001',?,'GRP00000001',?,1), ('GMB00000002',?,'GRP00000002',?,1)", [churchId, person, churchId, person]);
        await query("INSERT INTO settings (id,churchId,keyName,value,public) VALUES ('SET00000001',?,'membershipStatuses',?,1), ('SET00000002',?,'logoLight','synthetic.svg',1)", [churchId, statuses, churchId]);
      }
      const login = new UserController();
      const repos = await RepoManager.getRepos<Repos>("membership");
      Object.assign(login, { repos });
      const runs: number[] = [];
      const samples = simulatedTransportMs > 0 ? 11 : 1;
      for (let i = 0; i < samples; i++) {
        profile = { calls: 0 };
        const start = performance.now();
        const userChurches = await login["getUserChurches"](owner);
        await MembershipStatusHelper.applyBases(userChurches, repos, true);
        const elapsed = performance.now() - start;
        if (i > 0) runs.push(elapsed);
        assert.equal(profile.calls, 6, "Login should use one v2 role lookup and the necessary scoped hydration queries");
        for (const churchId of [church, sqlite1]) {
          const result = userChurches.find((uc) => uc.church.id === churchId);
          assert.equal(result.person.membershipStatusBase, "Member");
          assert.deepEqual(result.groups.map(({ id, name, leader }) => ({ id, name, leader })), [
            { id: "GRP00000001", name: churchId === church ? "V2 Group" : "V1 Group", leader: true }
          ]);
          assert.equal(result.church.settings[0].value, "synthetic.svg");
          assert.equal(Object.hasOwn(result, "directoryPersonId"), false);
        }
      }
      if (samples > 1) {
        runs.sort((a, b) => a - b);
        t.diagnostic(`Mixed login hydration, ${simulatedTransportMs}ms/request synthetic transport: ${profile.calls} SQLite queries, median ${runs[Math.floor(runs.length / 2)].toFixed(1)}ms, p95 ${runs.at(-1).toFixed(1)}ms (${runs.length} warm samples)`);
      }
      profile = undefined;

      offline = church;
      const unavailable = new Set<string>();
      assert.deepEqual((await permissions.loadForUser(owner, true, unavailable)).map((uc) => uc.church.id), [mysql, sqlite1]);
      assert.deepEqual([...unavailable], [church]);
      await assert.rejects(members.loadSoleDomainAdminChurchIds(owner), /Worker unavailable/);
      offline = undefined;

      const failed: Church = { name: "Failed registration", subDomain: "failed" };
      await assert.rejects(churches.save(failed, async (churchId) => {
        await new RoleHelper(churchId, owner).init();
        throw new Error("Interrupted role initialization");
      }), /Interrupted role initialization/);
      const [unpublished] = await db.query<RowDataPacket[]>("SELECT id FROM churches WHERE name='Failed registration'");
      assert.deepEqual(unpublished, []);
      const rolledBack = await store.call({ op: "query", church: failed.id, module: "membership", sql: "SELECT COUNT(*) AS n FROM roles", args: [] });
      assert.equal(rolledBack.rows[0].n, 0);
      assert.equal((await permissions.loadForUser(owner, true)).length, 3);
    });
  } finally {
    await scoped?.destroy();
    await db.query("DROP DATABASE IF EXISTS " + schema);
    await db.end();
    rmSync(directory, { recursive: true, force: true });
  }
});
