// No SQL, request parameters, credentials or responses cross the test boundary.
// Exercise fixed synthetic application requests on a fresh, isolated worker.
import "reflect-metadata";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { upgrade } from "./schema.mjs";

assert(
  !process.env.AWS_LAMBDA_FUNCTION_NAME &&
    !Object.keys(process.env).some((k) => k.endsWith("_CONNECTION_STRING") || k.startsWith("AWS_")),
);
assert(["offline", "worker"].includes(process.argv[2]));
process.umask(0o077);
process.env.TZ = "UTC";
const mode = process.argv[3];
if (mode) assert(process.argv[2] === "worker" && ["seed", "recover"].includes(mode));
const dir = mode ? join(tmpdir(), "directory-drill") : mkdtempSync(join(tmpdir(), "directory-"));
if (mode === "seed") mkdirSync(dir, { mode: 0o700 });
if (mode === "recover") {
  assert(statSync(join(dir, "shared.sqlite")).isFile());
  assert.equal(readFileSync(join(dir, "synthetic"), "utf8"), "offline directory drill");
}

const db = new DatabaseSync(join(dir, "shared.sqlite"));
db.exec("PRAGMA journal_mode=WAL");
let phase = "startup";
async function serve({ url, user, first, email, password, linked, access }) {
  if (mode === "seed") {
    // Only synthetic IDs. Derive a repeatable fixture password from the synthetic address.
    db.exec("CREATE TABLE firstBoot(id TEXT PRIMARY KEY, person TEXT NOT NULL, church TEXT NOT NULL)");
    db.prepare("INSERT INTO firstBoot VALUES(?,?,?)").run(user.id, linked.personId, first.id);
    writeFileSync(join(dir, "synthetic"), "offline directory drill", { flag: "wx", flush: true });
  }
  if (mode === "recover") {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const old = db
      .prepare(
        "SELECT f.*, u.email, c.subDomain FROM firstBoot f JOIN users u ON u.id=f.id JOIN churches c ON c.id=f.church",
      )
      .get();
    const r = await fetch(new URL("/membership/users/login", url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: old.email, password: "probe-" + old.email, appName: "Recovery" }),
    });
    assert.equal(r.status, 200);
    const p = await r.json();
    assert.equal(p.user.id, old.id);
    assert.equal(p.userChurches[0].person.id, old.person);
    assert.equal(p.userChurches[0].church.id, old.church);
    assert(!p.unavailableChurchIds);
    const lookup = new URL(url);
    lookup.searchParams.set("subDomain", old.subDomain);
    assert.equal((await (await fetch(lookup)).json()).id, old.church);
    console.log("Verified previous user, church and tenant person after replacement");
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      const op = req.url;
      if (op === "/login") {
        const r = await fetch(new URL("/membership/users/login", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password, appName: "Trial" }),
        });
        assert.equal(r.status, 200);
        const p = await r.json();
        assert.equal(p.user.id, user.id);
        assert.equal(p.userChurches[0].person.id, linked.personId);
        assert(p.user.jwt && !p.unavailableChurchIds);
      } else if (op === "/write") {
        const row = await access.create({ churchId: first.id, userId: user.id, appName: "試験" });
        assert.equal((await access.load(first.id, row.id)).appName, "試験");
      } else if (op === "/lookup") {
        const r = await fetch(url);
        assert.equal(r.status, 200);
        const item = await r.json();
        assert.equal(item.id, first.id);
        assert.equal(item.name, first.name);
      } else if (op === "/counts") {
        const { n } = db.prepare("SELECT count(*) n FROM accessLogs WHERE appName='試験'").get();
        res.end(String(n));
        return;
      } else {
        res.writeHead(404).end();
        return;
      }
      res.end("pass");
    } catch {
      res.writeHead(500).end("fail");
    }
  });
  server.listen(8080, process.env.TRIAL_BIND === "demo-private" ? "0.0.0.0" : "127.0.0.1");
  await once(server, "listening");
  console.log("Ready for synthetic requests");
  await once(server, "close");
}
try {
  process.chdir(dir);
  const { exercise } = await import("./exercise.mjs");
  assert(!Object.keys(process.env).some((k) => k.endsWith("_CONNECTION_STRING") || k.startsWith("AWS_")));
  const layout = upgrade(db);
  await exercise(
    db,
    dir,
    (p) => {
      phase = p;
    },
    layout,
    process.argv[2] === "worker" ? serve : undefined,
  );
  console.log("Verified offline API without any MySQL connection settings");
} catch (e) {
  console.error("Offline check failed", phase, e.code || e.name);
  if (!process.env.TRIAL_BIND) console.error(e);
  process.exitCode = 1;
} finally {
  db.close();
  if (!mode) rmSync(dir, { recursive: true, force: true });
}
