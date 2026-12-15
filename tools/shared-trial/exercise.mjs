// Test-only pool for the existing Kysely routing dialect. All sessions share one queue.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Kysely } from "kysely";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.ts";
import { registerLocalWorker, demoStore } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.ts";
import { sqliteSql } from "../../src/shared/infrastructure/demo/sqliteSql.ts";
import { Environment } from "../../src/shared/helpers/Environment.ts";
import { schemas } from "./copy.mjs";
function bind(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace("T", " ");
  if (typeof v === "boolean") return Number(v);
  if (v && typeof v === "object" && !ArrayBuffer.isView(v)) return JSON.stringify(v);
  return v ?? null;
}
function adapter(db) {
  const waiting = [];
  let busy = false;
  const raw = {
    release() {
      const next = waiting.shift();
      if (next) queueMicrotask(() => next(null, raw));
      else busy = false;
    },
    query(sql, params, done) {
      try {
        // BEGIN IMMEDIATE already owns the single writer during a locked read.
        if (/for update\s*$/i.test(sql)) assert(db.isTransaction);
        const stmt = db.prepare(
          sqliteSql(sql)
            .replace(/for update\s*$/i, "")
            .replaceAll(/collate ascii_general_ci/gi, "collate nocase")
            .replace(/^begin$/i, "begin immediate")
        );
        const fields = stmt.columns();
        if (!fields.length) {
          const { changes, lastInsertRowid } = stmt.run(...params.map(bind));
          return done(null, { affectedRows: changes, changedRows: changes, insertId: lastInsertRowid });
        }
        const rows = stmt.all(...params.map(bind));
        for (const row of rows)
          for (const { name, type } of fields) {
            if (row[name] == null) continue;
            if (type === "BIT") row[name] = Boolean(row[name]);
            if (type === "JSON_TEXT") row[name] = JSON.parse(row[name]);
            if (["DATETIME", "DATE", "TIMESTAMP"].includes(type))
              row[name] = new Date(row[name].replace(" ", "T") + (row[name].length === 10 ? "T00:00:00Z" : "Z"));
          }
        done(null, rows);
      } catch (e) {
        if ([1555, 2067].includes(e.errcode)) e.code = "ER_DUP_ENTRY";
        done(e);
      }
    },
  };
  return {
    getConnection(cb) {
      if (busy) waiting.push(cb);
      else {
        busy = true;
        cb(null, raw);
      }
    },
    end(cb) {
      cb();
    },
  };
}
export async function exercise(db, dir, phase) {
  process.env.ENVIRONMENT = "dev";
  Environment.currentEnvironment = "dev";
  Environment.jwtSecret = randomBytes(32).toString("hex");
  db.function("now", () => new Date().toISOString().slice(0, 19).replace("T", " "));
  db.function("curdate", () => new Date().toISOString().slice(0, 10));
  db.exec(`CREATE TABLE IF NOT EXISTS demoChurchStorage(churchId TEXT PRIMARY KEY,engine TEXT NOT NULL,assignedAt DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS demoStorageSettings(id INTEGER PRIMARY KEY,newChurchEngine TEXT NOT NULL);
    INSERT OR REPLACE INTO demoStorageSettings(id,newChurchEngine) VALUES(1,'sqlite2');`);
  const files = new Map();
  registerLocalWorker(async (input) => {
    const tenant = files.get(input.church);
    assert(tenant && input.op === "query" && input.module === "membership");
    return { ok: true, church: input.church, rows: tenant.prepare(input.sql).all(...input.args) };
  });
  // Demo's schema discovery uses MySQL information_schema. Supply a known
  // fixture layout for linked-person queries as a production worker would.
  demoStore().provision = async (id, owned) => {
    assert(owned && /^[a-zA-Z0-9_-]{11}$/.test(id) && !files.has(id));
    const tenant = new DatabaseSync(join(dir, id + ".sqlite"));
    files.set(id, tenant);
    tenant.exec(
      "CREATE TABLE people(id TEXT PRIMARY KEY,churchId TEXT,firstName TEXT,lastName TEXT,displayName TEXT,membershipStatus TEXT,removed INTEGER)"
    );
  };
  const pool = adapter(db);
  const scope = new Map(schemas.map((m) => [m, new Kysely({ dialect: new DemoDialect({ pool }, demoStore(), m) })]));
  try {
    await KyselyPool.withDatabases(scope, async () => {
      phase("repositories");
      const repo = async (name, module = "membership") =>
        new (await import("../../src/modules/" + module + "/repositories/" + name + ".ts"))[name]();
      const users = await repo("UserRepo"),
        churches = await repo("ChurchRepo"),
        links = await repo("UserChurchRepo"),
        access = await repo("AccessLogRepo");
      const mfa = await repo("UserMfaRepo"),
        codes = await repo("OAuthCodeRepo");
      phase("registration");
      const email = randomBytes(8).toString("hex") + "@example.invalid";
      const user = await users.save({ email, firstName: "Trial", lastName: "Synthetic" });
      assert.equal((await users.loadByEmail(email.toUpperCase())).id, user.id);
      const slug = "sq" + randomBytes(5).toString("hex");
      const first = await churches.save({ name: "Trial Alpha", subDomain: slug }),
        second = await churches.save({ name: "Trial Beta", subDomain: slug + "b" });
      assert.equal((await churches.loadBySubDomain(slug)).id, first.id);
      const linked = await links.save({ churchId: first.id, userId: user.id, personId: "LINKTRIAL01" });
      assert.equal((await links.loadByUserId(user.id, first.id)).id, linked.id);
      phase("rollback");
      const previous = await churches.loadCount();
      await assert.rejects(
        scope
          .get("membership")
          .transaction()
          .execute(async (trx) => {
            await trx.deleteFrom("churches").where("id", "=", first.id).execute();
            throw Error("rollback probe");
          }),
        /rollback probe/
      );
      assert.equal(await churches.loadCount(), previous);
      phase("authentication");
      const race = async (fn) =>
        assert.equal((await Promise.all(Array.from({ length: 32 }, fn))).filter(Boolean).length, 1);
      await users.updateVerification(user.id, "test-hash", new Date(Date.now() + 60000));
      await race(() => users.consumeVerification(user.id, "test-hash"));
      await mfa.savePending(user.id, "test-only");
      assert(await mfa.enable(user.id, "[]", 100));
      await mfa.savePending(user.id, "other");
      assert.equal((await mfa.load(user.id)).secret, "test-only");
      await race(() => mfa.claimStep(user.id, 101));
      const code = await codes.save({
        code: randomBytes(16).toString("hex"),
        userChurchId: linked.id,
        expiresAt: new Date(Date.now() + 60000),
      });
      await race(() => codes.consume(code.id));
      const log = await access.create({ churchId: first.id, userId: user.id, appName: "Trial" });
      assert.equal((await access.load(first.id, log.id)).userId, user.id);
      phase("shared-modules");
      const connections = await repo("ConnectionRepo", "messaging");
      const socketId = randomBytes(8).toString("hex");
      await connections.save({
        churchId: first.id,
        socketId,
        personId: linked.personId,
        conversationId: "CHATTEST001",
      });
      assert((await connections.loadBySocketId(socketId)).length);
      await connections.deleteForSocket(socketId);
      assert.equal((await connections.loadBySocketId(socketId)).length, 0);
      for (const [name, table, module] of [
        ["AssetRepo", "assets", "commons"],
        ["SongDetailRepo", "songDetails", "content"],
        ["BibleBookRepo", "bibleBooks", "content"],
      ]) {
        const row = db.prepare("SELECT id FROM " + table + " LIMIT 1").get();
        const r = await repo(name, module);
        const key = row?.id ?? "TRIALNONE01";
        const actual = await (module === "commons"
          ? r.loadById(key)
          : table === "songDetails"
            ? r.loadGlobal(key)
            : r.load(key));
        assert.equal(actual?.id, row?.id);
      }
      phase("tenant-link");
      // The legacy left join still needs an empty relation. No tenant data goes here.
      await assert.rejects(churches.loadForUser(user.id, false), /no such table: people/);
      db.exec("CREATE TEMP VIEW people AS SELECT NULL id,NULL churchId,NULL removed,NULL membershipStatus WHERE 0");
      for (const church of [first, second]) {
        const tenant = files.get(church.id);
        tenant
          .prepare("INSERT INTO people VALUES(?,?,?,?,?,?,0)")
          .run(linked.personId, church.id, "Trial", "Person", church.name, church === first ? "Member" : "Other");
      }
      assert.equal((await churches.loadForUser(user.id))[0].person.membershipStatus, "Member");
      assert.equal((await churches.loadForUser(user.id, false))[0].directoryPersonId, linked.personId);
      await assert.rejects(
        demoStore().run(first.id, () =>
          scope.get("membership").selectFrom("people").selectAll().where("churchId", "=", second.id).execute()
        ),
        /Bound church differs/
      );
      console.log(
        "Verified repository writes, rollback, email, OAuth and MFA races, access logs, messaging, content, Commons, and tenant isolation"
      );
      phase("api");
      const { createApp } = await import("../../src/app.ts");
      const app = await createApp();
      const server = createServer((req, res) => KyselyPool.withDatabases(scope, () => app(req, res)));
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const url = "http://127.0.0.1:" + server.address().port + "/membership/churches/lookup/?subDomain=" + slug;
        const response = await fetch(url);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).id, first.id);
        console.log("Verified API church lookup from the restored SQLite copy");
        for (const concurrent of [1, 16, 64]) {
          const times = [];
          const start = performance.now();
          await Promise.all(
            Array.from({ length: concurrent }, async () => {
              for (let i = 0; i < Math.ceil(512 / concurrent); i++) {
                const t = performance.now();
                const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
                assert.equal(r.status, 200);
                assert.equal((await r.json()).id, first.id);
                times.push(performance.now() - t);
              }
            })
          );
          times.sort((a, b) => a - b);
          console.log(
            "Load API loopback",
            JSON.stringify({
              concurrent,
              requests: times.length,
              rps: Math.round((times.length * 1000) / (performance.now() - start)),
              p95: +times[486].toFixed(2),
              p99: +times[506].toFixed(2),
            })
          );
        }
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
  } finally {
    for (const tenant of files.values()) tenant.close();
    for (const client of scope.values()) await client.destroy();
  }
}
