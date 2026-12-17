import assert from "node:assert/strict";
import { test } from "node:test";
import { CompiledQuery, Kysely, sql } from "kysely";
import { withChurchAccess, withoutChurchAccess } from "../churchAccess.js";
import { runTenantJob } from "../tenantJobs.js";
import { ChurchStore, demoStorageEnabled, type Request } from "../ChurchStore.js";
import { DemoDialect } from "../DemoDialect.js";

test("the pilot requires the demo function, stage and environment together", (t) => {
  const state = { STAGE: "demo", ENVIRONMENT: "demo", AWS_REGION: "us-east-2", AWS_LAMBDA_FUNCTION_NAME: "api-demo-web" };
  const old = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(state)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  Object.assign(process.env, state);
  assert.equal(demoStorageEnabled(), true);
  for (const key of Object.keys(state)) {
    process.env[key] = "Prod";
    assert.equal(demoStorageEnabled(), false);
    Object.assign(process.env, state);
  }
});

test("assignments select the backend, including anonymous bound lookups, without cross-request fallback", async () => {
  const old = "CHU00000001",
    current = "NEW00000001";
  const remote: Request[] = [];
  const mysql: string[] = [];
  const pool = {
    getConnection(callback: Function) {
      callback(null, {
        query(text: string, params: unknown[], done: Function) {
          mysql.push(text);
          if (text.includes("demoChurchStorage")) done(null, params[0] === current ? [{ churchId: current, engine: "sqlite" }] : []);
          else done(null, [{ source: "mysql" }]);
        },
        release() {}
      });
    },
    end(cb: Function) {
      cb();
    }
  };
  let unavailable = false;
  const store = new ChurchStore(
    () => directory,
    async (input) => {
      remote.push(input);
      if (unavailable) throw new Error("offline");
      return { ok: true, church: input.church, rows: [{ source: "sqlite" }], id: "tx" };
    }
  );
  const config = { pool } as unknown as ConstructorParameters<typeof DemoDialect>[0];
  const directory: Kysely<unknown> = new Kysely({ dialect: new DemoDialect(config, store, "membership") });
  const db = new Kysely<{ services: { id: string; churchId: string; name: string } }>({ dialect: new DemoDialect(config, store, "attendance") });
  try {
    function read(id: string) {
      return sql<{ source: string }>`select * from services s where s.name=${current} and s.churchId=${id}`.execute(db).then((r) => r.rows[0].source);
    }
    assert.equal(await store.owns(undefined), false);
    await assert.rejects(store.run(old, () => read(current)), /Bound church/);
    await assert.rejects(store.run(current, () => read(old)), /Bound church/);
    const result = await Promise.all([store.run(old, () => read(old)), store.run(current, () => read(current)), read(old), read(current)]);
    assert.deepEqual(result, ["mysql", "sqlite", "mysql", "sqlite"]);
    await db.insertInto("services").values({ id: "id", churchId: current, name: "name" }).execute();
    assert.equal(remote.length, 3);
    assert.ok(remote.every((r) => r.church === current));
    await store.run(current, async () => {
      await sql`select * from users where id=${current}`.execute(directory);
      assert.ok(mysql.at(-1)?.includes("from users"));
      await db.transaction().execute((trx) => trx.selectFrom("services").selectAll().execute());
      assert.deepEqual(
        remote.slice(-3).map((r) => r.op),
        ["begin", "query", "commit"]
      );
      await sql`select * from services where serviceDate <= CURDATE() + INTERVAL 7 DAY`.execute(db);
      assert.ok(remote.at(-1).sql.includes("date(CURDATE(), '+7 days')"));
      const before = mysql.length;
      unavailable = true;
      await assert.rejects(db.deleteFrom("services").where("id", "=", "id").execute(), /offline/);
      assert.equal(mysql.length, before);
    });
  } finally {
    await db.destroy();
    await directory.destroy();
  }
});

test("date-only and datetime columns preserve the local calendar including all-day events", async () => {
  const current = "CHU00000001";
  const store = new ChurchStore(() => { throw new Error("No MySQL reads"); }, async (input) => {
    assert.deepEqual(input.args, ["2026-12-20 00:00:00"]);
    return { ok: true, church: current, rows: [{ start: input.args[0], birthDate: "2026-12-20" }], types: { start: "datetime", birthDate: "date" } };
  });
  const midnight = new Date(2026, 11, 20);
  const result = await store.query(current, "content", CompiledQuery.raw("select ?", [midnight]));
  assert.deepEqual(result.rows, [{ start: midnight, birthDate: midnight }]);
});

test("only direct requests opt in to index work, including across concurrent async contexts", async () => {
  const church = "NEW00000001";
  const store = new ChurchStore(() => { throw new Error("Unexpected database"); }, async (input) =>
    ({ ok: true, church, rows: [{ direct: input.interactive === true }] }));
  const read = async () => {
    await Promise.resolve();
    return (await store.query<{ direct: boolean }>(church, "membership", CompiledQuery.raw("select 1"))).rows[0].direct;
  };
  assert.deepEqual(await Promise.all([
    read(),
    withChurchAccess(read),
    withChurchAccess(() => runTenantJob(read)),
    withChurchAccess(() => withoutChurchAccess(read)),
    read()
  ]), [false, true, false, false, false]);
});
