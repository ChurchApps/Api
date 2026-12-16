See [hosted SQLite operations](../sqlite/README.md) for current instructions. The mixed-storage pilot below is historical.

# Mixed church storage on demo

This pilot runs only in the demo API Lambdas in us-east-2. The separate
`api-demo-church-store` stack holds a private EC2 worker and a 16 GiB encrypted gp3
data disk. The web Lambda keeps authentication and the HTTP API. It invokes an
IAM-only Lambda in the storage VPC to execute individual parameterized queries.
Clients keep their URLs and tokens.

## Ownership

The assignment and the admission policy have different jobs. A missing
assignment means the church uses MySQL. Changing admissions affects future
registrations only. Production Lambda names cannot enable either SQLite mode.

| Storage | Authoritative church records |
| --- | --- |
| MySQL | All church tables on the existing MySQL service |
| `sqlite` | Original pilot with 125 local tables. MySQL still owns grants, sites, domains, keys, paired screens and webhooks |
| `sqlite2` | 134 local tables, including roles, role members, role and member permissions, domains, sites, API key hashes, webhooks and deliveries. Both paired screens and mobile devices use the local devices table |

MySQL owns identity, login and OAuth state, church directory and user links,
access and error telemetry, infrastructure, shared catalogs, anonymous device
enrollment and routing indexes. A role locator is only a login hint. The API
checks the SQLite grant on each lookup. A stale hint cannot grant access.
Public indexes contain identifiers for forms, plan types, files and conversations.
Other indexes contain normalized host names, subdomains, API key prefixes, device
identifiers and pairing codes. Keep the routing backup private. An interrupted
reservation can leave an unused route. A failed device transfer can leave a
non-authoritative copy after the route changes. Inspect both records before cleanup.

The SQLite file still depends on the identity directory, encryption keys, shared
catalogs and uploaded objects. LessonsApp uses both this API and a separate
LessonsApi database. That database has church-specific schedules, year plans,
weeks and classroom data alongside publisher content. It needs its own ownership
review and backup. The six-module transfer does not export it or copy S3 objects.

Registration creates the file and, for v2, commits its initial grants before
publishing the church and assignment together in MySQL. An interrupted attempt
can leave an unpublished file and unused role locators. Schema additions alone
never switch ownership. Never relabel a v1 file as v2 because its newly added
tables start empty. Never point an older API at an active v2 assignment.

Authenticated controller actions use the verified church scope. Selection and
registration open explicit scopes for the target church. Public queries and jobs
without a scope can route through a bound churchId equality or insert. The worker
checks the file manifest and enforces churchId on each tenant table. Calls to an
unavailable store fail without replaying writes. Cross-church reports, joins between
global and tenant tables, jobs that discover records by unscoped scans, and MySQL-only
SQL still require validation. Some paths now explicitly split shared and church
queries, including forms, member permissions and the song library. New user
discovery currently checks each active SQLite church for an unambiguous email
match. Measure this cost before increasing the pilot size.
Each remote query adds a Lambda invocation. This is a demo pilot.

## Operation

1. Run **Provision demo church store** from main. It creates the stack and the
   assignment and public form and signage routing tables if absent. Subsequent runs check readiness and do not
   upgrade the instance. The instance starts without a public IP or instance credentials. Rollout adds a write-only backup role.
2. The normal Deploy Demo workflow deploys the API. **Verify mixed demo churches**
   runs on demand. It uses the public demo fixture account and checks the original
   church, registers a synthetic church, checks data in both engines, and archives
   that test church. It does not send a test email or execute a payment.
3. The existing scheduled demo refresh truncates the directory, assignment
   and public routing tables, then seeds MySQL fixtures directly. A reset removes access to newly
   registered demo churches. Their SQLite files remain on disk. Monitor space
   and review orphaned files before removing them.
