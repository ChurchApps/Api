import { authorize } from "./inventory.mjs";
import { copy, verifyVerseSource } from "../../tools/shared-trial/copy.mjs";
import { upgrade, latest } from "../../tools/shared-trial/schema.mjs";
import { captureReverseBaseline, reverseShared } from "../../tools/shared-trial/reverse.mjs";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { statfsSync, mkdtempSync, rmSync, statSync, createReadStream } from "node:fs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";

async function send(url, body, length) {
  assert(new URL(url).protocol === "https:" && new URL(url).hostname.endsWith(".amazonaws.com"));
  const r = await fetch(url, {
    method: "PUT",
    body,
    duplex: "half",
    redirect: "error",
    headers: {
      "content-length": String(length),
      "x-amz-server-side-encryption": "AES256",
      "if-none-match": "*",
    },
    signal: AbortSignal.timeout(120000),
  });
  assert.equal(r.status, 200);
}
export async function handler(event) {
  let phase = "authorize",
    dir,
    db;
  const start = Date.now();
  try {
    const { configs, data } = authorize(event);
    if (data.checkVerses) {
      phase = "verify-verses";
      await verifyVerseSource(configs.content, data.checkVerses);
      return { ok: true, verified: data.checkVerses.count, ms: Date.now() - start };
    }
    phase = "space";
    dir = mkdtempSync(tmpdir() + "/directory-");
    const fs = statfsSync(dir),
      available = fs.bavail * fs.bsize;
    const file = dir + "/shared.sqlite";
    db = new DatabaseSync(file);
    db.exec("PRAGMA temp_store=FILE; PRAGMA cache_size=-1600000; PRAGMA synchronous=OFF; BEGIN IMMEDIATE");
    const layout = [],
      manifest = [];
    const counts = await copy(
      db,
      false,
      (p) => {
        phase = p;
      },
      layout,
      undefined,
      (name) => configs[name],
      manifest,
      { verses: data.verses ? "only" : "skip" },
    );
    if (data.verses) {
      db.exec("PRAGMA user_version=1; COMMIT");
      phase = "verse-integrity";
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
      const bytes = statSync(file).size;
      assert(bytes < 5 * 1024 ** 3 && counts.total > 0);
      phase = "verse-baseline";
      const baseline = data.save ? captureReverseBaseline(db, manifest) : null;
      db.close();
      db = undefined;
      phase = "verse-digest";
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (data.save) {
        phase = "verse-upload";
        const text = JSON.stringify(baseline);
        await send(data.save.baseline, text, Buffer.byteLength(text));
        await send(data.save.snapshot, createReadStream(file), bytes);
      }
      return { ok: true, ...counts, bytes, sha256: hash.digest("hex"), ms: Date.now() - start };
    }
    db.exec("PRAGMA user_version=1; COMMIT");
    phase = "upgrade";
    upgrade(db);
    phase = "directory";
    const count = (sql) => db.prepare("SELECT COUNT(*) AS n FROM " + sql).get().n;
    const churches = count("churches"),
      users = count("users"),
      routes = count("demoOwnedRoutes"),
      owners = count("demoPublicOwners");
    const missing = count(
      "churches c LEFT JOIN demoChurchStorage s ON c.id=s.churchId COLLATE BINARY WHERE coalesce(s.engine,'')!='sqlite2'",
    );
    const ambiguous = count(
      "(SELECT churchId FROM demoChurchStorage GROUP BY churchId COLLATE NOCASE HAVING COUNT(*)>1)",
    );
    const bad = count("churches WHERE archivedDate IS NULL AND subDomain<>'' AND shared_domain_key(subDomain) IS NULL");
    const overlaps = count(
      "churches c JOIN demoOwnedRoutes r ON r.kind='site' AND shared_domain_key(r.routeKey)=shared_domain_key(c.subDomain) WHERE c.archivedDate IS NULL",
    );
    const status = {
      overlaps,
      ...counts,
      churches,
      users,
      routes,
      owners,
      missing,
      ambiguous,
      bad,
      available,
      version: latest,
      bytes: statSync(file).size,
    };
    if (
      overlaps ||
      missing ||
      ambiguous ||
      bad ||
      churches < 14000 ||
      users < 30000 ||
      routes < 70000 ||
      owners < 30000
    )
      return { phase, ...status };
    assert.equal(
      db.prepare("SELECT newChurchEngine FROM demoStorageSettings WHERE id=1").get().newChurchEngine,
      "sqlite2",
    );
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    phase = "baseline";
    const baseline = captureReverseBaseline(db, manifest);
    phase = "reverse";
    try {
      const result = await reverseShared(db, configs, baseline, { perSchema: true });
      assert.equal(result.changedTables.length, 0);
      status.reverseTables = result.tables;
    } catch (e) {
      const drift = e.message.startsWith("MySQL changed after the baseline in ");
      if (drift && !data.frozen) status.concurrentWrites = true;
      else throw e;
    }
    db.close();
    db = undefined;
    phase = "digest";
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    status.sha256 = hash.digest("hex");
    if (data.save) {
      phase = "backup";
      const text = JSON.stringify(baseline);
      await send(data.save.baseline, text, Buffer.byteLength(text));
      await send(data.save.snapshot, createReadStream(file), status.bytes);
    }
    return { ok: true, ...status, ms: Date.now() - start };
  } catch (e) {
    const line = Array.from(String(e.stack).matchAll(/index.js:(\d+)/g), (m) => m[1]).slice(0, 4);
    const reason =
      /^(Ambiguous active church route|Legacy email lookup changed|MySQL changed after the baseline|Missing reverse|Reverse sync requires|SQLite columns differ|MySQL columns differ|Unsupported|Unexpected directory|Directory layout|row digest|Shared migration|Invalid column|Missing scope|Duplicate SQLite|Unknown shared|UNIQUE constraint failed|NOT NULL constraint failed|no such table|assertion failed|Invalid reverse|Unsafe|Missing MySQL|MySQL table|SQLite contains out-of-scope)/.exec(
        e.message,
      )?.[1];
    return {
      phase,
      line,
      reason,
      code: /^[A-Z0-9_]{1,60}$/.test(e.code) ? e.code : "FAILED",
      errno: e.errcode,
      ms: Date.now() - start,
    };
  } finally {
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
