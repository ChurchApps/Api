import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import mysql from "mysql2/promise";
import { tsImport } from "tsx/esm/api";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";
import { createTransfer, requireCondition } from "./transfer-core.mjs";

const { modules, sharedTable } = await tsImport("../../src/shared/infrastructure/demo/ChurchStore.ts", import.meta.url);
const { DatabaseUrlParser } = await tsImport("../../src/shared/helpers/DatabaseUrlParser.ts", import.meta.url);
const { checkFile, checkMysqlLayout, checkSqlite, databaseConfig, decodeLayout, exportSqlite, restoreMysql } =
  createTransfer({ modules, sharedTable, parseConnectionString: DatabaseUrlParser.parseConnectionString });

const usage = [
  "node --env-file=.env tools/church-store/transfer.mjs to-sqlite --church ID --sqlite FILE --layout JSON",
  "node --env-file=.env tools/church-store/transfer.mjs to-mysql --church ID --sqlite FILE --scratch-suffix NAME",
  "node --env-file=.env tools/church-store/transfer.mjs verify --church ID --sqlite FILE",
].join("\n");

async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      church: { type: "string" },
      sqlite: { type: "string" },
      layout: { type: "string" },
      "scratch-suffix": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command] = positionals;
  requireCondition(positionals.length === 1 && ["to-sqlite", "to-mysql", "verify"].includes(command), usage);
  requireCondition(
    typeof values.church === "string" && lifecycle.idPattern.test(values.church) && values.sqlite,
    "Supply --church and --sqlite",
  );
  const writing = command === "to-mysql";
  const scratchSuffix = values["scratch-suffix"];
  requireCondition(
    writing
      ? typeof scratchSuffix === "string" && /^[A-Za-z0-9][A-Za-z0-9_]*$/.test(scratchSuffix)
      : scratchSuffix === undefined,
    "MySQL restore requires --scratch-suffix NAME",
  );
  requireCondition(
    command === "to-sqlite" ? values.layout : values.layout === undefined,
    "--layout JSON is required for to-sqlite",
  );
  const { endpoint, schemas } = databaseConfig(scratchSuffix);
  const path = resolve(values.sqlite);
  const db = await mysql.createConnection({
    ...endpoint,
    charset: "utf8mb4",
    timezone: "Z",
    dateStrings: true,
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  try {
    await db.query("SET time_zone='+00:00'");
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT" + (writing ? "" : ", READ ONLY"));
    let result;
    if (command === "to-sqlite") {
      const layout = decodeLayout(readFileSync(values.layout, "utf8"), values.church);
      result = await exportSqlite(path, db, schemas, values.church, layout);
    } else if (writing) {
      result = await restoreMysql(path, db, schemas, values.church, scratchSuffix);
    } else {
      result = await checkFile(path, db, schemas, values.church);
    }
    await db.commit();
    console.log("Verified " + result.rows + " rows across " + result.tables + " tables for " + values.church);
  } catch (error) {
    await db.rollback().catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

export { checkFile, checkMysqlLayout, checkSqlite, databaseConfig, exportSqlite };
export {
  columnsFor,
  ident,
  insertMysqlRows,
  label,
  mysqlRows,
  mysqlTable,
  readSqlite,
  sqliteRows,
  verifyTable,
} from "./transfer-core.mjs";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await run();
  } catch (error) {
    // MySQL errors can embed SQL and row data.
    console.error(
      error.sqlState ? "MySQL transfer failed (" + error.code + ", " + error.sqlState + ")" : error.message,
    );
    process.exitCode = 1;
  }
}