4. Keep the assignment table and the disk together. Never remove the table,
   disable routing, or roll back to a MySQL-only deployment while active SQLite
   churches need their records. There is no automatic reverse migration.
   A worker outage affects SQLite churches. The disk is retained on stack deletion
   and the stack has termination protection. Neither provides replication or backups.
   A replacement worker must mount the existing volume in its availability zone.
   The first-boot artifact URL expires and cannot be reused for a replacement.

The independent, disposable Demo SQLite round trip workflow in `deploy/sqlite-demo`
uses a different stack and has no access to these files.

## Local rehearsal

Use Node 24, a local MySQL server and a disposable development checkout. Point
**every** database setting in its .env at dedicated loopback schemas named
`<module>_sqvaltest`, including Commons. Check that no shell overrides point
elsewhere. Run `yarn reset-demo` only in that checkout. It drops databases.
Use different ports if another API or browser suite is running.

```sh
export STORE_DIR="$(mktemp -d)"
export STORE_BACKUPS="$STORE_DIR/backups"
export STORE_LAYOUT="$STORE_DIR/layout.json"
export STORE_CONTROL="$STORE_DIR/restore.sock"
node --env-file=.env --import tsx tools/church-store/prepare-local.ts sqvaltest
node --env-file=.env --import tsx --import ./tools/church-store/local-worker.ts src/index.ts
```

The first command with Node exports Grace Community Church as v2, verifies all
church rows, indexes its public resources and role locators and removes its tenant rows from scratch
MySQL in one transaction. Run the B1Admin and B1Checkin Playwright suites
against this development API. Use separate freshly seeded fixtures for each
suite and the MySQL comparison. Local tests include JSON serialization and
storage routing. They omit Lambda invocation latency.

Run the following with the API on the specified loopback port. The app check
needs the demo account, creates a disposable registration and exercises screen
pairing, a scoped API key and an inactive webhook. It covers the API requests
of B1Admin, B1App, B1Transfer, B1Checkin, LessonsApp, FreePlay, FreePlayAdmin
and WorshipCommons. It does not run all of their browser or native interfaces.

```sh
node tools/church-store/apps.mjs http://127.0.0.1:8084
node --import tsx tools/church-store/audit-repos.ts
node --env-file=.env --import tsx tools/church-store/live-drill.mjs --loopback sqvaltest
```

The local drill uses a separate worker, private HTTP server, local snapshots and
random test identities. Its six connection strings must all use the supplied
scratch suffix. The repository check compares a static inventory of mixed,
unscoped, multi-church and dynamic queries against reviewed-queries.txt.
Review each change with `--list` before updating that inventory. The scan
cannot verify dynamic SQL semantics, authorization or runtime ordering.

After stopping the development API, use the same checkout and environment to
check the reverse path. These commands replace the fixture's scratch MySQL
tenant rows and leave its SQLite assignment intact for a report comparison.

```sh
node --env-file=.env tools/church-store/transfer.mjs to-mysql --church CHU00000001 --sqlite "$STORE_DIR/CHU00000001.sqlite" --scratch-suffix sqvaltest
node --env-file=.env tools/church-store/transfer.mjs verify --church CHU00000001 --sqlite "$STORE_DIR/CHU00000001.sqlite"
node --env-file=.env --import tsx --import ./tools/church-store/local-worker.ts tools/church-store/compare-reports.ts
```

For a separate export, generate a layout with
`node --env-file=.env --import tsx tools/church-store/layout.ts --out /private/layout.json`.
Use `transfer.mjs to-sqlite --layout /private/layout.json --church ID --sqlite FILE`
with the same Node environment. All six schemas must share one MySQL server
and credential for a consistent read-only transaction. The transfer compares
typed row values, including duplicate rows. MySQL DATE keeps calendar days
and TIME values with no seconds gain zero seconds. Column or index drift,
misplaced tenant IDs and precision loss fail verification. Large tables must
fit in memory. Only loopback scratch destinations are enabled for import.
A live reversal would need a write pause, a verified copy, a coordinated
registry change and reconciliation of global records. Do not flip the flag.

