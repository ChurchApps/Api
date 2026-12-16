import "reflect-metadata";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { Kysely, MysqlDialect } from "kysely";
import { adapter } from "./exercise.mjs";
import { upgrade } from "./schema.mjs";
import { directoryReader } from "./reader.mjs";
import { withLanguage } from "./language.mjs";
test("directory scans leave the writer available, retain request locale and honor transaction visibility", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "reader-"));
  const db = new DatabaseSync(join(dir, "test.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  upgrade(db);
  const reader = directoryReader(db.location());
  const pool = adapter(db, reader);
  const client = new Kysely({ dialect: new MysqlDialect({ pool }) });
  t.after(async () => {
    await client.destroy();
    await reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const insert = db.prepare("INSERT INTO churches (id,name,subDomain) VALUES (?,?,?)");
  const titles = [
    "Église Communauté de l’Espoir",
    "Iglesia de la comunidad de San José",
    "Evangelisch-Lutherische Kirchengemeinde",
    "Ålands församling",
    "Международная церковь",
    "Ευαγγελική Εκκλησία",
    "第一浸信會",
    "مركز الكنيسة المسيحية",
    "राष्ट्रीय मसीही सभा",
    "東京国際教会",
    "한인교회",
    "โบสถ์คริสเตียน",
  ];
  db.exec("BEGIN");
  for (let i = 0; i < 15000; i++) insert.run(String(i), titles[i % titles.length] + " " + i, "sq" + i);
  db.exec("INSERT INTO users(id,email) VALUES('owner','é@example.invalid'); COMMIT");
  const scan = (conn, word) =>
    conn
      .selectFrom("churches")
      .selectAll()
      .where("name", "like", "%" + word + "%")
      .orderBy("name")
      .limit(50)
      .execute();
  const start = performance.now();
  let scanning = true;
  const pending = withLanguage("fr", () => scan(client, "eglise")).finally(() => {
    scanning = false;
  });
  const timings = [];
  while (scanning && timings.length < 400) {
    await sleep(8);
    const now = performance.now();
    const user = await client
      .selectFrom("users")
      .select("id")
      .where("email", "=", "É@EXAMPLE.INVALID")
      .executeTakeFirst();
    assert.equal(user.id, "owner");
    await client
      .insertInto("accessLogs")
      .values({ id: "log" + timings.length, userId: user.id })
      .execute();
    timings.push(performance.now() - now);
  }
  const result = await pending;
  assert(timings.length > 1);
  assert.equal(result.length, 50);
  assert(result.every((row) => row.name.startsWith("Église")));
  timings.sort((a, b) => a - b);
  console.log(
    "Directory scan",
    JSON.stringify({
      churches: 15000,
      ms: Math.round(performance.now() - start),
      pairs: timings.length,
      p95ms: +timings[Math.floor(timings.length * 0.95)].toFixed(2),
    }),
  );
  await assert.rejects(reader.query("DELETE FROM churches", [], "en"));
  const [sv, en] = await Promise.all(["sv", "en"].map((locale) => withLanguage(locale, () => scan(client, "alands"))));
  assert.equal(sv.length, 0);
  assert.equal(en.length, 50);
  await assert.rejects(
    client.transaction().execute(async (trx) => {
      await trx.insertInto("churches").values({ id: "extra", name: "Övre" }).execute();
      const before = await trx
        .selectFrom("churches")
        .selectAll()
        .where("id", "=", "extra")
        .where("name", "like", "%ovre%")
        .execute();
      assert.equal(before.length, 1);
      throw new Error("rollback search");
    }),
    /rollback search/,
  );
  assert.equal(db.prepare("SELECT COUNT(*) n FROM churches").get().n, 15000);
});
