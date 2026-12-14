// Runs only in the short-lived, private production VPC function. No row values leave this process except encrypted snapshots.
import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import mysql from "mysql2/promise";
import sslProfiles from "aws-ssl-profiles";
import { DatabaseUrlParser } from "../../../../src/shared/helpers/DatabaseUrlParser.ts";
import { church, exportIronwood, verifyIronwood, retireIronwood, restoreIronwood } from "./transfer.mjs";
import { publish, checkConflicts } from "./directory.mjs";
import { failure } from "./dry.mjs";
import lifecycle from "../../lifecycle.cjs";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function placement(url, step) {
  const db = await mysql.createConnection({
    ...DatabaseUrlParser.parseConnectionString(url),
    ssl: { ca: sslProfiles.ca, verifyIdentity: true, rejectUnauthorized: true },
    multipleStatements: false,
    connectTimeout: 5000,
  });
  try {
    await db.beginTransaction();
    const [target] = await db.execute("SELECT id,name,archivedDate FROM churches WHERE id=? FOR UPDATE", [church]);
    assert(
      target.length === 1 &&
        target[0].id === church &&
        target[0].name.trim() === "Ironwood Church" &&
        !target[0].archivedDate,
    );
    const [rows] = await db.execute("SELECT churchId,engine FROM demoChurchStorage WHERE churchId=? FOR UPDATE", [
      church,
    ]);
    assert(!rows.length || (rows.length === 1 && rows[0].churchId === church));
    const engine = rows[0]?.engine ?? "mysql";
    assert(["mysql", "paused", "sqlite2"].includes(engine));
    if (step === "pauseMysql") {
      assert(engine === "mysql");
      await db.execute("INSERT INTO demoChurchStorage(churchId,engine) VALUES (?,'paused')", [church]);
    } else if (step === "pauseSqlite") {
      assert(engine === "sqlite2");
      await db.execute("UPDATE demoChurchStorage SET engine='paused' WHERE churchId=? AND engine='sqlite2'", [church]);
    } else if (step === "cancelUnpublished") {
      assert(engine === "paused");
      await db.execute("DELETE FROM demoChurchStorage WHERE churchId=? AND engine='paused'", [church]);
    }
    await db.commit();
    return engine;
  } finally {
    await db.end();
  }
}
function signedObject(url) {
  const u = new URL(url);
  assert(
    u.protocol === "https:" &&
      /^api-prod-church-storage-bucket-[a-z0-9]+\.s3\.us-east-2\.amazonaws\.com$/.test(u.host) &&
      (/^\/staging\/(?:[a-f0-9]{32}\/source|ironwood\/churches\/Hchi650pfrH\/[a-zA-Z0-9_.-]+)\.sqlite$/.test(u.pathname) ||
        /^\/production\/churches\/Hchi650pfrH\/\d{8}T\d{6}\.\d{3}Z-[a-f0-9-]{36}(?:-retry-[a-f0-9-]{36})?\/Hchi650pfrH\.sqlite$/.test(u.pathname)) &&
      u.searchParams.has("X-Amz-Signature"),
  );
  return url;
}
export async function handler(event) {
  let phase = "challenge";
  const dir = mkdtempSync("/tmp/ironwood-");
  try {
    assert(typeof event?.body === "string" && Date.now() < Number(process.env.EXPIRES));
    assert(
      timingSafeEqual(createHmac("sha256", process.env.KEY).update(event.body).digest(), Buffer.from(event.mac, "hex")),
    );
    const { urls, layout, step, url, sha256 } = JSON.parse(event.body);
    assert(layout.length === 134 && church === "Hchi650pfrH");
    phase = "placement";
    const engine = await placement(urls.membership, step);
    const path = dir + "/snapshot.sqlite";
    const options = { urls, layout, retainedNotes: 1, path };
    if (["state", "pauseMysql", "pauseSqlite", "cancelUnpublished"].includes(step)) return { ok: true, engine };
    if (step === "check" || step === "export") {
      assert(engine === (step === "check" ? "mysql" : "paused"));
      phase = "export";
      const report = await exportIronwood(options);
      assert(report.tables === 134 && report.rows > 0);
      phase = "namespace";
      await checkConflicts(urls, path);
      if (step === "check") return { ok: true, ...report };
      phase = "upload";
      const bytes = readFileSync(path);
      const response = await fetch(signedObject(url), {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.timeout(60000),
        headers: { "x-amz-server-side-encryption": "AES256", "If-None-Match": "*" },
        body: bytes,
      });
      assert(response.ok && response.headers.get("x-amz-version-id"), "Source upload failed");
      return { ok: true, ...report, sha256: digest(bytes) };
    }
    assert(["verify", "retire", "restore", "audit"].includes(step));
    assert(engine === (step === "audit" ? "sqlite2" : "paused"));
    phase = "download";
    const response = await fetch(signedObject(url), { redirect: "error", signal: AbortSignal.timeout(60000) });
    assert(
      response.ok &&
        response.headers.get("x-amz-server-side-encryption") === "AES256" &&
        response.headers.get("x-amz-version-id"),
    );
    const bytes = Buffer.from(await response.arrayBuffer());
    assert(digest(bytes) === sha256);
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    phase = "integrity";
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      lifecycle.verify(db, church);
      assert(db.prepare("SELECT COUNT(*) n FROM people WHERE churchId=?").get(church).n > 0);
      assert(db.prepare("SELECT COUNT(*) n FROM roleMembers WHERE churchId=?").get(church).n > 0);
    } finally {
      db.close();
    }
    if (step === "audit") return { ok: true, engine };
    phase = "namespace";
    await checkConflicts(urls, path);
    phase = step;
    if (step === "verify") return { ok: true, ...(await verifyIronwood(options)) };
    const setEngine = async (connection) => publish(connection, path, step === "retire" ? "sqlite2" : "mysql");
    const report =
      step === "retire"
        ? await retireIronwood({ ...options, baselinePath: path, publish: setEngine })
        : await restoreIronwood({ ...options, currentPath: path, publish: setEngine });
    return { ok: true, ...report };
  } catch (error) {
    return { phase, code: failure(error) };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}
