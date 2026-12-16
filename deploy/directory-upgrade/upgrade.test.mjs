import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { health } from "./health.mjs";
import { prepare } from "./preflight.mjs";
import baseline from "../../tools/shared-trial/directory-v1.json" with { type: "json" };
import { latest, upgrade } from "../../tools/shared-trial/schema.mjs";
import sources from "./sources.json" with { type: "json" };

function fixture(t, stage) {
  const home = mkdtempSync(join(tmpdir(), "directory-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const work = join(home, "private");
  const file = join(home, "shared.sqlite");
  const verses = join(home, "verses.sqlite");
  mkdirSync(work);
  const db = new DatabaseSync(file);
  try {
    for (const sql of baseline) db.exec(sql);
    db.exec("PRAGMA user_version=1");
    db.prepare("INSERT INTO users(id,email) VALUES(?,?)").run("user1", "José@example.org");
    if (stage === "prod") {
      db.exec("DROP TABLE bibleVerseTexts");
      writeFileSync(verses, "opaque sentinel");
    }
  } finally {
    db.close();
  }
  return { file, verses, work, check: operation => prepare(home, work, stage, operation) };
}

function read(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT email FROM users WHERE id='user1'").get().email, "José@example.org");
    return db.prepare("PRAGMA user_version").get().user_version;
  } finally {
    db.close();
  }
}

for (const stage of ["prod", "demo"]) {
  test(stage + " rehearsal upgrades only the private copy and final capture preserves the old receipt", async t => {
    const { file, verses, work, check } = fixture(t, stage);
    const bytes = readFileSync(file);
    assert.equal(await check("rehearse"), 1);
    assert.equal(read(join(work, "rehearse.sqlite")), latest);
    assert.deepEqual(readFileSync(file), bytes);
    await assert.rejects(check("verify"));
    assert.equal(await check("capture"), 1);
    assert.equal(read(join(work, "capture.sqlite")), 1);
    const live = new DatabaseSync(file);
    try { upgrade(live); } finally { live.close(); }
    assert.equal(await check("verify"), latest);
    if (stage === "prod") assert.equal(readFileSync(verses, "utf8"), "opaque sentinel");
  });
}

test("incompatible data fails before startup, preserving the whole original", async t => {
  const { file, check } = fixture(t, "demo");
  const db = new DatabaseSync(file);
  db.prepare("INSERT INTO users(id,email) VALUES (?,?)").run("user2", "Jose\u0301@example.org");
  db.close();
  const bytes = readFileSync(file);
  await assert.rejects(check("rehearse"), /unique/i);
  assert.deepEqual(readFileSync(file), bytes);
});

test("wrong database placement and newer files are refused", async t => {
  const { file, verses, check } = fixture(t, "prod");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version=1000");
  db.close();
  await assert.rejects(check("rehearse"));
  rmSync(verses);
  await assert.rejects(check("rehearse"));
});

for (const slot of ["a", "b", "demo"]) {
  test("relay checks use the active signed slot or the demo endpoint (" + slot + ")", () => {
    const stage = slot === "demo" ? "demo" : "prod";
    const key = "ab".repeat(32);
    const reply = { ok: true, version: latest, latest: 1, weekly: 1, bytes: 1234, live: stage === "prod", verseBytes: stage === "prod" ? 100 : 0 };
    function fake(...args) {
      const name = args[args.indexOf("--function-name") + 1];
      if (args[1] === "get-function-configuration") {
        assert.equal(name, "api-Prod-web");
        assert.equal(stage, "prod");
        return { state: "Active", update: "Successful", slot, key };
      }
      assert.equal(args[1], "invoke");
      const payload = JSON.parse(readFileSync(args[args.indexOf("--payload") + 1].replace("fileb://", "")));
      if (stage === "prod") {
        assert.equal(name, "api-Prod-signed-" + slot + "-directory");
        const auth = createHmac("sha256", key).update("api-Prod-directory/v1").digest("hex");
        assert.equal(payload.mac, createHmac("sha256", auth).update(payload.body).digest("hex"));
        assert.deepEqual(JSON.parse(payload.body).input, { op: "health" });
      } else {
        assert.equal(name, "api-demo-directory");
        assert.deepEqual(payload, { op: "health" });
      }
      writeFileSync(args.at(-1), JSON.stringify(reply));
      return { StatusCode: 200 };
    }
    assert.equal(health(stage, true, fake), latest);
    reply.version--;
    assert.equal(health(stage, false, fake), latest - 1);
    assert.throws(() => health(stage, true, fake));
    reply.latest = 0;
    assert.throws(() => health(stage, false, fake));
    reply.latest = 1;
    reply.verseBytes = stage === "prod" ? 0 : 1;
    assert.throws(() => health(stage, false, fake));
  });
}

test("unexpected source or signing configuration cannot reach a relay", () => {
  assert.throws(() => health("test", false, () => assert.fail()));
  assert.throws(() => health("prod", false, () => ({ state: "Active", update: "Successful", slot: "legacy" })));
  for (const path of sources) {
    assert.match(path, /^(?:(?:deploy\/demo-directory|tools\/shared-trial)\/[a-z0-9-]+\.(?:mjs|json)|src\/shared\/infrastructure\/demo\/sqliteSql\.ts)$/);
    assert(readFileSync(path).length > 0);
  }
  assert(sources.includes("tools/shared-trial/schema.mjs"));
});
