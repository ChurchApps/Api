import { AsyncLocalStorage } from "node:async_hooks";
import type { Kysely } from "kysely";
import type { AttendanceDatabase } from "./DatabaseTypes.js";

type Scope = { db: Kysely<AttendanceDatabase>; engine: "sqlite" | "mysql" };
const scope = new AsyncLocalStorage<Scope>();

export function withAttendanceDb<T>(config: Scope, work: () => Promise<T>) {
  return scope.run(config, work);
}

export function isSqlite() {
  return scope.getStore()?.engine === "sqlite";
}

export function currentAttendanceDb() {
  return scope.getStore()?.db;
}
