import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Kysely, MysqlDialect } from "kysely";
import { directory } from "../../../../../deploy/demo-directory/service.mjs";
import { upgrade } from "../../../../../tools/shared-trial/schema.mjs";
import { ChurchStore, type Request } from "../ChurchStore.js";
import { createDemoDirectoryPool } from "../DemoDirectoryPool.js";
import { archiveIdleChurches, reactivateChurch } from "../churchArchive.js";

test("archive uses both login signals, fences background work, retries lost replies and keeps church visibility", async t => {
  const dir = mkdtempSync(join(tmpdir(), "archive-directory-"));
  const file = join(dir, "directory.sqlite");
  const initial = new DatabaseSync(file);
  upgrade(initial);
  initial.close();
  const { execute, close, db } = directory(file, { log: console.warn });
  const pool = createDemoDirectoryPool(execute);
  const directoryDb = new Kysely<unknown>({ dialect: new MysqlDialect({ pool }) });
  t.after(async () => {
    await directoryDb.destroy();
    await close();
    rmSync(dir, { recursive: true, force: true });
  });
  const calls: Request[] = [];
  const store = new ChurchStore(() => directoryDb, async request => {
    calls.push(request);
    if (calls.length === 1 || calls.length === 3) throw Error("lost response");
    return { ok: true, church: request.church, digest: "a".repeat(64) };
  }, { sqliteDirectory: true, layout: [] });
  for (const id of [
    "old", "new", "payment", "logged", "accessed", "written", "hidden", "Hchi650pfrH"
  ]) {
    db.prepare("INSERT INTO churches(id,registrationDate) VALUES(?,datetime('now','-181 days'))").run(id);
    db.prepare("INSERT INTO demoChurchStorage(churchId,engine) VALUES(?,'sqlite2')").run(id);
    if (id !== "written") db.prepare("INSERT INTO demoOwnedRoutes VALUES('inactive',?,?,?)").run(id, id, id);
  }
  db.exec(`UPDATE churches SET registrationDate=CURRENT_TIMESTAMP WHERE id='new';
    UPDATE churches SET archivedDate=CURRENT_TIMESTAMP WHERE id='hidden';
    INSERT INTO demoOwnedRoutes VALUES('scan','payment/gateway','payment','payment');
    INSERT INTO accessLogs(id,churchId,loginTime) VALUES('1','logged',CURRENT_TIMESTAMP);
    INSERT INTO userChurches(id,churchId,lastAccessed) VALUES('1','accessed',CURRENT_TIMESTAMP);`);
  const run = () => archiveIdleChurches(store, () => 60000);
  await run();
  assert.equal(calls.length, 0);
  db.exec("INSERT INTO demoOwnedRoutes VALUES('storagePolicy','archive180','10','0')");
  await assert.rejects(run(), /awaiting retry/);
  assert(!(await store.sqliteChurches()).includes("old"));
  await run();
  await run();
  assert.deepEqual(calls.map(c => c.church), ["old", "old"]);
  assert.equal(calls[0].token, calls[1].token);
  assert.equal(db.prepare("SELECT archivedDate FROM churches WHERE id='old'").get().archivedDate, null);
  await assert.rejects(reactivateChurch(store, "old"));
  assert(!(await store.sqliteChurches()).includes("old"));
  await reactivateChurch(store, "old");
  assert((await store.sqliteChurches()).includes("old"));
  assert.equal(calls.at(-1).digest, "a".repeat(64));
  await run();
  assert.equal(calls.length, 4);
});
