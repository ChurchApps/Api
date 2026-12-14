// API process gets only loopback databases, throwaway JWT keys and a restricted IPC channel.
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createConnection } from "mysql2/promise";
import { ensurePublicRegistry } from "../registry.mjs";
import { databaseConfig } from "../../../tools/church-store/transfer.mjs";
import { demoStore, registerLocalWorker } from "../../../src/shared/infrastructure/demo/ChurchStore.ts";
import { createApp } from "../../../src/app.ts";
import lifecycle from "../lifecycle.cjs";
import { DatabaseSync } from "node:sqlite";

const registrations = process.argv.includes("--registrations");
const suffix = registrations && process.argv.includes("--local") ? "sqvalnewchurch" : "sqvalprodprep";
const { schemas } = databaseConfig(suffix);
assert(process.env.ENVIRONMENT === "dev" && process.env.EMAIL_ON_REGISTRATION === "false");
assert(!process.env.AWS_ACCESS_KEY_ID && !process.env.AWS_SECRET_ACCESS_KEY && !process.env.AWS_LAMBDA_FUNCTION_NAME);
assert(process.env.DOING_MEMBERSHIP_CONNECTION_STRING === process.env.MEMBERSHIP_CONNECTION_STRING);
const local = process.argv[2] === "--local";
assert(local || process.send);
const root = process.env.STORE_DIR;
const worker = local ? (await import("../store.cjs")).default : null;
const pending = new Map();
let seq = 0,
  church,
  retired = false,
  phase = "directory";
if (!local)
  process.on("message", ({ id, answer }) => {
    const entry = pending.get(id);
    pending.delete(id);
    if (answer) entry.resolve(answer);
    else entry.reject(Error("Remote operation failed"));
  });
