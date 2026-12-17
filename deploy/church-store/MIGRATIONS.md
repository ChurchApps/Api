# Shipping a church schema change

Add one entry to `schemaMigrations` in `lifecycle.cjs` for each required change. Use the next sequential integer and a unique permanent name. Keep existing entries and the original tenant layout unchanged. Every worker and recovery command must ship the same lifecycle module. Clients cannot supply SQL or migration callbacks to this mechanism.

The directory's `directoryLayouts` version 1 and the checked-in tenant projection are immutable inputs. Demo loads that row and projects it through `demoTenantLayout` before calling `provision`. The worker applies the same ordered layout functions to the incoming projection and to its configured baseline, compares them, and creates the approved final layout. Production registration uses the already-derived worker layout directly. Keep sending the original projection on demo. Sending a transformed layout would apply the transforms twice. The directory version is independent of the schema version in a church file.

## Writing a release

Use a pure `layout(tables)` function for table, column, type or index changes. It receives a private copy and must return a valid layout. Use synchronous `up(context)` for changes to existing files. The context provides `db`, `church`, `layout`, `next`, `physicalVersion` and `rebuildTable`. A data-only step can omit `layout`. New empty files use the final layout and record the history without replaying data conversions.

The following example assumes the synthetic schema in `required-migrations.test.cjs`. It renames a table and a column, updates a unique index, and converts a text counter to an integer. Invalid counts abort the upgrade. These names are test fixtures.

```js
{
  version: 4,
  name: "members_with_numeric_visits",
  layout(tables) {
    const t = tables.find(t => t.module === "membership" && t.name === "people");
    t.name = "members";
    t.columns.find(c => c.name === "name").name = "displayName";
    t.columns.find(c => c.name === "visits").kind = "int";
    for (const index of t.indexes) {
      index.columns = index.columns.map(name => name === "name" ? "displayName" : name);
    }
    return tables;
  },
  up({ db, layout, next, rebuildTable }) {
    const oldTable = layout.find(t => t.module === "membership" && t.name === "people");
    const newTable = next.find(t => t.module === "membership" && t.name === "members");
    const invalid = db.prepare(
      "SELECT 1 FROM membership_people WHERE CAST(CAST(visits AS INTEGER) AS TEXT) <> visits LIMIT 1"
    ).get();
    if (invalid) throw Error("Noncanonical visit count");
    rebuildTable(oldTable, newTable, {
      displayName: '"name"',
      visits: 'CAST("visits" AS INTEGER)'
    });
  }
}
```

Supply only reviewed SQL expressions. Never interpolate request data, values from the manifest or church content into expressions. The helper copies unchanged columns by name and kind, preserves `churchId`, checks row counts and recreates the tenant constraint and indexes. Define how to handle nulls, defaults, duplicates, invalid data, integer range and precision. Add assertions for the resulting values. Row counts alone cannot establish a correct conversion.

If a step changes DDL, make its final physical objects match the declared layout, including index names and constraints. Use the rebuild helper when changing existing table definitions. An `up` callback must leave transaction management to the lifecycle code and throw on any failure. Keep the work local and deterministic. A discarded background preparation can be attempted again.

## Shipping optional indexes

For a performance-only index change, append an entry like `{ version: 4, name: "people_lookup", indexes: true, up: upgradeIndexes }` at the next unused version. Add the corresponding physical index definitions to `physicalIndexes(table, version)` behind the same version check. Preserve the definitions for older versions. Check table and column existence because a later required step may rename them. Use a required release for unique constraints, logical layout changes or anything that the application depends on for correctness.

Fresh files get the released indexes. Each existing church keeps its verified physical indexes until a direct request queues it and the worker finds a quiet interval. A later required release can pass any number of pending index steps. The worker records each deferral and reconciles them in order against the current tables. Tests in `indexes.test.cjs` exercise an optional release followed by a required change. No operator command, full-volume upgrade scan or church action is needed.

## Opening a dormant church

The reader validates the application ID, `PRAGMA user_version`, migration names, manifest, tenant and physical schema. Each committed step has an `appliedAt` timestamp. Unknown newer versions, gaps, changed names and unexpected schema objects stop processing. Unmarked files have an arbitrary historical counter. Their complete physical schema must match a known shape. Recovery and background preparation can normalize historic names from the verified manifest before executing later required releases.

The worker applies missing required steps in order before serving the church. The data changes, manifest and ledger commit together after verification. A failed transaction leaves the previous live version intact. A restore upgrades a private copy and retains the input file. A public archived read only upgrades its disposable view. It preserves the archived object and its digest.

Version 3 changed optional physical indexes. A v2 church needing a later required release can defer the index rebuild. The v3 ledger position then records `2026-12-16_single_church_indexes_deferred`. The worker verifies the v2 indexes against that marker. When index maintenance succeeds, the actual v3 receipt and its timestamp replace the deferral without lowering the logical version or replaying later data changes. Ordinary v2 and v3 histories remain valid.

## Rehearsal and release

1. Run `node --test deploy/church-store/*test.cjs` on Node 24. Historical tests pin old fixtures. When adding the next real release, retain those fixtures and extend the release sequence and worker deployment probes to expect the new version.
2. Test fresh and restored files, all supported prior schemas, a second open, an interrupted transaction, a failed offsite confirmation and malformed history. Include renamed objects, Unicode data, unique values and type boundaries relevant to the change.
3. Deploy a reader compatible with both application versions before changing API queries. For a breaking rename, first ship compatible columns and code, then remove old names after every consumer is updated. A required schema release may make an older worker unable to read newly upgraded files.
4. Exercise demo registration, cold public reads, reactivation, real writes, backups and a restore on a disposable worker. Check latency, errors, storage and signed health before production. The optional index switch cannot reverse a required release.
5. On failure, retain the pre-upgrade snapshot and use a compatible worker to inspect the ledger and current writes. Rehearse recovery on a copy. Restoring an old snapshot over newer data requires reconciling intervening writes.
