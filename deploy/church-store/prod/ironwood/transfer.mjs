import mysql from "mysql2/promise";
import sslProfiles from "aws-ssl-profiles";
import { DatabaseUrlParser } from "../../../../src/shared/helpers/DatabaseUrlParser.ts";
import { modules, sharedTable } from "../../../../src/shared/infrastructure/demo/ChurchStore.ts";
import {
  canonicalRows,
  churchFilter,
  createTransfer,
  ident,
  insertMysqlRows,
  label,
  mysqlRows,
  mysqlSelectColumns,
  mysqlTable,
  readSqlite,
  requireCondition,
  sqliteRows,
  verifyTable,
} from "../../../../tools/church-store/transfer-core.mjs";
import projection from "../projection.cjs";

export const church = "Hchi650pfrH";
const { checkMysqlLayout, checkSnapshotLayout, validateLayout, verifySnapshotFile, writeSnapshotFile } = createTransfer({
  modules,
  sharedTable,
  parseConnectionString: DatabaseUrlParser.parseConnectionString,
});

function checkLayout(layout) {
  validateLayout(layout);
  for (const table of layout) {
    requireCondition(
      table.columns.some((column) => column.name === "id" && column.pk && ["char", "varchar"].includes(column.kind)),
      "Ironwood needs a text primary key named id in " + label(table),
    );
  }
}

function selectMysqlTables(db, schemas, retainedNotes) {
  return async (definitions, layout) => {
    const { notes, tables } = projection.projectIronwood(definitions, layout);
    if (schemas.has("doing")) {
      const rows = notes
        ? (await db.execute("SELECT 1 FROM " + mysqlTable(notes, schemas) + " WHERE " + churchFilter + " LIMIT 2", [church, church]))[0]
        : [];
      requireCondition(rows.length === retainedNotes, "Unexpected Ironwood doing.notes count");
    }
    return tables;
  };
}

function sameRows(table, left, right) {
  if (left.length !== right.length) return false;
  const expected = canonicalRows(left, table);
  return canonicalRows(right, table).every((row, index) => row === expected[index]);
}

function readSnapshot(path, layout) {
  const db = readSqlite(path);
  try {
    checkSnapshotLayout(db, church, layout);
    return layout.map((table) => sqliteRows(db, table, church));
  } finally {
    db.close();
  }
}

function connectionGroups(urls) {
  const groups = new Map();
  const databases = new Set();
  for (const module of modules) {
    requireCondition(typeof urls?.[module] === "string", "Missing Ironwood MySQL URL for " + module);
    const { host, port, user, password, database } = DatabaseUrlParser.parseConnectionString(urls[module]);
    ident(database);
    const destination = JSON.stringify([host, port, database]);
    requireCondition(!databases.has(destination), "Ironwood needs a separate MySQL database for each module");
    databases.add(destination);
    const key = JSON.stringify([host, port, user, password]);
    if (!groups.has(key)) groups.set(key, { endpoint: { host, port, user, password, database }, schemas: new Map() });
    groups.get(key).schemas.set(module, database);
  }
  return [...groups.values()];
}

async function readSource(context, layout) {
  const rows = [];
  for (const table of layout) rows.push(await context.readRows(table));
  return rows;
}

function verifySnapshot(layout, fromMysql, snapshot) {
  for (const [i, table] of layout.entries()) verifyTable(table, fromMysql[i], snapshot[i]);
}

function planRecovery(context, layout, source, previous, desired) {
  const pending = new Set();
  for (const { schemas } of context.groups) {
    const indexes = layout.flatMap((table, i) => schemas.has(table.module) ? [i] : []);
    if (indexes.every((i) => sameRows(layout[i], source[i], desired[i]))) continue;
    for (const i of indexes) {
      verifyTable(layout[i], source[i], previous[i]);
      pending.add(i);
    }
  }
  return pending;
}

function counts(layout, snapshot) {
  return { rows: snapshot.reduce((total, rows) => total + rows.length, 0), tables: layout.length };
}

