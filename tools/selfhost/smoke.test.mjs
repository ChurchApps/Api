// Run against an isolated temporary directory after compiling the API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import life from "../../deploy/church-store/lifecycle.cjs";
import directoryV1 from "../shared-trial/directory-v1.json" with { type: "json" };
import tenantsV1 from "../shared-trial/tenants-v1.json" with { type: "json" };
import { latest } from "../shared-trial/schema.mjs";
import { bibleLookup, hostedBible } from "../../dist/shared/infrastructure/hostedBible.js";

test("Bible text is fetched from the public hosted API without caching or forwarding credentials", async t => {
  for (const path of ["/", "/KJV/books", "/KJV/JHN/chapters", "/KJV/chapters/JHN.3/verses",
    "/a81b73293d3080c9-01/verses/JHN.3.16-JHN.3.16", "/availableTranslations/api.bible"]) {
    assert.equal(bibleLookup(path, {}).href, "https://api.churchapps.org/content/bibles" + path);
  }
  for (const path of ["/stats", "/updateTranslations", "/../books", "/./books", "//other.host", "/%2e/books", "/KJV/updateCopyright"]) {
    assert.equal(bibleLookup(path, {}), undefined);
  }
  let hits = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    hits++;
    assert.equal(url.href, "https://api.churchapps.org/content/bibles/KJV/search?query=test+%26+more&limit=2");
    assert.equal(init.headers, undefined);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    return Response.json({ results: [] });
  });
  for (let i = 0; i < 2; i++) {
    let cache;
    const req = { method: "GET", path: "/KJV/search", query: { query: "test & more", limit: "2", jwt: "private" }, headers: { authorization: "Bearer private", cookie: "private" } };
    const res = { set: (_, policy) => (cache = policy), json: result => result };
    assert.deepEqual(await hostedBible(req, res), { results: [] });
    assert.match(cache, /no-store/);
  }
  assert.equal(hits, 2);
});

async function server(t) {
  const cwd = mkdtempSync(join(tmpdir(), "churchapps-test-"));
  for (const dir of ["config", "tools", "reports"]) symlinkSync(resolve(dir), join(cwd, dir), "dir");
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  socket.close();
  const root = "http://127.0.0.1:" + port;
  const home = join(cwd, "db");
  const env = { PATH: process.env.PATH, PORT: String(port), CONTENT_ROOT: root + "/content", API_SQLITE_HOME: home };
  const opts = { cwd, env };
  let child;
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const done = once(child, "exit");
    child.kill("SIGTERM");
    await done;
  }
  async function start() {
    child = spawn(process.execPath, [resolve("tools/selfhost/start.mjs")], { ...opts, stdio: ["ignore", "ignore", "inherit"] });
    for (let i = 0; i < 200 && child.exitCode === null; i++) {
      if ((await fetch(root + "/health").catch(() => null))?.ok) return;
      await sleep(100);
    }
    assert.fail("Server unavailable");
  }
  async function post(path, body, jwt) {
    const res = await fetch(root + path, {
      method: "POST", headers: { "Content-Type": "application/json", ...(jwt ? { Authorization: "Bearer " + jwt } : {}) },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 200, path);
    return res.json();
  }
  t.after(async () => {
    await stop();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { start, stop, root, home, opts, post };
}

test("fresh SQLite sign-up, login, church provisioning, disk content and restart", { timeout: 60000 }, async t => {
  const { start, stop, root, home, opts, post } = await server(t);
  await start();
  assert.equal((await fetch(root + "/content/bibles/stats")).status, 404);
  const email = "smoke@example.org";
  const password = randomBytes(20).toString("hex");
  const user = await post("/membership/users/register", { email, firstName: "École", lastName: "こんにちは", appName: "B1" });
  assert(user.authGuid);
  assert.equal(user.mailConfigured, false);
  const access = jwt => fetch(root + "/membership/users/hostAccess", { headers: { Authorization: "Bearer " + jwt } });
  const features = await (await fetch(root + "/membership/users/selfHostFeatures")).json();
  assert.deepEqual(features, { mail: false, youtube: false, vimeo: false, photos: false, ai: false });
  assert((await post("/membership/users/setPasswordGuid", { authGuid: user.authGuid, newPassword: password })).success);
  const login = () => post("/membership/users/login", { email, password, appName: "B1" });
  const initial = await login();
  assert(initial.user.jwt);
  assert.equal(initial.userChurches.length, 0);
  const church = await post("/membership/churches/add", {
    name: "Local Test", address1: "1 Main St", city: "Town", state: "MO", zip: "12345", country: "US"
  }, initial.user.jwt);
  const selection = await post("/membership/churches/select", { churchId: church.id }, initial.user.jwt);
  assert(selection.jwt && selection.person.id);
  assert.equal((await access(selection.jwt)).status, 403);
  assert.equal((await access("cak_invalid")).status, 403);
  const [file] = await post("/content/files", [{
    contentType: "website", contentId: "test", fileName: "sample.txt",
    fileType: "text/plain", fileContents: "data:text/plain;base64,dGVzdA=="
  }], selection.jwt);
  assert(file.contentPath.startsWith(root + "/content/"));
  await stop();
  const db = new DatabaseSync(join(home, "shared.sqlite"), { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) n FROM bibleVerseTexts").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM roleMembers").get().n, 0);
  assert.equal(db.prepare("SELECT engine FROM demoChurchStorage WHERE churchId=?").get(church.id).engine, "sqlite2");
  db.close();
  assert(!existsSync(join(home, "verses.sqlite")));
  const churchDb = new DatabaseSync(join(home, "churches", church.id + ".sqlite"), { readOnly: true });
  assert.equal(churchDb.prepare("SELECT count(*) n FROM membership_people WHERE id=?").get(selection.person.id).n, 1);
  churchDb.close();
  const key = readFileSync(join(home, "keys/jwt"));
  execFileSync(process.execPath, [resolve("tools/selfhost/grant-admin.mjs"), user.id, email], opts);
  await start();
  assert.equal((await fetch(file.contentPath)).status, 200);
  assert.equal(await (await fetch(file.contentPath)).text(), "test");
  const again = await login();
  assert(again.userChurches.some(c => c.church.id === church.id));
  assert(again.userChurches[0].apis.some(api => api.permissions.some(p => p.contentType === "Server" && p.action === "Admin")));
  assert.equal((await access(again.userChurches[0].jwt)).status, 200);
  const admin = await post("/membership/churches/select", { churchId: church.id }, again.user.jwt);
  assert.equal(admin.person.id, selection.person.id);
  const allowed = await access(admin.jwt);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("X-B1-Operator"), user.id);
  await stop();
  const replacement = randomBytes(20).toString("hex");
  execFileSync(process.execPath, [resolve("tools/selfhost/grant-admin.mjs"), "--reset", email], { ...opts, input: replacement });
  await start();
  assert.notEqual((await access(admin.jwt)).status, 200);
  const recovered = await post("/membership/users/login", { email, password: replacement, appName: "B1" });
  const active = recovered.userChurches[0].jwt;
  assert.equal((await access(active)).status, 200);
  await stop();
  const revoked = new DatabaseSync(join(home, "shared.sqlite"));
  revoked.prepare("DELETE FROM roleMembers WHERE userId=?").run(user.id);
  revoked.close();
  await start();
  assert.equal((await access(active)).status, 403);
  assert(key.equals(readFileSync(join(home, "keys/jwt"))));
});