function send(input) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    process.send({ id, input });
  });
}
const transport = async (input) => {
  assert(!retired);
  if (input.op === "create") {
    assert(!church && /^[a-zA-Z0-9_-]{11}$/.test(input.church) && input.church !== "CHU00000001");
    church = input.church;
  }
  assert(church && input.church === church);
  const json = JSON.parse(JSON.stringify(input));
  if (!local) return send(json);
  return JSON.parse(JSON.stringify(await worker.execute(json, registrations)));
};
if (!registrations) registerLocalWorker(transport);
async function main() {
  const conn = await createConnection(process.env.MEMBERSHIP_CONNECTION_STRING);
  const sql = async (q, args = []) => (await conn.execute(q, args))[0];
  await sql(
    "CREATE TABLE IF NOT EXISTS demoChurchStorage (churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine varchar(8) NOT NULL, assignedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
  );
  await ensurePublicRegistry(conn);
  assert.deepEqual(await sql("select churchId from demoChurchStorage"), []);
  await sql("UPDATE demoStorageSettings SET newChurchEngine='sqlite2' WHERE id=1");
  const app = await createApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (registrations) {
    Object.assign(process.env, {
      ENVIRONMENT: "Prod",
      STAGE: "Prod",
      AWS_REGION: "us-east-2",
      AWS_LAMBDA_FUNCTION_NAME: "api-Prod-web",
      CHURCH_STORE_REGISTRATIONS: "1",
    });
    demoStore().transport = transport;
  }
  const request = async (path, jwt, data) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method: data ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(90000),
      headers: { "content-type": "application/json", ...(jwt ? { authorization: "Bearer " + jwt } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert(response.ok, "API " + response.status + " during " + phase);
    return response.json();
  };
  const login = () =>
    request("/membership/users/login", null, { email: "demo@b1.church", password: "password", appName: "B1Admin" });
  const control = "CHU00000001";
  phase = "control login";
  const original = (await login()).userChurches.find((c) => c.church.id === control);
  assert(original?.jwt);
  const before = await request("/attendance/services", original.jwt);
  assert(before.length && !church);
  phase = "register";
  const name = "Storage Canary " + randomBytes(7).toString("hex");
  const created = await request("/membership/churches/add", original.jwt, {
    name,
    address1: "1 Test Way",
    city: "Example",
    state: "TX",
    zip: "75001",
    country: "US",
    appName: "B1Admin",
  });
  assert(church && created.id === church && created.name === name);
  await sql("UPDATE demoStorageSettings SET newChurchEngine='mysql' WHERE id=1");
  assert.deepEqual(await sql("SELECT churchId,engine FROM demoChurchStorage"), [
    { churchId: church, engine: "sqlite2" },
  ]);
  phase = "select";
  const selected = await request("/membership/churches/select", original.jwt, { churchId: church });
  assert(selected.person?.id && selected.jwt);
  assert(Array.isArray(await request("/membership/personfields", selected.jwt)));
  phase = "re-login";
  const checkLogin = async () => {
    const session = await login();
    assert(!session.unavailableChurchIds?.length);
    const found = session.userChurches.find((c) => c.church.id === church);
    assert(found?.jwt && found.person?.id === selected.person.id);
    assert(session.userChurches.some((c) => c.church.id === control));
    return found.jwt;
  };
  const jwt = await checkLogin();
  console.log("Verified API registration, selection, person fields and identical person after login");
  phase = "write";
  const [service] = await request("/attendance/services", jwt, [{ name }]);
  assert(service.id);
  if (registrations) {
    const services = await request("/attendance/services", await checkLogin());
    assert(services.some((row) => row.id === service.id && row.name === name));
    assert.deepEqual(await request("/attendance/services", original.jwt), before);
    for (const [module, table] of [
      ["membership", "roles"],
      ["membership", "roleMembers"],
      ["membership", "people"],
      ["attendance", "services"],
    ]) {
      assert.equal(
        (await sql("SELECT count(*) n FROM " + schemas.get(module) + "." + table + " WHERE churchId=?", [church]))[0].n,
        0,
      );
    }
    console.log("Verified registration, SQLite-only writes, MySQL control and storage selection after a policy pause");
    await conn.end();
    server.close();
    return;
  }
  const snapshot = async (number) => {
    if (local)
      return (await import("../lifecycle.cjs")).default.snapshot(join(root, church + ".sqlite"), church, root, "drill");
    return (await send({ op: "waitForBackup", church, name, number })).path;
  };
  const verifySnapshot = (file, count) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const { physicalVersion } = lifecycle.verify(db, church);
      assert.equal(
        db
          .prepare(
            "select count(*) as n from " +
              lifecycle.physical("attendance", "services", physicalVersion) +
              " where churchId=? and name like ?",
          )
          .get(church, name + "%").n,
        count,
      );
      assert(
        db
          .prepare(
            "select count(*) as n from " +
              lifecycle.physical("membership", "roleMembers", physicalVersion) +
              " where churchId=?",
          )
          .get(church).n > 0,
      );
    } finally {
      db.close();
    }
  };
  phase = "first backup";
  verifySnapshot(await snapshot(1), 1);
  phase = "second write";
  const [later] = await request("/attendance/services", jwt, [{ name: name + " second" }]);
  assert(later.id && later.id !== service.id);
  for (const [module, table] of [
    ["membership", "roleMembers"],
    ["membership", "people"],
    ["attendance", "services"],
  ]) {
    assert.equal(
      (await sql("SELECT count(*) n FROM " + schemas.get(module) + "." + table + " WHERE churchId=?", [church]))[0].n,
      0,
    );
  }
  phase = "second backup";
  const file = await snapshot(2);
  verifySnapshot(file, 2);
  console.log("Verified two successive snapshots and SQLite-only membership and attendance writes");
  phase = "retire";
  retired = true;
  if (!local) assert((await send({ op: "retire", church })).stopped);
  phase = "restore";
  execFileSync(
    process.execPath,
    ["tools/church-store/transfer.mjs", "to-mysql", "--church", church, "--sqlite", file, "--scratch-suffix", suffix],
    { stdio: "inherit" },
  );
  await conn.beginTransaction();
  for (const t of ["demoOwnedRoutes", "demoPublicOwners", "demoChurchStorage"])
    await sql("DELETE FROM " + t + " WHERE churchId=?", [church]);
  await conn.commit();
  phase = "rollback login";
  const restoredJwt = await checkLogin();
  const rows = await request("/attendance/services", restoredJwt);
  assert(
    rows.some((r) => r.id === service.id && r.name === name) &&
      rows.some((r) => r.id === later.id && r.name === name + " second"),
  );
  assert.deepEqual(await request("/attendance/services", original.jwt), before);
  assert(Array.isArray(await request("/membership/personfields", restoredJwt)));
  console.log("Verified rollback login, latest writes, permissions and original MySQL control with SQLite offline");
  await conn.end();
  server.close();
}
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Canary failed during " + phase);
    if (local) console.error(err.message, err.stack?.split("\n")[1]);
    process.exit(1);
  });
