# Shared SQLite trial

The manual **Shared SQLite demo trial** workflow runs against a disposable copy of demo data. It never changes the live API's database selection. The EC2 test uses a separate instance, synthetic records, and no instance role. The workflow removes the instance, its disk, and the temporary test bundle.

Run from the API root with Node 24 and the normal local connection strings. Use a disk-backed checkout. The performance comparison requires permission to create and drop its own randomly named database on localhost.

```sh
node --env-file=.env --import tsx tools/shared-trial/trial.mjs local
node --env-file=.env --import tsx tools/shared-trial/compare.mjs local
```

## What each test covers

* The importer opens a separate read-only, repeatable-read snapshot per source schema. It copies shared tables from the API's routing rules, schema history, Commons, and server-level role data. It compares row counts and SHA-256 digests before exercising a restored SQLite copy. Review any reported unclassified tables or unscoped rows before making a migration plan. A cross-schema cutover would need a coordinated write pause or a change log.
* The API trial removes the source connection settings before exercising repositories and HTTP handlers on loopback. It uses a temporary SQLite pool, the tenant layout captured during import, and the real tenant worker in process. It provisions two test churches, checks identity selection and isolation, and tests verification, MFA and OAuth races. A temporary empty people view supports a legacy left join after the test demonstrates the missing-table error. This assumes every church has a working tenant file. Existing demo tenant rows are outside the shared copy.
* The recovery test interrupts a synthetic writer after one commit, checks crash recovery, and backs up a live database while a second write is pending.
* The comparison seeds 15,000 synthetic directory records per configuration. Each run executes 16,000 individual operations including 3,600 writes. The read mix covers email, church membership and domain routing. Writes alternate between access logs and a shared counter. The test checks acknowledgements against committed data and both restored SQLite files. It fails on any rejected operation.
* The MySQL case uses four pooled connections. The sqlite case uses four independent workers against one WAL file. The writer case uses a dedicated writer and three readers against another identically seeded WAL file. Both use FULL synchronization. Latencies are milliseconds including queue time. The two SQLite configurations also run on disposable demo EC2. MySQL in the demo comparison runs on the CI runner. Compare engines on the same machine.

## Production decision

These tests exercise the database and selected API paths. They do not reproduce Lambda concurrency, network latency, an availability-zone outage or sustained production traffic. Before switching shared data, validate the full remote request path against the current service, preserve identifier and uniqueness behavior across collations, remove legacy directory joins, provide versioned shared schema upgrades, and rehearse failover and rollback including writes made after the switch. A shared database outage would affect every church's sign-in and routing.
