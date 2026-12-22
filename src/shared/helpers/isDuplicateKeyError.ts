// MySQL duplicate-key (errno 1062 / ER_DUP_ENTRY) surfaced through mysql2/kysely.
export function isDuplicateKeyError(err: unknown): boolean {
  const e = err as { errno?: number; code?: string; message?: string } | null | undefined;
  return e?.errno === 1062
    || e?.code === "ER_DUP_ENTRY"
    || /duplicate entry/i.test(e?.message || "");
}
