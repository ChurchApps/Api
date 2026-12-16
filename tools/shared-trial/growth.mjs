// Synthetic, disk-backed directory only. A separate event loop owns SQLite so
// client timings include queueing behind all concurrent requests and commits.
import { Worker, isMainThread, workerData, parentPort } from "node:worker_threads";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { directory } from "../../deploy/demo-directory/service.mjs";
import { upgrade } from "./schema.mjs";

const titles = [
  "First Community Church",
  "Iglesia de la Comunidad",
  "Église de la paix",
  "United Methodist Church",
  "Grace Fellowship",
  "First Baptist Church",
  "الكنيسة",
  "한인교회",
];
function seed(file, churches, users) {
  const db = new DatabaseSync(file);
  try {
    upgrade(db);
    db.exec("BEGIN");
    const insert = (table, columns) =>
      db.prepare("insert into " + table + "(" + columns + ") values(" + columns.split(",").map(() => "?") + ")");
    const c = insert("churches", "id,name,subDomain");
    const s = insert("demoChurchStorage", "churchId,engine");
    const route = insert("demoOwnedRoutes", "kind,routeKey,entityId,churchId");
    const u = insert("users", "id,email,firstName,lastName");
    const link = insert("userChurches", "id,userId,churchId,personId");
    for (let i = 0; i < churches; i++) {
      c.run("c" + i, titles[i % titles.length] + " " + i, "site" + i);
      s.run("c" + i, "sqlite2");
      route.run("inactive", "c" + i, "c" + i, "c" + i);
    }
    for (let i = 0; i < users; i++) {
      u.run("u" + i, "member" + i + "@example.invalid", "Marie", "Müller");
      link.run("l" + i, "u" + i, "c" + (i % churches), "p" + i);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
if (!isMainThread) {
  const svc = directory(workerData);
  parentPort.on("message", async ({ serial, query }) => {
    if (!query) {
      const count = svc.db.prepare("select count(*) n from accessLogs").get().n;
      await svc.close();
      parentPort.postMessage({ serial, count });
      parentPort.close();
    } else {
      const result = await svc.execute({ op: "query", module: "membership", ...query });
      parentPort.postMessage({ serial, ...result });
    }
  });
  parentPort.postMessage("ready");
}

function stats(times) {
  const sorted = times.toSorted((a, b) => a - b);
  const p = (q) => Number(sorted[Math.ceil(q * times.length) - 1].toFixed(2));
  return { n: times.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1) };
}

async function measure(file, churches, users, peak) {
  seed(file, churches, users);
  const w = new Worker(new URL(import.meta.url), { workerData: file, env: {} });
  try {
    await once(w, "message");
    let serial = 0,
      writes = 0;
    const pending = new Map();
    w.on("message", ({ serial, ...result }) => {
      pending.get(serial)(result);
      pending.delete(serial);
    });
    function run(sql, args, locale = "en-US") {
      return new Promise((resolve) => {
        pending.set(++serial, resolve);
        w.postMessage({ serial, query: sql ? { sql, args, locale } : null });
      });
    }
    const placement =
      "select s.churchId,s.engine,exists(select 1 from demoOwnedRoutes i where i.kind='inactive' and i.routeKey=s.churchId) as inactive from demoChurchStorage s where s.churchId COLLATE ascii_general_ci=?";
    const email = "select id from `users` where `email` = ?";
    const links =
      "select c.id from userChurches uc join churches c on c.id=uc.churchId where uc.userId=? and c.archivedDate is null";
    const site = "select id from `churches` where `subDomain` = ?";
    const lookup = "select * from `churches` where `id` = ?";
    const insert = "insert into accessLogs(id,userId,churchId,loginTime) values(?,?,?,now())";
    for (const parallel of [...new Set([1, 8, peak, peak * 2])]) {
      const times = [],
        routes = [],
        writeTimes = [];
      let next = 0;
      const start = performance.now();
      await Promise.all(
        Array.from({ length: parallel }, async () => {
          while (next < 2000) {
            const i = next++,
              idx = (i * 7919) % users,
              user = "u" + idx,
              cid = "c" + (idx % churches);
            const t = performance.now();
            switch (i % 20) {
              case 0:
              case 10:
                assert.equal((await run(insert, ["a" + ++writes, user, cid])).changes, 1);
                writeTimes.push(performance.now() - t);
                break;
              case 1:
              case 11:
                assert.equal((await run(email, ["MEMBER" + idx + "@example.invalid"])).rows[0].id, user);
                break;
              case 2:
              case 12:
                assert.equal((await run(links, [user])).rows[0].id, cid);
                break;
              case 3:
              case 13:
                assert.equal((await run(site, ["SITE" + (idx % churches)])).rows[0].id, cid);
                break;
              case 4:
              case 14:
                assert.equal((await run(lookup, [cid])).rows[0].id, cid);
                break;
              default: {
                const r = (await run(placement, [cid])).rows[0];
                assert.equal(r.churchId, cid);
                assert.equal(r.inactive, 1);
                routes.push(performance.now() - t);
              }
            }
            times.push(performance.now() - t);
          }
        }),
      );
      console.log(
        JSON.stringify({
          churches,
          users,
          parallel,
          ops: Math.round((times.length * 1000) / (performance.now() - start)),
          all: stats(times),
          placement: stats(routes),
          write: stats(writeTimes),
        }),
      );
    }
    const search =
      "select * from `churches` where (`name` like ? or `id` = ?) and `archivedDate` is null order by `name` limit ?";
    const people =
      "select `id`,`email`,`firstName`,`lastName` from `users` where (`email` like ? or `firstName` like ? or `lastName` like ?) order by `lastName`, `firstName` limit ?";
    for (const [kind, sql, args, parallel] of [
      ["church", search, ["%eglise%", "x", 50], 1],
      ["words", search, ["%first%church%", "x", 50], 1],
      ["burst", search, ["%grace%", "x", 50], 16],
      ["account", people, ["%muller%", "%muller%", "%muller%", 50], 1],
    ]) {
      const times = await Promise.all(
        Array.from({ length: parallel }, async () => {
          const t = performance.now();
          const r = await run(sql, args);
          assert.equal(r.rows?.length, 50, kind + " failed");
          return performance.now() - t;
        }),
      );
      console.log(
        JSON.stringify({
          churches,
          users,
          kind,
          ...stats(times),
          overRelayTimeout: times.filter((t) => t >= 7000).length,
        }),
      );
    }
    assert.equal((await run()).count, writes);
  } finally {
    await w.terminate();
  }
}
if (isMainThread) {
  const [churches = 15000, users = 60000, peak = 32] = process.argv.slice(2).map(Number);
  assert(
    [churches, users, peak].every((n) => Number.isSafeInteger(n) && n > 0) &&
      churches >= 1000 &&
      users >= churches &&
      peak <= 1000,
  );
  const dir = mkdtempSync(join(process.cwd(), ".growth-"));
  try {
    for (const scale of [0.1, 1, 2])
      await measure(join(dir, scale + ".sqlite"), Math.ceil(churches * scale), Math.ceil(users * scale), peak);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
