# Shared SQLite directory trial

Run the manual **Shared SQLite demo trial** workflow on main. Select `snapshot_only` for the copy, rollback, search and in-process API checks without EC2 or Gateway resources. The isolated trial still reads the legacy MySQL source. That source stopped tracking demo changes when the [live demo switched to SQLite](demo-results.md). Production retains its shared MySQL directory. For current demo checks, use the [live directory workflow](../../deploy/demo-directory/README.md).

## Reproduce with Node 24

From the API root, run the first two commands without AWS or database variables. The remaining commands require the regular localhost .env and permission to create and drop a randomly named disposable database. Use a disk-backed working directory for benchmarks.

```sh
node --import tsx --test tools/shared-trial/{schema,language,reader}.test.mjs
node --import tsx tools/shared-trial/offline.mjs offline
node --env-file=.env --import tsx --test tools/shared-trial/rollback.test.mjs
node --env-file=.env --import tsx tools/shared-trial/trial.mjs local
node --env-file=.env --import tsx tools/shared-trial/compare.mjs local
```

To repeat the mixed request workload, run `node --import tsx tools/shared-trial/offline.mjs worker` and `node tools/shared-trial/traffic.mjs http://127.0.0.1:8080` in separate terminals. Stop the synthetic worker afterwards.

## Directory and church files

* The importer opens a read-only snapshot per source schema. It copies the shared tables, Kysely migration history, Commons and server-level role data. It checks row counts and SHA-256 digests, then upgrades and restores a backup. Review unclassified tables and unscoped rows. A coordinated pause or a change log is required for a consistent live cutover across schemas.
* Fresh installations start with the checked-in schema and church layout. These files contain declarations only. The one-time local baseline exporter refuses to overwrite a published version. Add new steps to schema.mjs. Each version and its receipt commit together. Unknown versions, changed history, or identity collisions stop startup. The upgrader checks the Unicode, ICU and IDNA versions and rebuilds identity indexes under changed rules in one transaction. Bump the algorithm revision when changing identity functions.
* The API queues writes on one SQLite connection. Locale-sensitive directory searches outside transactions use two read-only workers, each with up to eight outstanding scans. Transactional searches stay on the owning connection. The reader test runs account lookups and inserts while a search scans 15,000 synthetic church names. Two synthetic church files exercise the real tenant worker. The local opt-in requires an explicit layout, rejects missing assignments and stays disabled in deployed Lambda processes. The trial covers directory creation, login, person selection, server and church permissions, MFA, OAuth, access logs, messaging, job history, content and Commons. Real demo church files stay outside the exercise.
* Email lookup is case insensitive and NFC normalized. Accents remain significant for identity. Domain keys use IDNA. Existing malformed rows are preserved for review, and invalid input cannot match them. Search and ordering use ICU with a locale selected from Accept-Language, falling back to English. Account and routing keys are independent of the request language. Tests cover the directory repositories. Public subdomain authoring and email delivery policies are unchanged.
* The recovery test kills a synthetic writer and checks committed data, concurrent reads and online backup. Rollback uses a private clone and a single disposable MySQL schema on loopback with the captured application DDL. It tests stale writers, a disconnected partial copy, retry, typed row digests, deletes and reopening writes. It excludes migration metadata. MySQL activation is cooperative. An incompatible collation aborts the rollback and leaves the trial clone fenced.

Run `node tools/shared-trial/search-pressure.mjs` with Node 24 to run 1, 4, 8 and 16 concurrent searches against a disposable 15,000-church directory while checking account reads and log writes. This measures the worker on the local machine and excludes network and Lambda overhead.

## Demo measurements

The database comparison uses 15,000 synthetic directory entries and 16,000 operations including 3,600 writes per configuration. MySQL has four connections. Separate SQLite WAL files use four competing writers or three readers and one writer with FULL synchronization. Compare only within the same machine. The test checks acknowledged writes in both restored SQLite files and flags every rejected operation.

The HTTP trial creates an IAM-authorized API Gateway, a Lambda relay and a private t3.medium with encrypted gp3 storage. No church data or instance role is supplied. Only fixed synthetic operations are allowed. The worker runs the API locally for login and lookup and the access log repository for writes. The driver checks anonymous rejection, sends a bounded 75% lookup, 20% write, 5% login mix, verifies the write counts and removes the temporary infrastructure. This topology runs the application on EC2 behind a thin Lambda. The current production Lambda executes application code itself.

The replacement drill waits for the original synthetic EC2 instance to terminate and its encrypted data disk to detach. It boots a fresh machine in the same availability zone, mounts the original disk, validates its SQLite schema, signs in as the previous test user, resolves the original tenant person, reconciles access log counts through the same endpoint and checks a new write. Recovery time includes instance provisioning and Lambda reconfiguration. This is a controlled replacement. There is no automatic outage detector or cross-zone replica.

[Earlier trial results](baseline.md)
