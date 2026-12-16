// Test-only pool for the existing Kysely routing dialect. One writer queue and a separate read-only connection for directory scans.
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Kysely, MysqlDialect } from "kysely";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.ts";
import { registerLocalWorker, demoStore } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.ts";
import { sqliteSql } from "../../src/shared/infrastructure/demo/sqliteSql.ts";
import { Environment } from "../../src/shared/helpers/Environment.ts";
import { modules } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { directoryReader } from "./reader.mjs";
import { adaptDirectorySql, withLanguage, currentLanguage } from "./language.mjs";
const schemas = [...modules, "commons", "reporting"];
function bind(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace("T", " ");
  if (typeof v === "boolean") return Number(v);
  if (v && typeof v === "object" && !ArrayBuffer.isView(v)) return JSON.stringify(v);
  return v ?? null;
}
function types(rows, fields) {
  for (const row of rows)
    for (const { name, type } of fields) {
      if (row[name] == null) continue;
      if (type === "BIT") row[name] = Boolean(row[name]);
      if (type === "JSON_TEXT") row[name] = JSON.parse(row[name]);
      if (["DATETIME", "DATE", "TIMESTAMP"].includes(type))
        row[name] = new Date(row[name].replace(" ", "T") + (row[name].length === 10 ? "T00:00:00Z" : "Z"));
    }

  return rows;
}
export function adapter(db, reader) {
  let tail = Promise.resolve();
  return {
    getConnection(cb) {
      // Acquire the writer on first use, and hold until release, including across
      // BEGIN/COMMIT. Reads in a transaction always use the owning connection.
      let release, acquired;
      cb(null, {
        release() {
          release?.();
        },
        query(sql, params, done) {
          async function execute() {
            const statement = sqliteSql(sql)
              .replace(/for update\s*$/i, "")
              .replaceAll(/collate ascii_general_ci/gi, "collate nocase")
              .replace(/^begin$/i, "begin immediate");
            const adapted = adaptDirectorySql(statement, params);
            if (!acquired && !/for update\s*$/i.test(sql) && adapted.sql.includes("shared_directory_like(")) {
              const { rows, fields } = await reader.query(statement, params.map(bind), currentLanguage());
              return types(rows, fields);
            }
            if (!acquired) {
              acquired = tail;
              tail = new Promise((resolve) => {
                release = resolve;
              });
            }
            await acquired;
            if (/for update\s*$/i.test(sql)) assert(db.isTransaction);
            const stmt = db.prepare(adapted.sql);
            const fields = stmt.columns();
            if (!fields.length) {
              const { changes, lastInsertRowid } = stmt.run(...adapted.params.map(bind));
              return { affectedRows: changes, changedRows: changes, insertId: lastInsertRowid };
            }
            return types(adapted.finish(stmt.all(...adapted.params.map(bind))), fields);
          }
          execute().then(
            (result) => done(null, result),
            (e) => {
              if ([1555, 2067].includes(e.errcode)) e.code = "ER_DUP_ENTRY";
              done(e);
            },
          );
        },
      });
    },
    end(cb) {
      cb();
    },
  };
}
export async function exercise(db, dir, phase, layout, serve, directoryPool, legacyLogin) {
  process.env.ENVIRONMENT = "dev";
  Environment.currentEnvironment = "dev";
  Environment.jwtSecret = randomBytes(32).toString("hex");
  if (directoryPool) (await import("@churchapps/apihelper")).EnvironmentBase.jwtSecret = Environment.jwtSecret;
  db.function("now", () => new Date().toISOString().slice(0, 19).replace("T", " "));
  db.function("curdate", () => new Date().toISOString().slice(0, 10));
  assert.equal(
    db.prepare("SELECT newChurchEngine FROM demoStorageSettings WHERE id=1").get().newChurchEngine,
    "sqlite2",
  );
  Environment.jwtExpiration = "1h";
  Environment.mauticUrl = "";
  process.env.STORE_DIR = dir;
  const { execute } = await import("../../deploy/church-store/store.cjs");
  assert(layout.length > 100);
  let loginReads;
  registerLocalWorker(async (input) => {
    if (loginReads && input.op === "query" && /^select/i.test(input.sql.trim())) loginReads.push(input.church);
    return execute(input);
  }, { sqliteDirectory: true, layout });
  console.log("Verified tenant layout", layout.length);
  const reader = directoryPool ? null : directoryReader(db.location());
  const pool = directoryPool ?? adapter(db, reader);
  const scope = new Map(
    schemas.map((m) => [
      m,
      new Kysely({
        dialect: modules.includes(m) ? new DemoDialect({ pool }, demoStore(), m) : new MysqlDialect({ pool }),
      }),
    ]),
  );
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
      const password = serve ? "probe-" + email : randomBytes(18).toString("hex");
      const user = await users.save({
        email,
        password: bcrypt.hashSync(password, 6),
        firstName: "Trial",
        lastName: "Synthetic",
      });
      assert.equal((await users.loadByEmail(email.toUpperCase())).id, user.id);
      const address = "Máría." + randomBytes(5).toString("hex") + "@例え.invalid";
      const multilingual = await users.save({
        email: address,
        firstName: "ماريا",
        lastName: "佐藤",
        password: bcrypt.hashSync(password, 6),
      });
      assert.equal((await users.loadByEmail(address.toUpperCase().normalize("NFD"))).id, multilingual.id);
      assert.equal(await users.loadByEmail(address.replace("á", "a")), null);
      const slug = "sq" + randomBytes(5).toString("hex");
      const first = await churches.save({ name: "Église · الكنيسة · 교회 · 教会 · सभा · ⛪", subDomain: slug }),
        second = await churches.save({ name: "Trial Beta", subDomain: slug + "b" });
      assert.equal((await churches.loadBySubDomain(slug)).id, first.id);
      for (const term of ["église", "الكنيسة", "교회", "教会", "सभा"])
        assert((await churches.search(term, false)).some((c) => c.id === first.id));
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
        /rollback probe/,
      );
      assert.equal(await churches.loadCount(), previous);
      if (directoryPool && !serve) {
        // Only exercise maintenance on an empty synthetic service fixture.
        const stale = await churches.save({ name: "Inactive", subDomain: slug + "c" });
        await links.save({ churchId: stale.id, userId: user.id, personId: "STALEUSER01" });
        db.prepare("UPDATE userChurches SET lastAccessed='2000-01-01' WHERE churchId=?").run(stale.id);
        await churches.deleteAbandoned(7);
        assert((await churches.load("", stale.id)).archivedDate);
        assert(!(await churches.load("", first.id)).archivedDate);
      }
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
      const storedCode = await codes.loadByCode(code.code);
      assert.equal(storedCode.expiresAt.getTime(), Math.floor(code.expiresAt.getTime() / 1000) * 1000);
      await race(() => codes.consume(code.id));
      const log = await access.create({ churchId: first.id, userId: user.id, appName: "Trial" });
      assert.equal((await access.load(first.id, log.id)).userId, user.id);
      phase("shared-modules");
      await race(() => mfa.replaceBackupCodes(user.id, "[]", "[1]"));
      await mfa.delete(user.id);
      const limits = await repo("LoginAttemptRepo");
      await Promise.all(Array.from({ length: 32 }, () => limits.increment(user.id, 300)));
      assert.equal(await limits.loadCount(user.id, 300), 32);
      const buckets = [
        { key: user.id, max: 32 },
        { key: "unused", max: 1 },
      ];
      assert.equal(await limits.exceedsLimit(buckets, 300), true);
      assert.equal(await limits.exceedsLimit([{ key: user.id, max: 33 }], 300), false);
      await limits.clear([user.id]);
      assert.equal(await limits.exceedsLimit(buckets, 300), false);
      assert.equal(await limits.loadCount(user.id, 300), 0);
      const jobs = await repo("JobRunRepo");
      const job = await jobs.create({ jobName: "Trial", startedAt: new Date(), status: "failed", durationMs: 123 });
      assert((await jobs.loadLatest()).some((r) => r.id === job.id));
      assert((await jobs.loadRecentFailures()).some((r) => r.id === job.id));
      const assets = await (await repo("AssetRepo", "commons")).search({ pageSize: 3 });
      assert.equal(assets.assets.length, Math.min(assets.total, 3));
      const songs = await (await repo("SongRepo", "commons")).loadPublishedSummaries();
      assert(songs.every(({ rank }) => Number.isFinite(rank)));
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
      assert(!db.prepare("SELECT name FROM sqlite_schema WHERE name='people'").get());
      await assert.rejects(demoStore().placement("NotAssigned"), /assignment/);
      for (const church of [first, second]) {
        await demoStore().run(church.id, () =>
          scope
            .get("membership")
            .insertInto("people")
            .values({
              id: linked.personId,
              churchId: church.id,
              firstName: "Trial",
              lastName: "Person",
              displayName: church.name,
              membershipStatus: church === first ? "Member" : "Other",
              removed: false,
            })
            .execute(),
        );
      }
      assert.equal((await links.loadForUser(user.id))[0].person.name.display, first.name);
      assert.equal((await churches.loadForUser(user.id))[0].person.membershipStatus, "Member");
      assert.equal((await churches.loadForUser(user.id, false))[0].directoryPersonId, linked.personId);
      await assert.rejects(
        demoStore().run(first.id, () =>
          scope.get("membership").selectFrom("people").selectAll().where("churchId", "=", second.id).execute(),
        ),
        /Bound church differs/,
      );
      console.log(
        "Verified repository writes, rollback, email, OAuth and MFA races, access logs, messaging, content, Commons, and tenant isolation",
      );
      // Guest sign-up runs without an authenticated tenant context. Check both
      // the stored preview and each page, since a stats error can be logged and swallowed.
      const { getMessagingModuleGateway } = await import("../../src/shared/modules/MessagingModuleGateway.ts");
      const conversations = await repo("ConversationRepo", "messaging");
      const messages = await repo("MessageRepo", "messaging");
      const notes = [];
      for (const text of ["زيارة", "visite"]) {
        const id = await getMessagingModuleGateway().createPersonNote(first.id, linked.personId, "Guest", text);
        notes.push(id);
        const row = await conversations.loadById(first.id, id);
        assert.equal(row.postCount, 1);
        assert.ok(row.firstPostId && row.firstPostId === row.lastPostId);
        const page = await messages.loadForConversationsPaginated(first.id, [id]);
        assert.equal(page.get(id)[0].id, row.firstPostId);
        assert.equal(page.get(id)[0].content, text);
      }
      assert.equal((await messages.loadForConversationsPaginated(first.id, notes)).size, 2);
      assert.equal((await messages.loadForConversationsPaginated(first.id, notes, 2, 1)).size, 0);
      assert.equal((await messages.loadForConversationsPaginated(second.id, notes)).size, 0);
      phase("api");
      const { createApp } = await import("../../src/app.ts");
      const app = await createApp();
      const server = createServer((req, res) =>
        withLanguage(req.headers["accept-language"], () => KyselyPool.withDatabases(scope, () => app(req, res))),
      );
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const url = "http://127.0.0.1:" + server.address().port + "/membership/churches/lookup/?subDomain=" + slug;
        const response = await fetch(url);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).id, first.id);
        console.log("Verified API church lookup from the restored SQLite copy");
        phase("login");
        const login = await fetch("http://127.0.0.1:" + server.address().port + "/membership/users/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password, appName: "Trial" }),
        });
        assert.equal(login.status, 200);
        const payload = await login.json();
        assert(payload.user.id === user.id && payload.user.jwt);
        assert(!payload.unavailableChurchIds && !payload.incompleteChurchRoleLookup);
        assert.equal(payload.userChurches.length, 1);
        assert.equal(payload.userChurches[0].person.id, linked.personId);
        const alt = await fetch(new URL("/membership/users/login", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: address.normalize("NFD").replace("例え", "xn--r8jz45g"),
            password,
            appName: "Trial",
          }),
        });
        assert.equal(alt.status, 200);
        assert.equal((await alt.json()).user.id, multilingual.id);
        if (legacyLogin) {
          const legacy = await fetch(new URL("/membership/users/login", url), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: legacyLogin.email.toUpperCase(), password: legacyLogin.password, appName: "Trial" }),
          });
          assert.equal(legacy.status, 200);
          assert.equal((await legacy.json()).user.id, legacyLogin.id);
          assert.equal((await users.load(legacyLogin.id)).email, legacyLogin.email);
        }
        console.log("Verified API login, internationalized email aliases, person selection and job history");
        if (serve) return await serve({ url, user, first, email, password, linked, access });
        if (directoryPool) {
          phase("api-registration");
          const post = async (path, body) => {
            const res = await fetch(new URL("/membership/churches/" + path, url), {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer " + payload.userChurches[0].jwt },
              body: JSON.stringify(body),
            });
            assert.equal(res.status, 200, "Church " + path);
            return res.json();
          };
          const created = await post("add", {
            name: "SQLite registration " + slug,
            address1: "1 Demo Way",
            city: "Example",
            state: "TX",
            zip: "75001",
            country: "US",
            appName: "B1Admin",
          });
          assert(created.id && created.id !== first.id);
          const selected = await post("select", { churchId: created.id });
          assert(selected.jwt && selected.church.id === created.id);
        }
        if (!directoryPool) {
          phase("new-account-linking");
          const { UserChurchHelper } = await import("../../src/modules/membership/helpers/UserChurchHelper.ts");
          for (const { id: churchId } of [first, second]) {
            await demoStore().run(churchId, async () => {
              const membership = scope.get("membership");
              await membership.updateTable("people").set({ email: address }).where("churchId", "=", churchId).where("id", "=", linked.personId).execute();
              if (churchId === second.id) await membership.insertInto("people").values({
                id: "LINKTRIAL02", churchId, email: address, firstName: "Other", lastName: "Person", removed: false,
              }).execute();
            });
          }
          assert.equal(await UserChurchHelper.createForNewUser(multilingual.id, address), true);
          assert(!(await links.loadByUserId(multilingual.id, first.id)));
          assert.equal(await UserChurchHelper.createForNewUser(multilingual.id, address, first.id), true);
          assert.equal((await links.loadByUserId(multilingual.id, first.id)).personId, linked.personId);
          assert(!(await links.loadByUserId(multilingual.id, second.id)));
          assert.equal(await UserChurchHelper.createForNewUser(multilingual.id, address, second.id), true);
          assert(!(await links.loadByUserId(multilingual.id, second.id)));
          console.log("Verified explicit single-church account linking, no discovery and ambiguous matches");
          phase("selected-church");
          await links.save({ churchId: second.id, userId: user.id, personId: linked.personId });
          for (const { id: churchId } of [first, second]) {
            await demoStore().run(churchId, async () => {
              const role = await (await repo("RoleRepo")).save({ churchId, name: "Trial" });
              await (await repo("RoleMemberRepo")).save({ churchId, userId: user.id, roleId: role.id });
              const permissions = await repo("RolePermissionRepo");
              for (const [roleId, contentType, action] of [[role.id, "People", "View"], [role.id, "Server", "Admin"], [null, "People", "Edit Self"]]) {
                await permissions.save({ churchId, roleId, apiName: "MembershipApi", contentType, action });
              }
              const settings = await repo("SettingRepo");
              await settings.save({ churchId, keyName: "logoLight", value: "公開", public: true });
              await settings.save({ churchId, keyName: "logoDark", value: "private", public: false });
            });
          }
          const refresh = async (selection, expected) => {
            loginReads = [];
            const response = await fetch(new URL("/membership/users/login", url), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jwt: payload.user.jwt, ...selection }),
            });
            assert.equal(response.status, 200);
            const data = await response.json();
            assert.equal(data.userChurches.length, 2);
            assert(!data.incompleteChurchRoleLookup && !data.unavailableChurchIds);
            assert.deepEqual(loginReads.sort(), [...expected].sort());
            loginReads = undefined;
            for (const uc of data.userChurches) {
              if (!expected.includes(uc.church.id)) {
                assert(uc.deferred && !uc.jwt && !uc.apis.length && !uc.groups.length && !uc.church.settings.length);
                continue;
              }
              assert(uc.jwt && !uc.deferred && uc.person.id === linked.personId);
              const api = uc.apis.find(a => a.keyName === "MembershipApi");
              assert(api.jwt && api.permissions.some(p => p.action === "View"));
              assert(!api.permissions.some(p => p.contentType === "Server"));
              assert.equal(api.permissions.some(p => p.action === "Edit Self"), uc.church.id === first.id);
              assert.deepEqual(uc.church.settings.map(s => s.value), ["公開"]);
            }
          };
          await refresh({}, [first.id, second.id]);
          await refresh({ churchMode: "selected" }, []);
          await refresh({ churchMode: "selected", churchId: "NotAssigned" }, []);
          for (const churchId of [first.id, second.id, first.id]) await refresh({ churchMode: "selected", churchId }, [churchId]);
          console.log("Verified one church read per selection, legacy logins, isolation and switching");
        }
        phase("api-load");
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
            }),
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
            }),
          );
        }
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
  } finally {
    await reader?.close();
    for (const client of scope.values()) await client.destroy();
  }
}
