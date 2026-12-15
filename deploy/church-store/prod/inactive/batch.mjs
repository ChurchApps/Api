import { cohorts, maxSnapshotBytes } from "./cohort.mjs";
import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { candidates, connect, connection, modules, valid, cutoff as originalCutoff } from "./inventory.mjs";
import { directoryData, checkModule, seedDirectories } from "../ironwood/directory.mjs";
import { scanTables } from "../../../../src/shared/infrastructure/demo/inactive.ts";
import { sharedTable } from "../../../../src/shared/infrastructure/demo/ChurchStore.ts";
import {
  canonicalRows,
  createTransfer,
  ident,
  label,
  mysqlSelectColumns,
  verifyTable,
} from "../../../../tools/church-store/transfer-core.mjs";
import projection from "../projection.cjs";
const { validateLayout, checkMysqlLayout, writeSnapshotFile, verifySnapshotFile } = createTransfer({
  modules,
  sharedTable,
  parseConnectionString: connection,
});
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (layout, data) =>
  sha(JSON.stringify(layout.map((t) => [label(t), canonicalRows(data.get(label(t)), t)])));
const source = (data) => ({ checkLayout: async () => {}, readRows: (t) => data.get(label(t)) });
const elapsed = () => Math.floor(Date.now() / 1000);

async function readBatch(dbs, layout, ids) {
  const all = new Map(ids.map((id) => [id, new Map()]));
  for (const t of layout) {
    // Look up compact keys first. A global ORDER BY on the wide source
    // can force a full primary-index scan even for a handful of churches.
    const db = dbs[t.module];
    const table = ident(t.name);
    const col = t.columns.findIndex((c) => c.name === "churchId");
    const pk = t.columns.findIndex((c) => c.name === "id" && c.pk);
    assert(col >= 0 && pk >= 0);
    for (const data of all.values()) data.set(label(t), []);
    try {
      const [keys] = await db.query("SELECT id, churchId FROM " + table + " WHERE churchId IN (?)", [ids]);
      assert(
        keys.every((row) => all.has(row.churchId)),
        "noncanonical"
      );
      keys.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (let i = 0; i < keys.length; i += 400) {
        const part = keys.slice(i, i + 400);
        const [rows] = await db.query(
          {
            rowsAsArray: true,
            sql:
              "SELECT " +
              mysqlSelectColumns(t) +
              " FROM " +
              table +
              " FORCE INDEX (PRIMARY) WHERE id IN (?) AND BINARY churchId IN (?)",
          },
          [part.map((k) => k.id), ids]
        );
        const found = new Map(rows.map((r) => [r[pk], r]));
        assert.equal(found.size, part.length, "source changed");
        for (const key of part) {
          const row = found.get(key.id);
          assert(row && row[col] === key.churchId, "source changed");
          all.get(row[col]).get(label(t)).push(row);
        }
      }
    } catch (error) {
      error.table = label(t);
      throw error;
    }
  }
  return all;
}

// Lock only exact primary keys for this batch and compare every value again before removal.
async function retire(dbs, layout, all) {
  for (const t of layout) {
    const db = dbs[t.module],
      table = ident(t.name),
      pk = t.columns.findIndex((c) => c.name === "id" && c.pk);
    const rows = [...all.values()].flatMap((data) => data.get(label(t)));
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      const keys = chunk.map((row) => row[pk]);
      const where = " FORCE INDEX (PRIMARY) WHERE id IN (?) AND BINARY churchId IN (?)";
      const params = [keys, [...all.keys()]];
      const [locked] = await db.query(
        { rowsAsArray: true, sql: "SELECT " + mysqlSelectColumns(t) + " FROM " + table + where + " FOR UPDATE" },
        params
      );
      verifyTable(t, chunk, locked);
      const [r] = await db.query("DELETE target FROM " + table + " AS target" + where, params);
      assert.equal(r.affectedRows, chunk.length);
    }
  }
  const remaining = await readBatch(dbs, layout, [...all.keys()]);
  for (const data of remaining.values()) for (const rows of data.values()) assert.equal(rows.length, 0);
}

function validateUrl(value, id, token) {
  assert(/^[a-f0-9]{32}$/.test(token));
  const u = new URL(value);
  assert(
    u.protocol === "https:" && /^api-prod-church-storage-bucket-[a-z0-9]+\.s3\.us-east-2\.amazonaws\.com$/.test(u.host)
  );
  assert(
    u.pathname === "/staging/inactive/" + token + "/" + id + ".sqlite.gz" && u.searchParams.has("X-Amz-Signature")
  );
  return u;
}

