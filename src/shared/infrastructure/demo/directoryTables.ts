import { sql } from "kysely";

// Both hosted stages use the original physical names. Keep those identifiers
// stable for older backups, worker versions and migrations. These names are
// fixed constants, never user or environment input.
export const directoryNames = Object.freeze({
  assignments: "demoChurchStorage",
  routes: "demoOwnedRoutes",
  publicOwners: "demoPublicOwners",
  settings: "demoStorageSettings"
});

export const directoryTables = {
  get assignments() { return sql.raw(directoryNames.assignments); },
  get routes() { return sql.raw(directoryNames.routes); },
  get publicOwners() { return sql.raw(directoryNames.publicOwners); },
  get settings() { return sql.raw(directoryNames.settings); }
} as const;
