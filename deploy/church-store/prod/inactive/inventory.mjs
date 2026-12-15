import { weekCutoff, cohorts } from "./cohort.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import mysql from "mysql2/promise";
import profiles from "aws-ssl-profiles";
import { DatabaseUrlParser } from "../../../../src/shared/helpers/DatabaseUrlParser.ts";
import { ident } from "../../../../tools/church-store/transfer-core.mjs";

// Pin the population to the original report. A more recent sign-in disqualifies a church.
export const cutoff = "2026-06-17 16:22:17";
export const modules = ["membership", "attendance", "giving", "content", "messaging", "doing"];
export const valid = (id) =>
  typeof id === "string" &&
  /^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/.test(id) &&
  !/^(Hchi650pfrH|2ZSd14aDYE4|REGCHECK001|CHU00000001)$/i.test(id);
export async function candidates(db, since = cutoff) {
  if (since === "all") {
    // A storage move leaves the archive flag and shared directory records alone.
    const [rows] = await db.query(
      "SELECT c.id FROM churches c LEFT JOIN demoChurchStorage s ON s.churchId=c.id WHERE s.churchId IS NULL ORDER BY BINARY c.id"
    );
    return rows.map((r) => r.id);
  }
  const [rows] = await db.execute(
    `SELECT c.id FROM churches c
    LEFT JOIN demoChurchStorage s ON s.churchId=c.id
    LEFT JOIN (SELECT DISTINCT churchId FROM accessLogs WHERE loginTime>=?) l ON l.churchId=c.id
    LEFT JOIN (SELECT DISTINCT churchId FROM userChurches WHERE lastAccessed>=?) u ON u.churchId=c.id
    WHERE c.archivedDate IS NULL AND c.registrationDate<? AND s.churchId IS NULL
    AND l.churchId IS NULL AND u.churchId IS NULL ORDER BY BINARY c.id`,
    [since, since, since]
  );
  return rows.map((r) => r.id);
}
export const connection = (url) => DatabaseUrlParser.parseConnectionString(url);
export async function connect(url) {
  const db = await mysql.createConnection({
    ...connection(url),
    ssl: { ca: profiles.ca, rejectUnauthorized: true, verifyIdentity: true },
    dateStrings: true,
    timezone: "Z",
    charset: "utf8mb4",
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    multipleStatements: false,
    connectTimeout: 5000,
  });
  await db.query("SET time_zone='+00:00', SESSION MAX_EXECUTION_TIME=15000, SESSION innodb_lock_wait_timeout=4");
  return db;
}
export async function handler(event) {
  let phase = "challenge";
  try {
    assert(
      Date.now() < Number(process.env.EXPIRES) &&
        createHash("sha256").update(event).digest("hex") === process.env.CHALLENGE
    );
    const { urls, layout } = JSON.parse(event);
    assert(layout.length === 134);
    const totals = new Map(),
      groups = new Set(),
      hosts = new Set(),
      tables = {},
      special = new Set();
    const unsupported = [];
    const exceptions = [],
      published = new Set(),
      leftover = {};
    const remaining = new Map(),
      assigned = [],
      engines = {};
    let paused = 0,
      recentAccessOnly = 0,
      newChurches = 0;
    let invalid = 0,
      exact = 0;
    const shapes = {},
      grants = {};
    for (const module of modules) {
      phase = module;
      const { host, port, user, password } = connection(urls[module]);
      groups.add(JSON.stringify([host, port, user, password]));
      hosts.add(JSON.stringify([host, port]));
      const db = await connect(urls[module]);
      try {
        await db.query("START TRANSACTION READ ONLY");
        if (module === "membership") {
          // Include churches with no registration timestamp and count archives separately.
          const [directory] = await db.query(
            "SELECT c.id, c.archivedDate IS NOT NULL AS archived, s.engine FROM churches c LEFT JOIN demoChurchStorage s ON s.churchId=c.id"
          );
          for (const { id, archived, engine } of directory) {
            const category = (Number(archived) ? "archived." : "live.") + (engine ?? "mysql");
            engines[category] = (engines[category] ?? 0) + 1;
            if (!engine) remaining.set(id, { archived: Boolean(Number(archived)), rows: 0, tables: {} });
            if (engine === "sqlite2") assigned.push(id);
          }
          const ids = await candidates(db, cohorts.all.cutoff);
          const [[excluded]] = await db.execute(
            `SELECT COUNT(CASE WHEN c.registrationDate<? AND u.churchId IS NOT NULL THEN 1 END) AS recentAccessOnly,
                    COUNT(CASE WHEN c.registrationDate>=? THEN 1 END) AS newChurches
             FROM churches c
             LEFT JOIN demoChurchStorage s ON s.churchId=c.id
             LEFT JOIN (SELECT DISTINCT churchId FROM accessLogs WHERE loginTime>=?) l ON l.churchId=c.id
             LEFT JOIN (SELECT DISTINCT churchId FROM userChurches WHERE lastAccessed>=?) u ON u.churchId=c.id
             WHERE c.archivedDate IS NULL AND s.churchId IS NULL AND l.churchId IS NULL`,
            [weekCutoff, weekCutoff, weekCutoff, weekCutoff]
          );
          recentAccessOnly = Number(excluded.recentAccessOnly);
          newChurches = Number(excluded.newChurches);
          exact = ids.length;
          const [moved] = await db.query(
            "SELECT r.churchId FROM demoOwnedRoutes r JOIN demoChurchStorage s ON s.churchId=r.churchId WHERE r.kind='transfer' AND s.engine='sqlite2'"
          );
          for (const row of moved) {
            assert(valid(row.churchId) && !published.has(row.churchId));
            published.add(row.churchId);
          }
          const [waiting] = await db.query("SELECT COUNT(*) n FROM demoChurchStorage WHERE engine='moving'");
          paused = Number(waiting[0].n);
          // Compare the normalized host to the original lookup without reporting any host names.
          if (exact <= 100)
            for (const id of ids.filter(valid)) {
              const [rows] = await db.query("SELECT domainName, siteId FROM domains WHERE churchId=?", [id]);
              const hosts = new Set(rows.map((row) => row.domainName?.trim().toLowerCase()).filter(Boolean));
              const collisions = [];
              for (const host of hosts) {
                const own = rows.filter((row) => row.domainName?.trim().toLowerCase() === host);
                const [matches] = await db.query(
                  "SELECT d.churchId, c.archivedDate FROM domains d LEFT JOIN churches c ON c.id=d.churchId WHERE d.domainName=?",
                  [host]
                );
                collisions.push({
                  // Only the contested host is needed to resolve a shared claim.
                  contestedHost:
                    matches.some((row) => row.churchId !== id && ids.includes(row.churchId)) &&
                    /^[a-z0-9.-]{1,253}$/.test(host)
                      ? host
                      : undefined,
                  own: own.length,
                  padded: own.filter((row) => row.domainName.trim() !== row.domainName).length,
                  targets: new Set(own.map((row) => row.siteId)).size,
                  matches: matches.filter((row) => row.churchId === id).length,
                  other: matches
                    .filter((row) => row.churchId !== id)
                    .map((row) => ({ inCohort: ids.includes(row.churchId), archived: !!row.archivedDate })),
                });
              }
              exceptions.push({ id, collisions });
            }
          for (const name of modules) {
            try {
              const sample = layout.find((t) => t.module === name);
              await db.query(
                "SELECT id FROM " + ident(connection(urls[name]).database) + "." + ident(sample.name) + " LIMIT 0"
              );
              grants[name] = true;
            } catch {
              grants[name] = false;
            }
          }
          for (const id of ids) {
            if (valid(id)) totals.set(id, 0);
            else {
              invalid++;
              if (unsupported.length < 10) unsupported.push({ id, tables: {} });
              const shape =
                id.length +
                ":" +
                [...new Set(id.replace(/[a-zA-Z0-9_-]/g, ""))]
                  .map((c) => c.codePointAt(0))
                  .sort()
                  .join(",");
              shapes[shape] = (shapes[shape] || 0) + 1;
            }
          }
        }
        const names = layout.filter((t) => t.module === module);
        if (module === "doing") names.push({ name: "notes", indexes: [] });
        for (const t of names) {
          phase = module + "." + t.name;
          const [rows] = await db.query("SELECT churchId,COUNT(*) n FROM " + ident(t.name) + " GROUP BY churchId");
          for (const { churchId, n } of rows) {
            const church = remaining.get(churchId);
            if (church) {
              church.tables[phase] = Number(n);
              if (phase !== "doing.notes") church.rows += Number(n);
            }
          }
          for (const item of unsupported) {
            const sample = rows.find((row) => row.churchId === item.id);
            if (sample) item.tables[phase] = Number(sample.n);
          }
          const retained = rows.filter((r) => published.has(r.churchId));
          if (retained.length) leftover[phase] = [retained.length, retained.reduce((sum, r) => sum + Number(r.n), 0)];
          let count = 0,
            n = 0,
            max = 0;
          for (const r of rows)
            if (totals.has(r.churchId)) {
              const value = Number(r.n);
              totals.set(r.churchId, totals.get(r.churchId) + value);
              count++;
              n += value;
              max = Math.max(max, value);
              if (["gateways", "subscriptions", "webhooks", "automations", "reminders", "executions"].includes(t.name))
                special.add(r.churchId);
            }
          if (n) tables[phase] = [count, n, max, Number(t.indexes.some((i) => i.columns[0] === "churchId"))];
        }
        await db.rollback();
      } finally {
        db.destroy();
      }
    }
    const sizes = [...totals.values()];
    const pending = [...remaining.values()];
    const unassigned = [false, true].map((archived) => {
      const entries = pending.filter((c) => c.archived === archived);
      return {
        archived,
        churches: entries.length,
        rows: entries.reduce((n, c) => n + c.rows, 0),
        empty: entries.filter((c) => !c.rows).length,
        legacyNotes: entries.reduce((n, c) => n + (c.tables["doing.notes"] ?? 0), 0),
        largest: entries
          .map((c) => c.rows)
          .sort((a, b) => b - a)
          .slice(0, 15),
        largeTables: Object.fromEntries(
          Object.entries(
            entries.reduce((totals, c) => {
              for (const [name, n] of Object.entries(c.tables)) totals[name] = Math.max(totals[name] ?? 0, n);
              return totals;
            }, {})
          ).filter(([, n]) => n >= 25000)
        ),
      };
    });
    return {
      ok: true,
      published: [...published],
      assigned,
      report: {
        cutoff: cohorts.all.cutoff,
        activityCutoff: weekCutoff,
        engines,
        unassigned,
        pendingIds: [...remaining.keys()].reduce((counts, id) => {
          const kind = (valid(id) ? "supported" : /^[1-9][0-9]*$/.test(id) ? "number" : "other") + "." + id.length;
          counts[kind] = (counts[kind] ?? 0) + 1;
          return counts;
        }, {}),
        ineligible: [...remaining.keys()].filter((id) => !valid(id) && !/^[1-9][0-9]*$/.test(id)).slice(0, 20),
        remaining: remaining.size,
        recentAccessOnly,
        newChurches,
        transferred: published.size,
        shortIds: [...published].filter((id) => id.length === 8).length,
        leftover,
        paused,
        exact,
        exceptions,
        invalid,
        unsupported,
        shapes,
        grants,
        groups: groups.size,
        hosts: hosts.size,
        special: special.size,
        rows: sizes.reduce((a, b) => a + b, 0),
        largest: Math.max(0, ...sizes),
        sizes: Object.fromEntries(
          [0, 10, 100, 500, 1000, 5000, 10000, 50000].map((n) => [n, sizes.filter((x) => x > n).length])
        ),
        tables,
      },
    };
  } catch (error) {
    return { ok: false, phase, code: /^ER_[A-Z0-9_]+$/.test(error.code) ? error.code : "CHECK_FAILED" };
  }
}