async function deleteRows(db, schemas, table, rows) {
  const tableName = mysqlTable(table, schemas);
  const idIndex = table.columns.findIndex((column) => column.pk);
  for (let start = 0; start < rows.length; start += 50) {
    const batch = rows.slice(start, start + 50);
    const ids = batch.map((row) => row[idIndex]);
    const placeholders = ids.map(() => "?").join(", ");
    const condition =
      "id IN (" + placeholders + ") AND CAST(id AS BINARY) IN (" + placeholders + ") AND " + churchFilter;
    const args = [...ids, ...ids, church, church];
    // Lock by primary key in a READ COMMITTED transaction. This keeps a
    // tenant-wide scan from taking range or row locks on neighboring churches.
    const [locked] = await db.execute({
      sql: "SELECT " + mysqlSelectColumns(table) + " FROM " + tableName + " FORCE INDEX (PRIMARY) WHERE " + condition + " FOR UPDATE",
      rowsAsArray: true,
    }, args);
    verifyTable(table, batch, locked);
    const [deleted] = await db.execute(
      "DELETE target FROM " + tableName + " AS target FORCE INDEX (PRIMARY) WHERE " + condition,
      args,
    );
    requireCondition(deleted.affectedRows === batch.length, "Ironwood deletion count differed in " + label(table));
  }
}

function planChanges(table, previous, next) {
  const idIndex = table.columns.findIndex((column) => column.pk);
  const remaining = new Map(next.map((row) => [row[idIndex], row]));
  const remove = [];
  const add = [];
  let updated = 0;
  for (const row of previous) {
    const id = row[idIndex];
    const desired = remaining.get(id);
    remaining.delete(id);
    if (desired && sameRows(table, [row], [desired])) continue;
    remove.push(row);
    if (desired) {
      add.push(desired);
      updated++;
    }
  }
  add.push(...remaining.values());
  return { remove, add, updated };
}

