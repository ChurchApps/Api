import { directory } from "./service.mjs";
import { checkpoints, secureServer, source } from "./gateway-host.mjs";
import { readFileSync, statSync, statfsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { registerLanguage } from "../../tools/shared-trial/language.mjs";
import assert from "node:assert/strict";
process.umask(0o077);
const bucket = process.env.BUCKET;
const production = bucket === "api-prod-directory-428019619026-us-east-2";
const prefix = production ? process.env.DIRECTORY_PREFIX : "demo";
if (production) assert(prefix === "production" || /^bootstrap\/[a-f0-9]{32}\/test$/.test(prefix));
else assert(/^api-demo-church-rolling-\d{12}-us-east-2$/.test(bucket));
assert.equal(process.cwd(), "/var/lib/directory");
const dbPath = "/var/lib/directory/shared.sqlite";
const versePath = "/var/lib/directory/verses.sqlite";
const service = directory(dbPath, {
  verses: production ? versePath : undefined,
  log: (event) => console.warn(JSON.stringify(event)),
});
const tls = (file) => readFileSync("/opt/directory/" + file);
const sources = [source("shared", dbPath, registerLanguage)];
if (production) sources.push(source("verses", versePath, registerLanguage));
const { save, status } = checkpoints({
  sources,
  service,
  bucket,
  prefix,
  async verify(tmp) {
    // A multi-gigabyte integrity scan must not block sign-ins during a checkpoint.
    if (production) {
      await promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import {DatabaseSync} from 'node:sqlite';
          import {registerLanguage} from '/opt/directory/tools/shared-trial/language.mjs';
          import assert from 'node:assert/strict';
          const db = new DatabaseSync(process.argv[1],{readOnly:true});
          registerLanguage(db);
          assert.equal(db.prepare("PRAGMA quick_check").get().quick_check,"ok");
          db.close();`,
          tmp,
        ],
        { timeout: 240000 }
      );
    } else {
      const verify = new DatabaseSync(tmp, { readOnly: true });
      try {
        registerLanguage(verify);
        assert.equal(verify.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      } finally {
        verify.close();
      }
    }
  },
});
await save();
setInterval(() => save().catch(() => console.error("Snapshot failed")), 15 * 60000);
const server = secureServer(tls, async (input) => {
  if (production && input.op === "checkpoint") {
    void save().catch(() => console.error("Requested checkpoint failed"));
    input.op = "health";
  }
  const reply = await service.execute(input);
  if (production && input.op === "health") {
    const fs = statfsSync(dbPath);
    Object.assign(reply, {
      free: fs.bavail * fs.bsize,
      total: fs.blocks * fs.bsize,
      live: prefix === "production",
      versionedBackupWorker: 2,
      seed: process.env.SEED_HASH,
    });
  }
  if (input.op === "health")
    Object.assign(reply, {
      ...status(),
      bytes: statSync(dbPath).size,
      verseBytes: production ? statSync(versePath).size : 0,
    });
  return reply;
});
server.listen(8080);