Run these independently from the repository root. The integration tests
create and remove random loopback schemas and require a migrated membership DB.
Use a fresh shell without worker environment variables for the tests.

```sh
node --test deploy/church-store/test.cjs
node --env-file=.env --import tsx --test tools/church-store/{transfer.test.mjs,form-routing.test.ts}
node deploy/church-store/rehearse.cjs /private/layout.json
node tools/church-store/load.mjs --churches 48 --operations 500 --concurrency 8
```

The load driver starts its own loopback worker. It measures synthetic visit
and session transactions across churches, then a burst against one file.
It checks tenant isolation and restarts the process after both phases.

## Worker upgrades and recovery

See the [v3 index rollout and benchmark](INDEXES.md) for staged promotion, backup verification and pause procedures.

New worker builds read STORE_LAYOUT once at startup. Package a fresh layout
from the migrated source schema and restart on each release. On first open,
the worker verifies the manifest, saves the previous file and applies supported
additions transactionally. Removing or changing columns or indexes and changes
that need data conversion require an explicit migration. Provisioning rejects
a layout that is inconsistent with the configured target.

### Dormant files and skipped releases

Starting with schema version 2, application tables use the original module
and table name separated by an underscore, such as `membership_people` and
`attendance_services`. The two file-wide tables are `manifest` and
`schema_migrations`. Queries sent to the worker still use logical table names
within their module. Version 2 is the worker baseline. The recovery tools
can verify a version 1 snapshot and export its data to MySQL. Use the
archived release 74e9f52d on an isolated copy if a version 1 snapshot must
be converted directly to the current file format.

The file carries both the actual schema and the numbered conversion history.
Inspect a **copy** with SQLite in read-only mode.

```sql
PRAGMA application_id;
PRAGMA user_version;
SELECT version, name, appliedAt FROM schema_migrations ORDER BY version;
SELECT church, json_array_length(layout) AS tenantTables FROM manifest;
```

The application ID is 0x42315351 (B1SQ). On marked files, user_version is
the latest numbered migration in lifecycle.cjs. The history records the UTC
time each baseline or conversion was recorded. A new file or current MySQL
import starts at the current baseline. Earlier unmarked files used a local
counter. Even a large counter on an unmarked file cannot skip a conversion.

On first access after startup or during restore, the worker checks the
migration sequence and the stored manifest. It runs all missing numbered
steps in order, then compares the resulting layout with STORE_LAYOUT to
add safe columns, tables and indexes. An additive change updates the manifest
without inventing another numbered conversion. Neither the file date nor
the appliedAt timestamp controls this decision. Future versions, unknown
objects during verification and inconsistent histories stop the upgrade.
The application query interface denies access to the history and manifest.

Append a named, consecutive entry to schemaMigrations in lifecycle.cjs for
a backfill, rename or other change requiring an explicit conversion. Keep
published entries unchanged. Implement a synchronous up({ db, church, layout })
using the provided transaction. Return the revised layout after any DDL.
Include any intermediate columns the step requires, even if the latest layout
has them. Never run transaction control, network calls or untrusted SQL from
the file. Test both fresh imports and a jump from each supported old layout.
The MySQL migration runner does not translate data transformations for SQLite.

The worker snapshots before upgrading, including the S3 upload when its
backup writer is configured. Data, schema, history and version commit together.
A failed restore leaves the previous file in place. Upgrade readers, backup
tools and recovery workers together. Older software may reject the history
table. To downgrade, recover the pre-upgrade snapshot and reconcile later
writes before routing traffic. A manual demo backup audit restores each
stored snapshot, including inactive and unassigned files, to a temporary directory and checks it against the target
layout without changing the remote file.

