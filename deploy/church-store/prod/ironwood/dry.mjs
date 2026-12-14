import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { exportIronwood, verifyIronwood } from "./transfer.mjs";
import assert from "node:assert/strict";
export function failure(error) {
  if (/^(ER_[A-Z0-9_]+|ERR_[A-Z_]+|ECONNRESET|ETIMEDOUT|SQLITE_[A-Z_]+)$/.test(error.code)) return error.code;
  // Only structural diagnostics. No SQL, connection strings or row values.
  if (
    /^(MySQL |Invalid |Unsupported |Ironwood |Row count |Value mismatch |SQLite |Unexpected |Cannot |Duplicate |Column |Unreviewed |Data mismatch |Missing )[A-Za-z0-9 _.]{1,135}$/.test(
      error.message,
    )
  )
    return error.message;
  return "CHECK_FAILED";
}
export async function handler(event) {
  let phase = "challenge";
  const dir = mkdtempSync("/tmp/check-");
  try {
    assert(
      typeof event === "string" &&
        Date.now() < Number(process.env.EXPIRES) &&
        createHash("sha256").update(event).digest("hex") === process.env.CHALLENGE,
    );
    const { urls, layout } = JSON.parse(event);
    const path = dir + "/dry.sqlite";
    const input = { urls, layout, path, retainedNotes: 1 };
    phase = "export";
    const report = await exportIronwood(input);
    phase = "readback";
    assert.deepEqual(await verifyIronwood(input), report);
    assert(report.tables === 134 && report.rows > 0);
    return { ok: true, report: { ...report, bytes: statSync(path).size } };
  } catch (error) {
    return { phase, code: failure(error) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
