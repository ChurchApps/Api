import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "mysql2/promise";

import { getLayout } from "../../../../tools/church-store/layout.ts";
import { createApp } from "../../../../src/app.ts";
import { demoStore, modules } from "../../../../src/shared/infrastructure/demo/ChurchStore.ts";
import { discoverIronwood } from "../../../../src/shared/infrastructure/demo/ironwood.ts";

for (const module of modules) {
  const url = new URL(process.env[module.toUpperCase() + "_CONNECTION_STRING"]);
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname === "/" + module + "_sqvalprodprep");
}
assert(!process.env.AWS_LAMBDA_FUNCTION_NAME && !process.env.AWS_ACCESS_KEY_ID);
const root = mkdtempSync("/tmp/pilot-db-");

Object.assign(process.env, {
  ENVIRONMENT: "dev",
  EMAIL_ON_REGISTRATION: "false",
  JWT_SECRET: randomBytes(32).toString("hex"),
  ENCRYPTION_KEY: randomBytes(16).toString("hex"),
  STORE_DIR: root,

  SOCKET_PORT: "0",
  GOCURRICULUM_CLIENT_SECRET: "dev",
  GOCURRICULUM_FEEDS: "[]",
  GOOGLE_DRIVE_CLIENT_SECRET: "dev",
  ONEDRIVE_CLIENT_SECRET: "dev",
  AWS_EC2_METADATA_DISABLED: "true",
});
const { execute } = await import("../../store.cjs");
const db = await createConnection(process.env.MEMBERSHIP_CONNECTION_STRING);
try {
  const church = "Hchi650pfrH";
  const control = "CHU00000001";
  const [[owner]] = await db.execute("select id from users where email='demo@b1.church'");
  const { id: user } = owner;
  await db.query(
    "INSERT IGNORE INTO churches(id,name,subDomain,registrationDate) VALUES (?,'Ironwood Church','ironwood-loopback',NOW())",
    [church],
  );
  await db.query(
    "INSERT IGNORE INTO userChurches(id,userId,churchId,personId,lastAccessed) VALUES ('TSTIronLink',?,?,'TSTIronPrsn',NOW())",
    [user, church],
  );
  await db.query("INSERT IGNORE INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES ('roleUser',?,?,?)", [
    church + "/" + user,
    church,
    user,
  ]);
  await db.query(
    "INSERT INTO demoChurchStorage(churchId,engine) VALUES (?,'sqlite2') ON DUPLICATE KEY UPDATE engine='sqlite2'",
    [church],
  );
  await execute({ op: "create", church, layout: await getLayout() });
  const query = async (module, sql, args) => execute({ op: "query", module, church, sql, args });
  await query(
    "membership",
    "INSERT INTO people (id,churchId,displayName,firstName,lastName,removed,email) VALUES ('TSTIronPrsn',?,'Iron Test','Iron','Test',0,'demo@b1.church')",
    [church],
  );
  await query("membership", "INSERT INTO roles(id,churchId,name) VALUES ('TSTIronRole',?,'Editor')", [church]);
  await query(
    "membership",
    "INSERT INTO roleMembers(id,churchId,roleId,userId) VALUES ('TSTIronMemb',?,'TSTIronRole',?)",
    [church, user],
  );
  await query(
    "membership",
    "INSERT INTO rolePermissions(id,churchId,roleId,apiName,contentType,action) VALUES ('TSTIronPerm',?,'TSTIronRole','AttendanceApi','Services','Edit'),('TSTIronView',?,'TSTIronRole','MembershipApi','People','View')",
    [church, church],
  );
  const server = (await createApp()).listen(0, "127.0.0.1");
  await once(server, "listening");
  Object.assign(process.env, {
    ENVIRONMENT: "Prod",
    STAGE: "Prod",
    AWS_LAMBDA_FUNCTION_NAME: "api-Prod-web",
    AWS_REGION: "us-east-2",
  });
  discoverIronwood(() => {
    demoStore().transport = execute;
  });
  const url = "http://127.0.0.1:" + server.address().port;
  async function request(path, jwt, data) {
    const response = await fetch(url + path, {
      method: data ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(jwt ? { authorization: "Bearer " + jwt } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert(response.ok, path + " " + response.status);
    return response.json();
  }
  const login = async () => {
    const session = await request("/membership/users/login", null, {
      email: "demo@b1.church",
      password: "password",
      appName: "B1Admin",
    });
    const selected = session.userChurches.find((x) => x.church.id === church);
    assert(selected?.jwt && selected.person?.id === "TSTIronPrsn");
    const mysql = session.userChurches.find((x) => x.church.id === control);
    assert(mysql?.jwt);
    return [selected.jwt, mysql.jwt];
  };
  const [jwt, mysql] = await login();
  const [fields, old] = await Promise.all([
    request("/membership/personfields", jwt),
    request("/attendance/services", mysql),
  ]);
  assert(Array.isArray(fields) && old.length);
  const switched = await request("/membership/churches/select", mysql, { churchId: church });
  assert(switched.person?.id === "TSTIronPrsn");
  const [saved] = await request("/attendance/services", switched.jwt, [{ name: "Iron Test" }]);
  const [again] = await login();
  assert((await request("/attendance/services", again)).some((x) => x.id === saved.id));
  assert.deepEqual(await request("/attendance/services", mysql), old);
  assert.equal((await query("attendance", "SELECT id FROM services WHERE churchId=?", [church])).rows[0].id, saved.id);
  await db.execute("UPDATE demoChurchStorage SET engine='paused' WHERE churchId=?", [church]);
  const denied = await fetch(url + "/attendance/services", { headers: { authorization: "Bearer " + jwt } });
  assert.equal(denied.status, 503);
  assert.deepEqual(await request("/attendance/services", mysql), old);
  await db.execute("UPDATE demoChurchStorage SET engine='sqlite2' WHERE churchId=?", [church]);
  console.log("Mixed login, switching, fields, file write, re-login, MySQL control and maintenance checks passed");
  server.close();
} finally {
  await db.end();
  rmSync(root, { force: true, recursive: true });
}
process.exit(0);