export async function execute({
  dbs,
  layout,
  items,
  step,
  token,
  upload,
  download,
  drain = 90,
  cutoff = originalCutoff,
}) {
  assert(cutoff === originalCutoff || Object.values(cohorts).some((c) => c.cutoff === cutoff));
  const allChurches = cutoff === cohorts.all.cutoff;
  const db = dbs.membership;
  const ids = items.map((item) => item.id);
  assert(ids.length > 0 && ids.length <= 200 && new Set(ids).size === ids.length && ids.every(valid));
  const writing = step === "publish" || step === "pause" || step === "cancel";
  const opened = Object.values(dbs);
  const root = mkdtempSync(tmpdir() + "/inactive-");
  try {
    for (const conn of opened) {
      // Keep the source keys and values consistent during staging. Publication
      // re-reads and locks the live rows, including changes since this snapshot.
      await conn.query(
        writing ? "SET TRANSACTION ISOLATION LEVEL READ COMMITTED" : "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
      );
      await conn.query(writing ? "START TRANSACTION" : "START TRANSACTION READ ONLY");
    }
    if (step === "cancel") {
      const [result] = await db.query("DELETE FROM demoChurchStorage WHERE churchId IN (?) AND engine='moving'", [ids]);
      await db.commit();
      return { released: result.affectedRows };
    }
    const [churches] = await db.query(
      "SELECT id FROM churches WHERE id IN (?)" +
        (allChurches ? "" : " AND registrationDate<? AND archivedDate IS NULL") +
        (writing ? " FOR UPDATE" : ""),
      allChurches ? [ids] : [ids, cutoff]
    );
    assert.deepEqual(churches.map((c) => c.id).sort(), [...ids].sort(), "church changed");
    const [placed] = await db.query(
      "SELECT churchId,engine,TIMESTAMPDIFF(SECOND,assignedAt,NOW()) AS age FROM demoChurchStorage WHERE churchId IN (?)" +
        (writing ? " FOR UPDATE" : ""),
      [ids]
    );
    if (step === "verify") {
      assert(placed.length === ids.length && placed.every((x) => x.engine === "sqlite2"));
      const remaining = await readBatch(dbs, layout, ids);
      for (const data of remaining.values()) for (const rows of data.values()) assert.equal(rows.length, 0);
      return { verified: ids.length };
    }
    if (step === "publish" || step === "restage") {
      assert(step !== "restage" || allChurches);
      assert(placed.length === ids.length && placed.every((x) => x.engine === "moving" && Number(x.age) >= drain));
    } else assert.equal(placed.length, 0);
    if (!allChurches)
      for (const [table, column] of [
        ["accessLogs", "loginTime"],
        ["userChurches", "lastAccessed"],
      ]) {
        const [recent] = await db.query(
          "SELECT 1 FROM " + table + " WHERE churchId IN (?) AND " + column + ">=? LIMIT 1",
          [ids, cutoff]
        );
        assert(!recent.length, "recent");
      }
    for (const table of ["demoOwnedRoutes", "demoPublicOwners"]) {
      const [routes] = await db.query("SELECT 1 FROM " + table + " WHERE churchId IN (?) LIMIT 1", [ids]);
      assert(!routes.length, "existing route");
    }
    if (step === "pause") {
      const [r] = await db.query("INSERT INTO demoChurchStorage(churchId,engine) VALUES ?", [
        ids.map((id) => [id, "moving"]),
      ]);
      assert.equal(r.affectedRows, ids.length);
      await db.commit();
      return { paused: ids.length, at: elapsed() };
    }
    assert(["stage", "restage", "publish", "rehearse"].includes(step));
    const all = await readBatch(dbs, layout, ids);
    // Detect writes that completed during the drain, before touching any
    // routes or source records. The runner may refresh those seeds once.
    const fingerprints = new Map(ids.map((id) => [id, digest(layout, all.get(id))]));
    if (allChurches && step === "publish") {
      const changed = items.filter((item) => item.fingerprint !== fingerprints.get(item.id)).map((item) => item.id);
      if (changed.length) return { published: 0, changed };
    }
    const records = [];
    for (const item of items) {
      const { id } = item,
        data = all.get(id),
        file = root + "/" + id + ".sqlite";
      const fingerprint = fingerprints.get(id);
      const rows = [...data.values()].reduce((n, a) => n + a.length, 0);
      const current = source(data);
      let seed;
      if (step === "publish" || (step === "stage" && item.reuse)) {
        if (step === "publish") assert.equal(item.fingerprint, fingerprint, "source changed");
        const bytes = (seed = await download(item));
        assert.equal(sha(bytes), step === "publish" ? item.packed : item.reuse);
        const sqlite = gunzipSync(bytes, { maxOutputLength: maxSnapshotBytes });
        if (step === "publish") assert.equal(sha(sqlite), item.sha);
        writeFileSync(file, sqlite, { flag: "wx", mode: 0o600 });
        try {
          assert.equal((await verifySnapshotFile(file, id, layout, current)).rows, rows);
        } catch (error) {
          const changed = /^Row (?:count|content) mismatch in ([a-zA-Z]+\.[a-zA-Z]+)$/.exec(error.message);
          if (step !== "stage" || !item.reuse || !changed || !layout.some((t) => label(t) === changed[1])) throw error;
          records.push({ id, hold: "changed." + changed[1], previous: { sha: sha(sqlite), packed: item.reuse } });
          rmSync(file);
          continue;
        }
      } else {
        assert.equal((await writeSnapshotFile(file, id, layout, current)).rows, rows);
      }
      let dir;
      try {
        dir = directoryData(file, id, { equivalentDomains: true });
        for (const mod of ["membership", "content", "doing", "messaging"]) await checkModule(dbs[mod], dir, mod, id);
      } catch (error) {
        // Leave ambiguous routes on MySQL. Never bypass a check during publication.
        const conflict =
          /^(?:Ironwood route conflicts|Duplicate Ironwood routing key|Invalid Ironwood routing record|Unroutable Ironwood public resource ID|Duplicate Ironwood public resource ID) in (sites\.subDomain|domains\.domainName|devices\.(?:pairingCode|deviceId)|apiKeys\.prefix|(?:forms|files|planTypes|conversations)\.id|site|domain|device|pairing|apiKey|form|file|planType|conversation)$/.exec(
            error.message
          );
        if (!(step === "stage" || (allChurches && step === "rehearse")) || !conflict) throw error;
        records.push({ id, hold: conflict[1] });
        rmSync(file);
        continue;
      }
      if (step === "publish") {
        await seedDirectories(db, dir, id);
        const scans = Object.entries(scanTables).filter(([, tables]) => tables.some((t) => data.get(t)?.length));
        const markers = [
          ["inactive", id, id, id],
          ["transfer", id + "/" + token, id, id],
          ...scans.map(([name]) => ["scan", id + "/" + name, id, id]),
        ];
        const [r] = await db.query("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES ?", [markers]);
        assert.equal(r.affectedRows, markers.length);
      } else {
        const bytes = readFileSync(file),
          compressed = seed ?? gzipSync(bytes, { level: 2 });
        if ((step === "stage" || step === "restage") && !seed) await upload(item, compressed);
        records.push({ id, sha: sha(bytes), packed: sha(compressed), fingerprint, rows, size: bytes.length });
      }
      rmSync(file);
    }
    if (step !== "publish") return { records };
    await retire(dbs, layout, all);
    const [r] = await db.query(
      "UPDATE demoChurchStorage SET engine='sqlite2' WHERE churchId IN (?) AND engine='moving'",
      [ids]
    );
    assert.equal(r.affectedRows, ids.length);
    // Commit placement first. No other schema can lose its live MySQL source if publication fails.
    // A later commit failure can only leave redundant source rows. Never revert an acknowledged publication.
    await db.commit();
    for (const conn of opened) if (conn !== db) await conn.commit();
    return { published: ids.length };
  } finally {
    await Promise.allSettled(opened.map((conn) => conn.rollback()));
    rmSync(root, { recursive: true, force: true });
  }
}