One worker owns the directory. The worker snapshots committed data including
WAL changes at startup and checks for changes every 15 minutes. It keeps three periodic
snapshots per church by default. STORE_BACKUP_INTERVAL_MS and STORE_BACKUP_KEEP
control these settings. Pre-upgrade and pre-restore copies require separate
retention review. The default backup directory is on the same volume. Keep a
separate protected copy off the host before relying on this for disk failure.
Protect v2 snapshots as sensitive data. They include key hashes, paired screen
secrets, webhook signing secrets and potentially encrypted connector settings.
Restore directory records, identity credentials and uploaded objects separately.

The maintenance socket requires a private directory owned by the worker.
Run as that user with the service environment. Choose a filename from the
church's own backup directory. The worker refuses a busy church, saves the
current state, verifies the replacement and briefly pauses only that church.

```sh
node deploy/church-store/control.cjs restore CHURCH_ID BACKUP_FILENAME
```

For recovery with the worker stopped use
`node deploy/church-store/lifecycle.cjs restore CHURCH_ID /absolute/backup.sqlite`.
Check access, a known record and the directory assignment after restoring.
For an older file, fence writes and rebuild routes before reopening. Use
`indexResources` and `indexOwnedRoutes` with a verified, offline snapshot inside
the same MySQL transaction. Check name collisions against MySQL and confirm
role locators resolve to existing user IDs. The active public backfill command
only adds public resource IDs. It cannot repair credential or device routes.

## Demo checks

**Validate SQLite on a demo snapshot** runs on main with staging credentials.
It reads the original MySQL fixture, restores to a disposable MySQL service
and drops those schemas. It also runs the candidate worker on a private EC2
instance with a read-only encrypted demo snapshot. Two synthetic fixtures
exercise first-open upgrades and restore. Synthetic load uses a separate
directory. The job removes the temporary instance, volumes and staging objects.
Only summary metrics leave that instance. The workflow also indexes form and plan type IDs
for active SQLite churches, checks live mixed routing through the public demo
API and archives its newly created test church.

Deploy Demo updates the API and ensures the registry tables exist. Neither
the deployment nor the snapshot exercise updates an already running worker.
The new worker features require a separate worker rollout. An operator can
reindex a specific assigned church on the demo runner with
`node deploy/church-store/registry.mjs --backfill CHURCH_ID`.

## Roll out the demo worker

Run **Roll out demo worker and confirm S3 backups** from main. It provisions
the private, encrypted, unversioned demo recovery bucket. The existing versioned
bucket retains operational snapshots and routing exports for 30 days. The
demo worker profile grants only uploads to the two backup buckets. The installer prepares
an encrypted clone of the OS disk. It stops demo SQLite briefly, snapshots
the retained data volume and swaps only the OS disk. If the new worker fails
its boot checks the cleanup step reinstalls the original boot disk. Keep the
old disk and data snapshot until recovery has been verified. Record their IDs
and review retention after each rollout. A failed API smoke test after a
successful boot needs operator review. Do not restore an older data disk over
newer writes.

New registrations and MySQL imports use 2,048-byte SQLite pages.
Existing databases and restored snapshots retain their page size.

Scheduled backup objects contain gzip data under the original IAM-scoped
`.sqlite` keys. The suggested download filename ends in `.sqlite.gz`.
Verify S3's SHA-256 against the compressed bytes before decompressing, then
pass the extracted SQLite file to the restore command. The audit performs
both checks automatically. Local snapshots and the separately versioned
transfer and rollback files remain ordinary SQLite.

The worker checks for committed changes at startup and every 15 minutes. Each
church gets a verified current copy at `demo/churches/<id>.sqlite` and a weekly
copy at `demo/weekly/<id>.sqlite`. The first sweep seeds both copies, then the
current copy tracks changes and the weekly copy advances on its own schedule.
Unchanged files can keep their existing S3 timestamps. Monitor for missing
off-host copies and disk pressure. Back up the directory, shared routes, and
uploads separately.

## Live migration drill

