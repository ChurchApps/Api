import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import profiles from "aws-ssl-profiles";
import { DatabaseUrlParser } from "../../src/shared/helpers/DatabaseUrlParser.ts";
import { sharedTable } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { emailKey } from "../../tools/shared-trial/language.mjs";

export function authorize(event) {
  assert(typeof event === "string" && Date.now() < Number(process.env.EXPIRES));
  assert.equal(createHash("sha256").update(event).digest("hex"), process.env.CHALLENGE);
  const data = JSON.parse(event);
  const configs = {};
  for (const [name, url] of Object.entries(data.urls)) {
    const cfg = DatabaseUrlParser.parseConnectionString(url);
    assert(!/demo/i.test(cfg.host + "/" + cfg.database));
    configs[name] = { ...cfg, ssl: { ca: profiles.ca, rejectUnauthorized: true, verifyIdentity: true } };
  }
  return { configs, data };
}

export async function handler(event) {
  let phase = "authorize";
  try {
    const { configs } = authorize(event);
    const dbs = new Set(),
      endpoints = new Set(),
      users = new Set();
    const result = {};
    for (const [name, cfg] of Object.entries(configs)) {
      phase = name;
      endpoints.add(cfg.host + ":" + cfg.port);
      users.add(cfg.user);
      if (dbs.has(cfg.database)) {
        assert(name === "reporting");
        continue;
      }
      dbs.add(cfg.database);
      const db = await mysql.createConnection(cfg);
      try {
        await db.query("START TRANSACTION READ ONLY");
        const [tables] = await db.query(
          "SELECT TABLE_NAME AS tbl, ENGINE AS eng, DATA_LENGTH+INDEX_LENGTH AS size, TABLE_ROWS AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'",
        );
        const own = tables.filter(
          (t) =>
            sharedTable(name, t.tbl) ||
            (name === "membership" && ["roleMembers", "rolePermissions", "roles"].includes(t.tbl)) ||
            (name === "messaging" && t.tbl === "devices"),
        );
        const [triggers] = await db.query(
          "SELECT EVENT_OBJECT_TABLE AS tbl FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()",
        );
        const [fk] = await db.query(
          "SELECT TABLE_NAME AS tbl FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()",
        );
        result[name] = {
          tables: own.length,
          bytes: own.reduce((s, t) => s + Number(t.size), 0),
          rows: own.reduce((s, t) => s + Number(t.n), 0),
          unsafe: own.filter((t) => t.eng !== "InnoDB" || [...fk, ...triggers].some((v) => v.tbl === t.tbl)).length,
        };
        if (name === "content") {
          result.contentSizes = Object.fromEntries(
            own
              .filter((t) => /^(bible|song)/i.test(t.tbl))
              .map((t) => [t.tbl, { size: Number(t.size), rows: Number(t.n) }]),
          );
        }
        if (name === "membership") {
          const [all] = await db.query("SELECT email FROM users WHERE email IS NOT NULL AND email<>''");
          const bad = all.map((r) => r.email).filter((v) => !emailKey(v));
          result.email = {
            invalid: bad.length,
            trim: bad.filter((v) => v !== v.trim()).length,
            missingAt: bad.filter((v) => !v.includes("@")).length,
            validTrimmed: bad.filter((v) => emailKey(v.trim())).length,
          };
          const [storage] = await db.query(
            "SELECT IF(s.engine IN ('sqlite','sqlite2','mysql'),s.engine,'other') AS storage,COUNT(*) AS n FROM churches c LEFT JOIN demoChurchStorage s ON c.id=s.churchId GROUP BY storage",
          );
          result.assignments = storage;
        }
      } finally {
        db.destroy();
      }
    }
    return { ok: true, result, endpoints: endpoints.size, databases: dbs.size, users: users.size };
  } catch (e) {
    return { phase, code: /^[A-Z0-9_]{1,60}$/.test(e.code) ? e.code : "FAILED" };
  }
}
