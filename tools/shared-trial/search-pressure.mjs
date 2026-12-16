// Local synthetic traffic only. Exercises the same connection manager as the EC2 directory.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { directory } from "../../deploy/demo-directory/service.mjs";
import { upgrade } from "./schema.mjs";
const tmp = mkdtempSync(join(tmpdir(), "directory-pressure-")),
  file = join(tmp, "fixture.sqlite");
const db = new DatabaseSync(file);
upgrade(db);
db.exec("BEGIN");
const church = db.prepare("INSERT INTO churches(id,name,subDomain) VALUES (?,?,?)");
const user = db.prepare("INSERT INTO users(id,email) VALUES (?,?)");
const labels = [
  "Iglesia de la Comunidad",
  "Église de la paix",
  "Grace Community Church",
  "教会",
  "한국어",
  "الكنيسة",
  "Церковь",
  "Kirche",
];
for (let i = 0; i < 15000; i++) {
  church.run(String(i), labels[i % 8] + " " + i, "slug" + i);
  user.run("u" + i, "u" + i + "@example.invalid");
}
db.exec("COMMIT");
db.close();
const svc = directory(file);
const request = (sql, args, locale = "en-US") => svc.execute({ op: "query", module: "membership", sql, args, locale });
let n = 0;
try {
  for (const concurrency of [1, 4, 8, 16]) {
    const start = performance.now();
    const scans = Array.from({ length: concurrency }, async (_, i) => {
      const result = await request(
        "select * from `churches` where (`name` like ? or `id` = ?) and `archivedDate` is null order by `name` limit ?",
        ["%" + labels[i % 8].split(" ")[0] + "%", "x", 50],
        i > 7 ? "fr" : "en",
      );
      return result.ok && result.rows.length === 50 ? performance.now() - start : 0;
    });
    const rates = [];
    let finished = false;
    const pending = Promise.all(scans).then((r) => {
      finished = true;
      return r;
    });
    while (!finished) {
      const time = performance.now(),
        idx = n++ % 15000;
      assert.equal(
        (await request("select id from `users` where `email` = ?", ["U" + idx + "@example.invalid"])).rows[0].id,
        "u" + idx,
      );
      assert.equal((await request("insert into accessLogs(id,userId) values(?,?)", ["a" + n, "u" + idx])).changes, 1);
      rates.push(performance.now() - time);
      await sleep(8);
    }
    const results = await pending;
    assert(results.every(Boolean), "Directory scan failed");
    rates.sort((a, b) => a - b);
    console.log({
      concurrency,
      success: results.filter(Boolean).length,
      slowestMs: Math.round(Math.max(...results)),
      lookupWritePairs: rates.length,
      userReadWriteP95Ms: +rates[Math.floor(rates.length * 0.95)].toFixed(2),
    });
  }
  assert.equal(svc.db.prepare("select count(*) n from accessLogs").get().n, n);
} finally {
  await svc.close();
  rmSync(tmp, { recursive: true, force: true });
}
