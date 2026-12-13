// Temporary VPC function. Only the exact single-use job input can reach MySQL.
const { createHash } = require("node:crypto");
const { createConnection } = require("mysql2/promise");
const { ca } = require("aws-ssl-profiles");
const { DatabaseUrlParser } = require("../../../src/shared/helpers/DatabaseUrlParser.ts");
const { modules: names, sharedTable } = require("../../../src/shared/infrastructure/demo/ChurchStore.ts");
const assert = require("node:assert/strict");

const signature = (indexes) => JSON.stringify(indexes.map((i) => JSON.stringify([i.unique, i.columns])).sort());
function compare(module, expected, columns, indexes) {
  const tables = new Map();
  for (const row of columns) {
    if (sharedTable(module, row.tbl, true)) continue;
    if (!tables.has(row.tbl)) tables.set(row.tbl, new Map());
    tables.get(row.tbl).set(row.name, row);
  }
  const errors = [];
  for (const table of expected) {
    const actual = tables.get(table.name);
    const label = module + "." + table.name;
    if (!actual) {
      errors.push(label + " missing");
      continue;
    }
    tables.delete(table.name);
    if (actual.size !== table.columns.length) errors.push(label + " column count");
    for (const c of table.columns) {
      const a = actual.get(c.name);
      if (!a) errors.push(label + "." + c.name + " missing");
      else if (
        a.kind !== c.kind ||
        !!a.pk !== !!c.pk ||
        !!a.required !== !!c.required ||
        (a.def ?? null) !== (c.def ?? null) ||
        a.engine !== "InnoDB" ||
        a.generatedValue
      )
        errors.push(
          [
            label + "." + c.name,
            "definition",
            a.kind !== c.kind ? c.kind + " to " + a.kind : "",
            !!a.pk !== !!c.pk ? "primary" : "",
            !!a.required !== !!c.required ? (a.required ? "required" : "nullable") : "",
            (a.def ?? null) !== (c.def ?? null) ? "default" : "",
            a.engine !== "InnoDB" ? "engine" : "",
            a.generatedValue ? "generated" : "",
          ]
            .filter(Boolean)
            .join(" "),
        );
    }
    const actualIndexes = indexes
      .filter((r) => r.tbl === table.name && r.cols)
      .map((r) => ({ unique: !!r.isUnique, columns: r.cols.split(",") }));
    if (signature(table.indexes) !== signature(actualIndexes))
      errors.push(
        label +
          " indexes " +
          table.indexes.length +
          " to " +
          actualIndexes.length +
          (signature(table.indexes.filter((i) => i.unique)) === signature(actualIndexes.filter((i) => i.unique))
            ? " nonunique"
            : " unique"),
      );
  }
  for (const [name, cols] of tables)
    errors.push(
      module +
        "." +
        name +
        " extra " +
        cols.size +
        " columns " +
        [...cols.values()].filter((c) => c.pk).length +
        " PK " +
        ([...cols.values()][0].engine || "view"),
    );
  return errors;
}

async function inspect(module, url, layout) {
  const { host, port, database, user, password } = DatabaseUrlParser.parseConnectionString(url);
  const db = await createConnection({
    host,
    port,
    database,
    user,
    password,
    connectTimeout: 5000,
    ssl: { ca, rejectUnauthorized: true, verifyIdentity: true },
    multipleStatements: false,
  });
  try {
    await db.query("START TRANSACTION READ ONLY");
    const [columns] = await db.query(`SELECT c.table_name AS tbl,c.column_name AS name,c.data_type AS kind,
      c.is_nullable='NO' AS required,c.column_key='PRI' AS pk,c.column_default AS def,
      c.character_maximum_length AS width,c.generation_expression AS generatedValue,t.engine AS engine
      FROM information_schema.columns c JOIN information_schema.tables t
        ON t.table_schema=c.table_schema AND t.table_name=c.table_name
      WHERE c.table_schema=database() AND EXISTS
        (SELECT 1 FROM information_schema.columns k WHERE k.table_schema=c.table_schema
          AND k.table_name=c.table_name AND k.column_name='churchId') ORDER BY c.table_name,c.ordinal_position`);
    const [indexes] = await db.query(`SELECT table_name AS tbl,1-non_unique AS isUnique,
      GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols FROM information_schema.statistics
      WHERE table_schema=database() AND index_name!='PRIMARY' GROUP BY table_name,index_name,non_unique`);
    const definitions = [...new Set(columns.map((c) => c.tbl))]
      .filter((t) => !sharedTable(module, t, true))
      .map((name) => ({
        module,
        name,
        columns: columns
          .filter((c) => c.tbl === name)
          .map(({ tbl, name, kind, pk, required, def, width }) => ({ tbl, name, kind, pk, required, def, width })),
        indexes: indexes
          .filter((i) => i.tbl === name && i.cols)
          .map((i) => ({ unique: Boolean(i.isUnique), columns: i.cols.split(",") })),
      }));
    return {
      definitions,
      differences: compare(
        module,
        layout.filter((t) => t.module === module),
        columns,
        indexes,
      ),
    };
  } finally {
    await db.end();
  }
}

exports.compare = compare;
exports.handler = async (event) => {
  let phase = "challenge";
  try {
    assert(typeof event === "string" && Date.now() < Number(process.env.EXPIRES));
    assert(createHash("sha256").update(event).digest("hex") === process.env.CHALLENGE);
    const { urls, layout } = JSON.parse(event);
    const differences = [],
      definitions = [];
    for (const name of names) {
      phase = name;
      const result = await inspect(name, urls[name], layout);
      differences.push(...result.differences);
      definitions.push(...result.definitions);
    }
    return { checked: layout.length, differences, definitions };
  } catch (err) {
    const codes = [
      "ETIMEDOUT",
      "ECONNREFUSED",
      "ENOTFOUND",
      "ER_CON_COUNT_ERROR",
      "ER_ACCESS_DENIED_ERROR",
      "HANDSHAKE_NO_SSL_SUPPORT",
      "HANDSHAKE_SSL_ERROR",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "ER_BAD_DB_ERROR",
    ];
    return { phase, code: codes.includes(err.code) ? err.code : "CHECK_FAILED" };
  }
};
