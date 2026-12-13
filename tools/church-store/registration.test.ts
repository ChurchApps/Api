import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Kysely } from "kysely";
import { createPool } from "mysql2";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { demoStore, registerLocalWorker } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.js";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { ChurchRepo } from "../../src/modules/membership/repositories/ChurchRepo.js";
import { RoleHelper } from "../../src/modules/membership/helpers/RoleHelper.js";
import { ensurePublicRegistry } from "../../deploy/church-store/registry.mjs";

const source = process.env.MEMBERSHIP_CONNECTION_STRING;
test(
  "demo registration atomically publishes roles, directory and assignment and respects the admission switch",
  { skip: !source },
  async (t) => {
    const url = new URL(source);
    assert(["localhost", "127.0.0.1"].includes(url.hostname) && /^\/\w+$/.test(url.pathname));
    assert(!process.env.AWS_LAMBDA_FUNCTION_NAME);
    const original = url.pathname.slice(1);
    const db = await createConnection(source);
    const schema = "registration_" + randomBytes(6).toString("hex");
    await db.query("create database " + schema);
    t.after(async () => {
      try {
        await db.query("drop database " + schema);
      } finally {
        await db.end();
      }
    });
    await db.changeUser({ database: schema });
    const directory = ["churches", "roles", "rolePermissions", "roleMembers"];
    for (const name of directory) await db.query("create table " + name + " like " + original + "." + name);
    await db.query(
      "create table demoChurchStorage (churchId varchar(11) character set ascii collate ascii_bin primary key, engine varchar(8) not null)",
    );
    await ensurePublicRegistry(db);
    process.env.ENVIRONMENT = "dev";
    registerLocalWorker(async () => {
      throw Error("unexpected worker call");
    });
    const store = demoStore()!;
    url.pathname = "/" + schema;
    const connection = new Kysely({
      dialect: new DemoDialect({ pool: createPool(url.toString()) }, store, "membership"),
    });
    t.after(() => connection.destroy());
    const provisioned: string[] = [];
    const pause = async () => {
      await db.query("UPDATE demoStorageSettings SET newChurchEngine='mysql' WHERE id=1");
    };
    let fault = "provision";
    t.mock.method(store, "provision", async (church: string) => {
      if (fault === "provision") throw Error("provision failed");
      provisioned.push(church);
      if (fault === "pause") await pause();
    });
    const create = async (name: string) =>
      new ChurchRepo().save({ name, subDomain: name }, async (id) => {
        await new RoleHelper(id, "USR00000001").init();
        if (fault === "roles") throw Error("roles failed");
      });
    const counts = async () =>
      Promise.all(
        [...directory, "demoChurchStorage"].map(async (name) =>
          Number((await db.query<RowDataPacket[]>("select count(*) n from " + name))[0][0].n),
        ),
      );
    await KyselyPool.withDatabases(new Map([["membership", connection]]), async () => {
      await assert.rejects(create("failure"), /provision failed/);
      fault = "roles";
      await assert.rejects(create("partial"), /roles failed/);
      assert.deepEqual(await counts(), [0, 0, 0, 0, 0]);
      fault = "";
      const first = await create("sqlite");
      assert.deepEqual(await counts(), [1, 2, 3, 2, 1]);
      fault = "pause";
      await assert.rejects(create("race"), /policy changed/);
      assert.deepEqual(await counts(), [1, 2, 3, 2, 1]);
      await ensurePublicRegistry(db);
      fault = "provision";
      const second = await store.run(first.id!, () => create("mysql"));
      assert.deepEqual(await counts(), [2, 4, 6, 4, 1]);
      assert.equal(await store.assigned(first.id!), true);
      assert.equal(await store.assigned(second.id!), false);
      assert(!provisioned.includes(second.id!));
    });
  },
);
