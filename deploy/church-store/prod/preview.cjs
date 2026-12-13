// Prove an empty database can be created, independently of exact schema parity.
const { DatabaseSync } = require("node:sqlite");
const { readFileSync } = require("node:fs");
const { validateLayout, createTables, physical } = require("../lifecycle.cjs");
let { definitions } = JSON.parse(readFileSync(process.argv[2]));
if (!Array.isArray(definitions) || definitions.length < 134) throw Error("Missing metadata");
if (process.argv[3] === "--new-canary") {
  const expected = JSON.parse(readFileSync(process.argv[4]));
  definitions = require("./projection.cjs").project(definitions, expected);
  require("node:fs").writeFileSync(process.argv[5], JSON.stringify(definitions), { mode: 0o600, flag: "wx" });
}
const db = new DatabaseSync(":memory:");
const names = new Set();
let rejected = 0;
for (const table of definitions) {
  const name = physical(table.module, table.name).toLowerCase();
  try {
    if (names.has(name)) throw Error("Duplicate");
    names.add(name);
    validateLayout([table]);
    createTables(db, "DRL00000001", [table]);
  } catch {
    rejected++;
    if (/^[a-z0-9_]+$/i.test(table.name)) console.log("Incompatible SQLite table", table.module + "." + table.name);
  }
}
db.close();
console.log("SQLite preview", definitions.length, "tenant tables,", rejected, "rejected");
if (rejected) process.exitCode = 1;
