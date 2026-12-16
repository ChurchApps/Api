# Shared SQLite directory trial

Run the manual **Shared SQLite demo trial** workflow on main. Select `snapshot_only` for the copy, rollback, search and in-process API checks without EC2 or Gateway resources. The isolated trial still reads the legacy MySQL source. That source stopped tracking demo changes when the [live demo switched to SQLite](demo-results.md). Production also uses SQLite for the directory and church files. Use the [production runbook](../../deploy/prod-directory/README.md) for live checks and recovery. For current demo checks, use the [live directory workflow](../../deploy/demo-directory/README.md).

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

## Production demand and growth checks

Before the production switch, **Measure shared directory demand** read aggregate production counts from MySQL. Use the production runbook for current data. The temporary VPC reader checks normalized identities and compares the non-archived routing namespace to site owners. It returns counts only. The job reads eight days of per-minute web and church worker Lambda metrics. Counts of invocations are not SQL query counts. The window includes the recent tenant rollout.

Use `node tools/shared-trial/growth.mjs 14459 30648 197` on a disk-backed checkout for the December 15 trial. The arguments are church count, user count and concurrent clients. The script measures 10%, 100% and 200% of the input population at 1, 8, 197 and 394 concurrent directory calls. Each 2,000-operation run includes 50% assignment probes, 10% each of email, membership, subdomain and ID lookups, and 10% access log inserts. Each user has a link. The final row count must match acknowledged inserts. A separate search test uses the reader pool. Input is synthetic. No network connection or production configuration is required.

The [read-only inventory](https://github.com/ChurchApps/Api/actions/runs/49704197601) found 30,648 accounts and 14,459 churches. Among 13,964 non-archived churches, 208 shared 93 exact subdomains. Two groups had more than one church with a user link accessed in the preceding 180 days. All 18 invalid subdomain values were on archived records. Five stored email addresses failed validation and none of these accounts had a recent lastLogin. No normalized email duplicates or overlapping site owners were reported. A unique subdomain index cannot be installed on that population. Avoid renaming churches or selecting an arbitrary owner. Before activation, verify the current public destination by ID for every duplicate, resolve ambiguous owners, and check affected accounts and archive restores.

Peak web traffic was 3,632 invocations per minute and peak concurrency was 197. The church relay peaked at 11,347 invocations per minute and 866 concurrent invocations. The measurements do not establish the production mix of directory and tenant SQL operations.

| Local mixed workload | Current rows | Twice the rows |
|---|---:|---:|
| 197 concurrent calls, p95 before placement index | 335 ms | 360 ms |
| 197 concurrent calls, p95 with placement index | 368 ms | 337 ms |
| 394 concurrent calls, p95 with placement index | 566 ms | 779 ms |
| One caller, placement p95 with index | 0.13 ms | 0.13 ms |

The two sweeps verified 48,000 mixed operations including 4,800 writes. At twice the rows a burst of 16 church searches finished within 3.4 s locally. Full scans increased with data size. The directory has 16 outstanding search slots, and a slow search can exceed the bridge's seven-second timeout. These short local tests exclude remote calls, backup activity and multi-statement transaction contention. The measurement with the placement index preceded the additional role lookup index in the same unpublished migration.

## Paired browser tests

In an isolated network with a fresh synthetic localhost demo seed, set ENVIRONMENT=dev and the eight module connection strings, including reporting and Commons. Run `node --env-file=.env --import tsx tools/shared-trial/fixture-server.mjs 4511` before any tests mutate MySQL. Run the same client build against each backend on separate loopback ports. Restart from a fresh seed for independent runs. The fixture imports through read-only connections, clears database configuration, serves disposable files and deletes them on exit. Use a clean environment without email or cloud credentials. The fixture skips external integrations and websocket startup. Run `node --env-file=.env --import tsx --test tools/shared-trial/login-mysql.test.mjs` to exercise all login ceilings and timestamp persistence on connection-private MySQL tables.
