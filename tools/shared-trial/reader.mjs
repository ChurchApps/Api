// Long locale-sensitive directory scans must not hold the writer or stall login.
// This worker never receives user-supplied SQL. The database is opened read-only.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { registerLanguage, adaptDirectorySql, withLanguage } from "./language.mjs";
import assert from "node:assert/strict";

export function attachVerseText(db, file, mode) {
  const uri = pathToFileURL(file);
  uri.searchParams.set("mode", mode);
  db.prepare("ATTACH DATABASE ? AS verses").run(uri.href);
}

if (!isMainThread && workerData?.directoryReader) {
  const db = new DatabaseSync(workerData.file, { readOnly: true });
  if (workerData.verses) attachVerseText(db, workerData.verses, "ro");
  registerLanguage(db);
  db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=2000");
  parentPort.on("message", ({ id, sql, params, locale }) => {
    try {
      assert(/^select /i.test(sql));
      const result = withLanguage(locale, () => {
        const query = adaptDirectorySql(sql, params);
        assert(query.sql.includes("shared_directory_like("));
        const statement = db.prepare(query.sql);
        return {
          rows: query.finish(statement.all(...query.params)),
          fields: statement.columns().map(({ name, type }) => ({ name, type })),
        };
      });
      parentPort.postMessage({ id, result });
    } catch {
      parentPort.postMessage({ id, error: true });
    }
  });
}
export function directoryReader(file, verses) {
  const pending = new Map();
  let serial = 0,
    closed = false;
  const workers = Array.from(
    { length: 2 },
    () =>
      new Worker(new URL(import.meta.url), {
        workerData: { directoryReader: true, file, verses },
        execArgv: [],
        env: {},
      }),
  );
  function stop() {
    closed = true;
    for (const { reject } of pending.values()) reject(Error("Search reader stopped"));
    pending.clear();
  }
  for (const worker of workers) {
    worker.on("error", stop);
    worker.on("exit", stop);
    worker.on("message", ({ id, error, result }) => {
      const task = pending.get(id);
      pending.delete(id);
      if (error) task?.reject(Error("Directory search failed"));
      else task?.resolve(result);
    });
  }
  return {
    async query(sql, params, locale) {
      if (closed || pending.size >= workers.length * 8)
        throw Object.assign(Error("Directory search busy"), { statusCode: 503 });
      return new Promise((resolve, reject) => {
        const id = ++serial;
        // Keep at most eight outstanding scans per independent SQLite reader.
        const depth = workers.map(() => 0);
        for (const task of pending.values()) depth[task.index]++;
        const index = depth.indexOf(Math.min(...depth));
        workers[index].postMessage({ id, sql, params, locale });
        pending.set(id, { index, resolve, reject });
      });
    },
    async close() {
      stop();
      await Promise.all(workers.map((worker) => worker.terminate()));
    },
  };
}
