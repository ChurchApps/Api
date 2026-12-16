// The original demo events table allows NULL. Keep that distinction for
// existing files, restores and new churches without editing a migration receipt.
export function demoTenantLayout<T extends { module: string; name: string; columns: { name: string; kind: string; required: boolean }[] }>(baseline: T[]): T[] {
  const layout = structuredClone(baseline);
  const events = layout.find(t => t.module === "content" && t.name === "events");
  const registration = events?.columns.find(c => c.name === "registrationEnabled");
  if (registration?.kind !== "bit") throw Error("Unknown demo event registration schema");
  registration.required = false;
  return layout;
}
