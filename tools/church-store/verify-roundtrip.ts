// Compare the fixed demo fixture to a new SQLite snapshot, then restore to a
// disposable local MySQL schema set. The source is never a write destination.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "mysql2/promise";
import { DatabaseSync } from "node:sqlite";
import { modules } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { getLayout } from "./layout.js";

const church = "CHU00000001";
const scratchSuffix = "sqvalrestore";
const dir = mkdtempSync(join(tmpdir(), "check-roundtrip-"));
const file = join(dir, church + ".sqlite");
const layout = join(dir, "layout.json");
const run = (args: string[], env: NodeJS.ProcessEnv) => execFileSync(process.execPath, args, { env, stdio: "inherit" });
const source = { ...process.env };
const target: NodeJS.ProcessEnv = { PATH: process.env.PATH, ENVIRONMENT: "dev" };

try {
  const scratch = new URL(process.env.SCRATCH_MYSQL!);
  assert.equal(scratch.protocol, "mysql:");
  assert(["localhost", "127.0.0.1"].includes(scratch.hostname));
  assert(!scratch.search && !scratch.hash);
  for (const module of modules) {
    const key = module.toUpperCase() + "_CONNECTION_STRING";
    if (process.argv[2] === "--demo") {
      assert.equal(process.env.GITHUB_ACTIONS, "true");
      assert.equal(process.env.GITHUB_REF, "refs/heads/main");
      assert.equal(process.env.AWS_REGION, "us-east-2");
      source[key] = execFileSync(
        "aws",
        [
          "ssm",
          "get-parameter",
          "--name",
          "/demo/" + module + "Api/connectionString",
          "--with-decryption",
          "--query",
          "Parameter.Value",
          "--output",
          "text",
        ],
        { encoding: "utf8" },
      ).trim();
      process.env[key] = source[key];
    } else {
      assert(["localhost", "127.0.0.1"].includes(new URL(source[key]!).hostname));
    }
    scratch.pathname = "/" + module + "_" + scratchSuffix;
    target[key] = scratch.href;
    assert.notEqual(new URL(source[key]!).pathname, scratch.pathname);
  }
  const connection = await createConnection(source.MEMBERSHIP_CONNECTION_STRING!);
  try {
    const [rows] = await connection.query<import("mysql2").RowDataPacket[]>(
      "select id from churches where id=? and name in ('Grace Community Church','Gracious Community Church')",
      [church],
    );
    assert.equal(rows.length, 1, "Not the demo fixture");
    if (process.argv[2] === "--demo") {
      const [assignments] = await connection.query<import("mysql2").RowDataPacket[]>(
        "select engine from demoChurchStorage where churchId=?",
        [church],
      );
      assert.equal(assignments.length, 0, "Expected the original MySQL demo church");
    }
  } finally {
    await connection.end();
  }
  const schemaLayout = (await getLayout()) as {
    module: string;
    name: string;
    columns: { name: string; required: number; kind: string }[];
  }[];
  writeFileSync(layout, JSON.stringify(schemaLayout), { mode: 0o600 });
  const args = ["--church", church, "--sqlite", file];
  const cli = "tools/church-store/transfer.mjs";
  run([cli, "to-sqlite", ...args, "--layout", layout], source);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert(Number(db.prepare("select count(*) n from membership_people").get()!.n) > 0);
  } finally {
    db.close();
  }
  scratch.pathname = "/";
  const server = await createConnection(scratch.href);
  const created: string[] = [];
  try {
    for (const module of modules) {
      const schema = module + "_" + scratchSuffix;
      await server.query("create database " + schema);
      created.push(schema);
    }
    run(["--import", "tsx", "tools/initdb.ts", "--schema-only"], target);
    // Older demo installations allow NULL here. Mirror that definition on
    // the empty disposable destination. Never coerce NULL to false in transit.
    const flag = schemaLayout
      .find((t) => t.module === "content" && t.name === "events")
      ?.columns.find((c) => c.name === "registrationEnabled");
    if (flag?.kind === "bit" && flag.required === 0) {
      await server.query(
        "ALTER TABLE content_sqvalrestore.events MODIFY COLUMN registrationEnabled BIT(1) NULL DEFAULT b'0'",
      );
    }
    run([cli, "to-mysql", ...args, "--scratch-suffix", scratchSuffix], target);
    run([cli, "verify", ...args], target);
  } finally {
    for (const schema of created) await server.query("drop database " + schema);
    await server.end();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
