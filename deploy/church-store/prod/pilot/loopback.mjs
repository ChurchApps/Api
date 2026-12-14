import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "mysql2/promise";
import bcrypt from "bcryptjs";
import { seed } from "./seed.mjs";
import { exercise } from "./exercise.mjs";
import { getLayout } from "../../../../tools/church-store/layout.ts";
import { createApp } from "../../../../src/app.ts";
import { demoStore, modules } from "../../../../src/shared/infrastructure/demo/ChurchStore.ts";
import { withPilotIdentity } from "../../../../src/shared/infrastructure/demo/productionPilot.ts";
import identity from "./identity.cjs";
import directory from "./directory.cjs";
for (const module of modules) {
  const url = new URL(process.env[module.toUpperCase() + "_CONNECTION_STRING"]);
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname === "/" + module + "_sqvalprodprep");
}
assert(!process.env.AWS_LAMBDA_FUNCTION_NAME && !process.env.AWS_ACCESS_KEY_ID);
const root = mkdtempSync("/tmp/pilot-db-");
const secret = randomBytes(32).toString("hex");
Object.assign(process.env, {
  ENVIRONMENT: "dev",
  EMAIL_ON_REGISTRATION: "false",
  JWT_SECRET: randomBytes(32).toString("hex"),
  ENCRYPTION_KEY: randomBytes(16).toString("hex"),
  STORE_DIR: root,
  STORE_SINGLE_PILOT: identity.church,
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
  await seed(execute, await getLayout());
  const hash = await bcrypt.hash(secret, 12);
  await directory.publish(db, hash, true);
  await db.execute("UPDATE users SET password=? WHERE id=? AND email=?", [hash, identity.user, identity.email]);
  const server = (await createApp()).listen(0, "127.0.0.1");
  await once(server, "listening");
  Object.assign(process.env, {
    ENVIRONMENT: "Prod",
    STAGE: "Prod",
    AWS_LAMBDA_FUNCTION_NAME: "api-Prod-web",
    AWS_REGION: "us-east-2",
  });
  withPilotIdentity(identity.user, () => {
    demoStore().transport = execute;
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const control = async () => {
    const r = await fetch(url + "/membership/users/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "demo@b1.church", password: "password", appName: "B1Admin" }),
    });
    assert(r.ok && (await r.json()).userChurches.some((x) => x.church.id === "CHU00000001"));
  };
  await control();
  await Promise.all([exercise(url, secret, true), control()]);
  await control();
  console.log("Simultaneous and subsequent MySQL logins passed");
  server.close();
} finally {
  await db.end();
  rmSync(root, { force: true, recursive: true });
}
process.exit(0);
