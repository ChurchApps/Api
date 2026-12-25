import type { MysqlWriteResult } from "./types.js";

export function hasAffectedRows(result: MysqlWriteResult) {
  return result?.numAffectedRows > 0n || result?.affectedRows > 0;
}
