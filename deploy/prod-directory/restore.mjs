// Restore the two independent sources into a disposable Lambda disk. No cloud writes.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { registerLanguage } from "../../tools/shared-trial/language.mjs";
import { latest } from "../../tools/shared-trial/schema.mjs";

export async function restore(file, source) {
  const url = new URL(source.url);
  assert.equal(url.protocol, "https:");
  assert.equal(url.hostname, "api-prod-directory-428019619026-us-east-2.s3.us-east-2.amazonaws.com");
  const reply = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(240000) });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("x-amz-server-side-encryption"), "AES256");
  const digest = createHash("sha256");
  await pipeline(
    reply.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        digest.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
  );
  assert.equal(statSync(file).size, source.size);
  assert.equal(digest.digest("base64"), source.sha);
}

export function validate(db, verses) {
  registerLanguage(db);
  db.prepare("ATTACH DATABASE ? AS verses").run(verses);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, latest);
  for (const schema of ["main", "verses"]) {
    const rows = db.prepare("PRAGMA " + schema + ".integrity_check(1)").all();
    assert(rows.length === 1 && rows[0].integrity_check === "ok");
  }
  const count = (path) => db.prepare("select count(*) n from " + path).get().n;
  const churches = count("churches"),
    users = count("users"),
    texts = count("verses.bibleVerseTexts");
  assert(churches > 14000 && users > 30000 && texts > 0);
  assert.equal(
    count(
      "churches c left join demoChurchStorage s on c.id=s.churchId collate binary where coalesce(s.engine,'')<>'sqlite2'",
    ),
    0,
  );
  const n = count("assignmentLocks");
  db.exec("BEGIN IMMEDIATE; INSERT INTO assignmentLocks VALUES('rehearsal','rehearsal',1); ROLLBACK");
  assert.equal(count("assignmentLocks"), n);
  return { churches, users, texts };
}

export async function handler(event) {
  let phase = "authorize",
    dir,
    db;
  try {
    assert(typeof event === "string" && Date.now() < Number(process.env.EXPIRES));
    assert.equal(createHash("sha256").update(event).digest("hex"), process.env.CHALLENGE);
    const data = JSON.parse(event);
    assert.deepEqual(Object.keys(data).sort(), ["nonce", "shared", "verses"]);
    assert.match(data.nonce, /^[0-9a-f]{32}$/);
    dir = mkdtempSync(tmpdir() + "/restore-");
    for (const name of ["shared", "verses"]) {
      phase = name;
      await restore(dir + "/" + name + ".sqlite", data[name]);
    }
    phase = "integrity";
    db = new DatabaseSync(dir + "/shared.sqlite");
    db.exec("PRAGMA cache_size=-1400000");
    return { ok: true, ...validate(db, dir + "/verses.sqlite") };
  } catch (e) {
    return { phase, code: /^[A-Z0-9_]{1,60}$/.test(e.code) ? e.code : "FAILED" };
  } finally {
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