// The connection factory is injectable for the disposable loopback tests.
export function createIronwoodTransfer(connect = mysql.createConnection) {
  async function transaction(urls, layout, retainedNotes, writing, action) {
    checkLayout(layout);
    requireCondition(retainedNotes === 0 || retainedNotes === 1, "Invalid retained Ironwood notes count");
    const groups = connectionGroups(urls);
    const groupByModule = new Map();
    try {
      // Wait for every connection attempt so that a failed group cannot leave
      // another group's transaction open while it finishes connecting.
      const opened = await Promise.allSettled(groups.map(async (group) => {
        const db = await connect({
          ...group.endpoint,
          charset: "utf8mb4",
          timezone: "Z",
          dateStrings: true,
          jsonStrings: true,
          supportBigNumbers: true,
          bigNumberStrings: true,
          connectTimeout: 5000,
          multipleStatements: false,
          ssl: { ca: sslProfiles.ca, rejectUnauthorized: true, verifyIdentity: true },
        });
        group.db = db;
        for (const module of group.schemas.keys()) groupByModule.set(module, group);
        await db.query("SET time_zone='+00:00'");
        if (writing) await db.query("SET SESSION innodb_lock_wait_timeout=5");
        await db.query("SET TRANSACTION ISOLATION LEVEL " + (writing ? "READ COMMITTED" : "REPEATABLE READ"));
        await db.query(writing ? "START TRANSACTION" : "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
      }));
      const rejected = opened.find((entry) => entry.status === "rejected");
      if (rejected) throw rejected.reason;
      const membership = groupByModule.get("membership");
      const context = {
        groups,
        membershipDb: membership.db,
        groupFor: (table) => groupByModule.get(table.module),
        async checkLayout(expected) {
          for (const { db, schemas } of groups) {
            const tables = expected.filter((table) => schemas.has(table.module));
            await checkMysqlLayout(db, schemas, tables, writing, selectMysqlTables(db, schemas, retainedNotes));
          }
        },
        readRows(table) {
          const { db, schemas } = groupByModule.get(table.module);
          return mysqlRows(db, schemas, table, church);
        },
      };
      const result = await action(context);
      // Other groups can be resumed from the exact baseline or intended state.
      // Publish membership placement only after the other commits succeed.
      for (const group of groups) {
        if (group !== membership) await group.db.commit();
      }
      await membership.db.commit();
      return result;
    } catch (error) {
      await Promise.all(groups.map(({ db }) => db?.rollback().catch(() => {})));
      if (error.sqlState || /^(E[A-Z]+|ERR_TLS[A-Z_]+)$/.test(error.code || "")) {
        const code = /^(ER_[A-Z0-9_]+|E[A-Z]+|ERR_TLS[A-Z_]+)$/.test(error.code || "") ? error.code : "CHECK_FAILED";
        throw Object.assign(new Error("Ironwood MySQL transfer failed (" + code + ")"), { code });
      }
      throw error;
    } finally {
      await Promise.all(groups.map(({ db }) => db?.end().catch(() => db.destroy())));
    }
  }

  async function publishPlacement(publish, db) {
    // The membership connection is already in the transaction across all six
    // schemas. The callback should use only transactional DML on this connection.
    try {
      await publish(db);
    } catch (error) {
      if (error.sqlState) throw error;
      throw new Error("Ironwood placement publication failed");
    }
  }

  async function changePlacement(direction, { urls, path, layout, publish, retainedNotes }) {
    requireCondition(typeof publish === "function", "Ironwood needs an atomic placement update");
    return transaction(urls, layout, retainedNotes, true, async (context) => {
      const snapshot = readSnapshot(path, layout);
      const empty = layout.map(() => []);
      const retire = direction === "retire";
      const [previous, desired] = retire ? [snapshot, empty] : [empty, snapshot];
      await context.checkLayout(layout);
      const source = await readSource(context, layout);
      const pending = planRecovery(context, layout, source, previous, desired);
      for (const i of pending) {
        const table = layout[i];
        const { db, schemas } = context.groupFor(table);
        if (retire) await deleteRows(db, schemas, table, snapshot[i]);
        else await insertMysqlRows(db, schemas, table, snapshot[i]);
      }
      verifySnapshot(layout, await readSource(context, layout), desired);
      await publishPlacement(publish, context.membershipDb);
      return counts(layout, snapshot);
    });
  }

  return {
    exportIronwood({ urls, path, layout, retainedNotes = 0 }) {
      return transaction(urls, layout, retainedNotes, false, (context) => writeSnapshotFile(path, church, layout, context));
    },

    verifyIronwood({ urls, path, layout, retainedNotes = 0 }) {
      return transaction(urls, layout, retainedNotes, false, (context) => verifySnapshotFile(path, church, layout, context));
    },

    // All write operations require the caller to keep Ironwood quiescent until
    // the active file and routing agree. MySQL rows in other churches stay live.
    retireIronwood({ urls, baselinePath, layout, publish, retainedNotes = 0 }) {
      return changePlacement("retire", { urls, path: baselinePath, layout, publish, retainedNotes });
    },

    restoreIronwood({ urls, currentPath, layout, publish, retainedNotes = 0 }) {
      return changePlacement("restore", { urls, path: currentPath, layout, publish, retainedNotes });
    },

    reconcileIronwood({ urls, baselinePath, currentPath, layout, retainedNotes = 0 }) {
      return transaction(urls, layout, retainedNotes, true, async (context) => {
        const baseline = readSnapshot(baselinePath, layout);
        const current = readSnapshot(currentPath, layout);
        await context.checkLayout(layout);
        const source = await readSource(context, layout);
        const pending = planRecovery(context, layout, source, baseline, current);
        const result = { ...counts(layout, current), inserted: 0, updated: 0, deleted: 0 };
        for (const i of pending) {
          const table = layout[i];
          const { db, schemas } = context.groupFor(table);
          const { remove, add, updated } = planChanges(table, baseline[i], current[i]);
          await deleteRows(db, schemas, table, remove);
          await insertMysqlRows(db, schemas, table, add);
          result.inserted += add.length - updated;
          result.updated += updated;
          result.deleted += remove.length - updated;
        }
        verifySnapshot(layout, await readSource(context, layout), current);
        return result;
      });
    },
  };
}

export const { exportIronwood, verifyIronwood, retireIronwood, restoreIronwood, reconcileIronwood } = createIronwoodTransfer();