export async function handler(event) {
  const dbs = {};
  let phase = "challenge";
  try {
    assert(Date.now() < Number(process.env.EXPIRES) && typeof event?.body === "string");
    assert(
      timingSafeEqual(createHmac("sha256", process.env.KEY).update(event.body).digest(), Buffer.from(event.mac, "hex"))
    );
    const { urls, layout, items, step, token, until } = JSON.parse(event.body);
    assert(until >= Date.now() && until <= Date.now() + 90000 && /^[a-f0-9]{32}$/.test(token));
    assert(["plan", "stage", "restage", "pause", "cancel", "publish", "verify", "rehearse"].includes(step));
    assert(process.env.WRITE === "yes" || ["plan", "rehearse"].includes(step));
    phase = "layout";
    validateLayout(layout);
    assert(layout.length === 134 && layout.every((t) => t.columns.some((c) => c.name === "id" && c.pk)));
    const membershipOnly = ["pause", "cancel"].includes(step);
    for (const m of membershipOnly ? ["membership"] : modules) {
      phase = "connect." + m;
      const db = await connect(urls[m]);
      dbs[m] = db;
      if (!membershipOnly) {
        const schemas = new Map([[m, connection(urls[m]).database]]);
        await checkMysqlLayout(
          db,
          schemas,
          layout.filter((t) => t.module === m),
          true,
          projection.project
        );
      }
    }
    const name = process.env.COHORT;
    assert(name === "original" || Object.hasOwn(cohorts, name));
    const cohort = cohorts[name];
    const cutoff = cohort?.cutoff ?? originalCutoff;
    if (step === "plan") {
      phase = "eligibility";
      const db = dbs.membership;
      await db.query("START TRANSACTION READ ONLY");
      const eligible = await candidates(db, cutoff);
      assert(eligible.length <= (cohort?.limit ?? 9212));
      const [stuck] = await db.query("SELECT COUNT(*) n FROM demoChurchStorage WHERE engine='moving'");
      assert(Number(stuck[0].n) === 0, "pending transfer");
      const [done] = await db.query(
        "SELECT COUNT(*) n FROM demoOwnedRoutes r JOIN demoChurchStorage s ON s.churchId=r.churchId WHERE r.kind='transfer' AND s.engine='sqlite2'"
      );
      if (name === "all") {
        assert(eligible.every(valid), "unsupported church ID");
        assert(
          Number(done[0].n) >= cohort.baseline &&
            Number(done[0].n) + eligible.length === cohort.baseline + cohort.limit,
          "population"
        );
      }
      // Keep the earliest rehearsals small. File contents never leave the private network in responses.
      const [people] = await db.query("SELECT churchId,COUNT(*) n FROM people GROUP BY churchId");
      const counts = new Map(people.map((row) => [row.churchId, Number(row.n)]));
      const ids = eligible.filter(valid).sort((a, b) => (counts.get(a) ?? 0) - (counts.get(b) ?? 0));
      const example = ids.find((id) => counts.get(id) === 1);
      if (example) {
        ids.splice(ids.indexOf(example), 1);
        ids.unshift(example);
      }
      let sizes;
      if (cohort) {
        const totals = new Map(ids.map((id) => [id, 0]));
        for (const t of layout) {
          const [rows] = await dbs[t.module].query(
            "SELECT churchId, COUNT(*) n FROM " + ident(t.name) + " GROUP BY churchId"
          );
          for (const { churchId, n } of rows)
            if (totals.has(churchId)) totals.set(churchId, totals.get(churchId) + Number(n));
        }
        sizes = Object.fromEntries(totals);
        ids.sort((a, b) => sizes[a] - sizes[b]);
      }
      return { ok: true, cutoff, ids, sizes, eligible: eligible.length, done: Number(done[0].n) };
    }
    phase = step;
    const report = await execute({
      cutoff,
      dbs,
      layout,
      items,
      step,
      token,
      async upload({ id, url }, body) {
        const r = await fetch(validateUrl(url, id, token), {
          method: "PUT",
          body,
          headers: { "x-amz-server-side-encryption": "AES256", "If-None-Match": "*" },
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        });
        assert(r.ok && r.headers.get("x-amz-version-id"), "upload");
      },
      async download({ id, url, seedToken }) {
        const r = await fetch(validateUrl(url, id, seedToken ?? token), {
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        });
        assert(
          r.ok && r.headers.get("x-amz-server-side-encryption") === "AES256" && r.headers.get("x-amz-version-id"),
          "download"
        );
        return Buffer.from(await r.arrayBuffer());
      },
    });
    return { ok: true, ...report };
  } catch (e) {
    const message = String(e.message);
    const why =
      /^(source changed|recent|existing route|church changed|noncanonical|pending transfer|upload|download|Ironwood route conflicts|Unroutable Ironwood|Duplicate Ironwood|Invalid Ironwood routing|MySQL columns differ|MySQL and SQLite local|MySQL restore cannot|MySQL indexes differ|MySQL definition|Row count mismatch|MySQL integer|Invalid SQLite|SQLite .*unsupported|Invalid numeric value|Invalid JSON|Unreviewed production table)/.exec(
        message
      )?.[1];
    return {
      ok: false,
      phase,
      why: (why || "guard") + (e.table ? " " + e.table : ""),
      code: /^(ER_[A-Z0-9_]+|ERR_[A-Z0-9_]+|E[A-Z]+)$/.test(e.code) ? e.code : "CHECK",
      line: e.stack?.match(/index\.js:(\d+):/)?.[1],
    };
  } finally {
    for (const db of Object.values(dbs)) db.destroy();
  }
}
