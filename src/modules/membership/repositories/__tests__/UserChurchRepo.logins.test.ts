import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { Kysely } from "kysely";
import { KyselyPool } from "../../../../shared/infrastructure/KyselyPool.js";
import { demoStore, registerLocalWorker } from "../../../../shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../../../shared/infrastructure/demo/DemoDialect.js";
import { UserChurchRepo } from "../UserChurchRepo.js";

test("loadLoginsForChurch lists only this church's linked logins from the directory, oldest account first", async (t) => {
  const previousEnvironment = process.env.ENVIRONMENT;
  process.env.ENVIRONMENT = "dev";
  t.after(() => {
    if (previousEnvironment === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = previousEnvironment;
  });
  const directory = new DatabaseSync(":memory:");
  t.after(() => directory.close());
  directory.exec(`
    CREATE TABLE users (id TEXT, email TEXT, registrationDate TEXT);
    CREATE TABLE userChurches (id TEXT, churchId TEXT, userId TEXT, personId TEXT);
    INSERT INTO users VALUES ('U1', 'newer@example.com', '2026-05-01'), ('U2', 'older@example.com', '2024-01-01'), ('U3', 'unlinked@example.com', '2023-01-01');
    INSERT INTO userChurches VALUES ('L1', 'CHU00000001', 'U1', 'P1'), ('L2', 'CHU00000001', 'U2', 'P2'),
      ('L3', 'CHU00000001', 'U3', NULL), ('L4', 'CHU00000002', 'U1', 'P9');
  `);

  const churchCalls: string[] = [];
  registerLocalWorker(async (input) => {
    churchCalls.push(input.op);
    return { ok: true, church: input.church, rows: [] };
  }, { sqliteDirectory: true, layout: [{ module: "membership", name: "people" }] });
  let queries = 0;
  const pool = {
    getConnection(callback: Function) {
      callback(null, {
        query(statement: string, params: SQLInputValue[], done: Function) {
          queries++;
          try { done(null, directory.prepare(statement).all(...params)); } catch (error) { done(error); }
        },
        release() {}
      });
    },
    end(callback: Function) { callback(); }
  };
  const config = { pool } as unknown as ConstructorParameters<typeof DemoDialect>[0];
  const db = new Kysely<unknown>({ dialect: new DemoDialect(config, demoStore(), "membership") });
  t.after(() => db.destroy());

  await KyselyPool.withDatabases(new Map([["membership", db]]), async () => {
    const logins = await new UserChurchRepo().loadLoginsForChurch("CHU00000001");
    assert.deepEqual(logins.map((l) => ({ ...l })), [
      { personId: "P2", email: "older@example.com", registrationDate: "2024-01-01" },
      { personId: "P1", email: "newer@example.com", registrationDate: "2026-05-01" }
    ]);
    assert.equal(queries, 1);
    assert.deepEqual(churchCalls, []);
  });
});
