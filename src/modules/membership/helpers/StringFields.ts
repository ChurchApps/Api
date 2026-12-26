/** True when any named field is present but not text. Lookups by secret must only ever compare strings. */
export function hasNonStringField(body: unknown, fields: string[]): boolean {
  const values = (body || {}) as Record<string, unknown>;
  return fields.some((field) => values[field] != null && typeof values[field] !== "string");
}