test("self-host startup upgrades the directory and waits for direct access to upgrade an idle v2 church", { timeout: 60000 }, async t => {
  const { home, start, stop, root } = await server(t);
  const church = "TESTUP12345";
  const path = join(home, "churches", church + ".sqlite");
  const directory = join(home, "shared.sqlite");
  mkdirSync(join(home, "churches"), { recursive: true });
  mkdirSync(join(home, "keys"));
  for (const key of ["jwt", "encryption"]) {
    writeFileSync(join(home, "keys", key), randomBytes(16).toString("hex"), { mode: 0o600 });
  }
  const shared = new DatabaseSync(directory);
  try {
    for (const sql of directoryV1) shared.exec(sql);
    shared.exec("PRAGMA user_version=1");
    shared.prepare("INSERT INTO churches(id,subDomain) VALUES(?,?)").run(church, "mychurch");
  } finally {
    shared.close();
  }
  const old = new DatabaseSync(path);
  try {
    life.beginNewChurch(old);
    old.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    old.prepare("INSERT INTO manifest VALUES (?,?)").run(church, JSON.stringify(tenantsV1));
    life.createTables(old, church, tenantsV1, 2);
    life.initializeSchema(old, life.schemaMigrations.slice(0, 2));
    old.prepare("INSERT INTO membership_people(id,churchId,lastName) VALUES('one',?,?)").run(church, "山田");
    old.exec("COMMIT");
  } finally {
    old.close();
  }

  function inspect(file, check) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return check(db);
    } finally {
      db.close();
    }
  }
  const version = db => db.prepare("PRAGMA user_version").get().user_version;
  await start();
  inspect(directory, db => {
    assert.equal(version(db), latest);
    assert.equal(db.prepare("SELECT subDomain FROM churches WHERE id=?").get(church).subDomain, "mychurch");
  });
  const active = new DatabaseSync(directory);
  try {
    active.prepare("INSERT INTO demoChurchStorage(churchId,engine) VALUES(?, 'sqlite2')").run(church);
  } finally { active.close(); }
  await sleep(3000);
  assert.equal(inspect(path, version), 2);
  const response = await fetch(root + "/content/pages/public/" + church);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), []);
  for (let tries = 0; tries < 150 && inspect(path, version) === 2; tries++) await sleep(100);
  await stop();
  const history = () => inspect(path, db => {
    assert.equal(life.verify(db, church).version, life.schemaMigrations.length);
    assert.equal(db.prepare("SELECT lastName FROM membership_people").get().lastName, "山田");
    return db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  });
  const first = history();
  await start();
  await stop();
  assert.deepEqual(history(), first);
});

test("installer grant is private and single-use across registrations", { timeout: 60000 }, async t => {
  const { start, root, opts, home } = await server(t);
  await start();
  const setup = () => execFileSync(process.execPath, [resolve("tools/selfhost/grant-admin.mjs"), "--setup"],
    { ...opts, stdio: "pipe", encoding: "utf8" }).trim();
  const key = setup();
  assert.match(key, /^[a-f0-9]{64}$/);
  const register = async (name, token) => {
    const response = await fetch(root + "/membership/users/register", {
      method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", Cookie: "b1setup=" + token },
      body: JSON.stringify({ email: name + "@example.org", firstName: name, lastName: "Test", appName: "B1" })
    });
    const user = await response.json();
    assert(user.authGuid, JSON.stringify(user.errors));
    return user.id;
  };
  await register("stranger", "0".repeat(64));
  const owner = await register("owner", key);
  await register("replay", key);
  assert.throws(setup);
  const db = new DatabaseSync(join(home, "shared.sqlite"), { readOnly: true });
  try {
    const members = db.prepare("SELECT userId FROM roleMembers WHERE churchId='0' AND roleId='r1'").all();
    assert.deepEqual(members.map(m => m.userId), [owner]);
  } finally {
    db.close();
  }
});