After rollout, dispatch **Move a demo fixture to SQLite and back via S3**.
The workflow accepts no target ID. It creates a random synthetic MySQL
church with attendance, membership, role grants, a form permission, site,
domain, expired key and inactive webhook. It verifies real login and access,
exports every table, imports the fixture and checks the S3 snapshot before
deleting the original tenant rows and publishing the assignment and indexes
in one MySQL transaction. It also tests a late committed MySQL edit against
the initial snapshot. Each source row is compared again under a current read
lock immediately before deletion. Both forward and reverse transfers drop a
second database connection just before commit, verify all original rows
and routes from an independent connection, and retry. The fixture changes service time, revokes edit access and
changes a member permission. A new login must see those changes. The worker
then freezes this fixture. The drill restores the verified second snapshot,
including audit records, and removes the indexes and assignment in a single
transaction. It checks the same permissions through the API after rollback,
disables the synthetic login and archives the church.

After rollback a write must be rejected. A durable freeze marker keeps the
retired fixture paused across worker and host restarts. The workflow then
launches a separate private EC2 instance without an IAM role. It uses a
short-lived URL for just the verified synthetic S3 object, checks the SHA-256,
restores to a fresh encrypted disk, compares every row, tests the new
permissions and service time, and verifies another write after a worker
restart. The replacement never serves live traffic. It is terminated on exit.

This verifies a single controlled writer. Real active churches need fencing across
all request handlers and background jobs, draining in-flight work, and
public route reconciliation. Do not adapt this drill by substituting a live ID.


## Pause new registrations on SQLite

Use **Select storage for new demo churches**, selecting `mysql` to pause
SQLite admissions. Set `sqlite` for the original pilot. To start v2, deploy
the guarded API, roll out the worker with the expanded layout, run the live
drill, then choose `sqlite2` and run **Verify mixed demo churches**. Run the
backup audit after the next 15-minute scan. If the check fails, switch admissions
back to `mysql` and keep the v2-capable API and worker serving active files. All choices keep existing
assignments and public routing intact. The registration transaction checks
the setting again before publishing the directory entry, owner roles, and
assignment. A concurrent policy change fails registration and requires a
retry. A failed attempt can leave an unreferenced file. Never disable routing
to pause admissions.

**Audit demo SQLite backups and preserve routing** exports a consistent
snapshot of the assignment and public owner tables to the versioned demo
bucket. For active churches it verifies the checksums and SQLite integrity of
both fixed-key recovery copies. It allows 90 minutes for a new assignment to
receive its first backups and checks presence and integrity for idle tenants
regardless of object age. A manual audit also performs isolated schema restores
of both copies. Keep separate recovery for the MySQL directory, accounts,
legacy grants and uploaded objects.

Demo timers run tenant-scoped work against MySQL once and against active
SQLite assignments with at most three churches at a time. The shared queue
and administration jobs stay global. The per-church sweep still needs
realistic timeout and throughput measurements before use at scale. Failed
account-link lookups are logged and must be retried after service recovery.

## Security boundary and recovery scope

The initial empty-stack bridge can only check health. Run the worker rollout
before routing any church. It generates new TLS identities on each deployment.
The worker trusts the client certificate installed on the encrypted boot disk.
The bridge uses its Lambda environment for the client key and both public
certificates. Limit Lambda configuration readers, code writers and invokers to
trusted operators. Treat the ability to invoke this internal SQL function as
access to all tenant files. The demo API still uses a shared invocation role.
The bridge code and environment are updated alongside the boot disk outside
CloudFormation. Restore both as a pair. Never update the live stack in place
from the bootstrap template. The rollout retains the previous pair on its
private runner only for automatic rollback during the job.

The hourly audit checks certificate validity, encrypted disks, no public IP,
S3 privacy settings and readback. Rotate certificates with a new worker
release before the 30-day warning. The validity period is one year. A repeat
rollout of the same release skips installation. A failed audit needs immediate
operator review. Set retention for release EBS snapshots separately from
the 30-day operational S3 policy. Neither delete nor rewind a live volume for a test.
The drill verifies tenant SQL only. Rebuilding the global directory, user
identities, shared catalog and uploaded media requires separate backups.
