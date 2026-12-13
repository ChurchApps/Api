// Provision only a new synthetic file on a previously empty staging disk.
// The production directory has no assignment for it.
const assert = require("node:assert/strict");
const { randomBytes, createHash } = require("node:crypto");
const { readFileSync, writeFileSync, copyFileSync, constants } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { request } = require("node:https");
const { snapshot } = require("./lifecycle.cjs");
const id = () => "DRL" + randomBytes(6).toString("base64url");
const name = "Sunday 9 AM (SQLite update)";
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function rpc(body) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: Number(process.env.PORT || 8080),
        path: "/v1",
        method: "POST",
        ca: readFileSync("server.pem"),
        cert: readFileSync("client.pem"),
        key: readFileSync("client.key"),
        servername: "worker.prod.internal",
        minVersion: "TLSv1.3",
        rejectUnauthorized: true,
        signal: AbortSignal.timeout(5000),
      },
      (res) => {
        const data = [];
        res.on("error", reject);
        res.on("data", (chunk) => data.push(chunk));
        res.on("end", () => {
          try {
            const reply = JSON.parse(Buffer.concat(data).toString());
            assert(res.statusCode === 200 && reply.ok && reply.church === body.church);
            resolve(reply);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function main() {
  const dir = process.env.STORE_DIR;
  const release = process.env.STORE_RELEASE;
  assert(dir && /^[a-f0-9]{40}$/.test(release));
  let health;
  for (let i = 0; i < 45; i++) {
    try {
      health = await rpc({ op: "health" });
      break;
    } catch {
      await delay(500);
    }
  }
  assert(health?.mtls && health.engine === "sqlite" && health.release === release && health.offsite === false);
  const file = join(dir, "stage.json");
  if (process.argv[2] === "verify") {
    const saved = JSON.parse(readFileSync(file));
    const result = await rpc({
      church: saved.church,
      op: "query",
      module: "attendance",
      sql: "SELECT name FROM serviceTimes WHERE id=? AND churchId=?",
      args: [saved.timeId, saved.church],
    });
    assert(result.rows.length === 1 && result.rows[0].name === name);
    assert.equal(digest(join(dir, "stage-backup.sqlite")), saved.sha256);
    console.log("Synthetic record verified after restart");
    return;
  }
  assert.equal(process.argv[2], "create");
  const church = id(),
    timeId = id(),
    rolePermissionId = id(),
    memberPermissionId = id(),
    personId = id();
  const layout = JSON.parse(readFileSync("layout.json"));
  await rpc({ op: "create", church, layout });
  const { id: tx } = await rpc({ op: "begin", church });
  const rows = [
    [
      "membership",
      "people",
      { id: personId, firstName: "Storage", lastName: "Rehearsal", displayName: "Storage Rehearsal", removed: 0 },
    ],
    [
      "membership",
      "rolePermissions",
      { id: rolePermissionId, roleId: id(), apiName: "AttendanceApi", contentType: "Services", action: "View" },
    ],
    [
      "membership",
      "memberPermissions",
      {
        id: memberPermissionId,
        memberId: personId,
        contentType: "form",
        contentId: id(),
        action: "edit",
        emailNotification: 0,
      },
    ],
    [
      "attendance",
      "serviceTimes",
      { id: timeId, serviceId: id(), name, dayOfWeek: 0, startTime: "09:00:00", endTime: "10:15:00", removed: 0 },
    ],
  ];
  for (const [module, table, data] of rows) {
    const row = { churchId: church, ...data };
    const fields = Object.keys(row);
    const sql =
      "INSERT INTO " +
      table +
      " (" +
      fields.map((k) => "`" + k + "`").join(",") +
      ") VALUES (" +
      fields.map(() => "?").join(",") +
      ")";
    assert.equal((await rpc({ op: "query", church, module, tx, sql, args: Object.values(row) })).changes, 1);
  }
  await rpc({ op: "commit", church, tx });
  const source = await snapshot(join(dir, church + ".sqlite"), church, join(dir, "backups"), "drill");
  copyFileSync(source, join(dir, "stage-backup.sqlite"), constants.COPYFILE_EXCL);
  writeFileSync(
    file,
    JSON.stringify({
      church,
      timeId,
      rolePermissionId,
      memberPermissionId,
      sha256: digest(source),
      key: "churches/" + church + "/" + require("node:path").basename(source),
      release,
      tables: layout.length,
    }),
    { flag: "wx", mode: 0o600 },
  );
}
main().catch(() => {
  console.error("Private worker rehearsal failed");
  process.exitCode = 1;
});
