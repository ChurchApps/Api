# Mixed church storage on demo

This pilot runs only in the demo API Lambdas in us-east-2. The separate
`api-demo-church-store` stack holds a private EC2 worker and a 16 GiB encrypted gp3
data disk. The web Lambda keeps authentication and the HTTP API. It invokes an
IAM-only Lambda in the storage VPC to execute individual parameterized queries.
Clients keep their URLs and tokens.

## Ownership

The MySQL membership directory is authoritative for churches, logins, role grants,
user-to-church links, domains and the storage registry. MySQL also handles shared
catalogs, anonymous screen registrations and service infrastructure. See `sharedTable` in ChurchStore.ts for the list.
By default, each newly registered demo church gets a file named with its server-generated ID. Creation
uses schema metadata from all six module databases and copies no church records.
The directory insert and the SQLite assignment commit together after provisioning.
Existing churches have no assignment and stay on MySQL. Re-registering or selecting
an existing church does not migrate it. Provisioning failure can leave an unreferenced
file, but cannot switch an existing church or register a MySQL replacement.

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

The first command with Node exports Grace Community Church, verifies all
church rows, indexes its form and plan type IDs and removes its tenant rows from scratch
MySQL in one transaction. Run the B1Admin and B1Checkin Playwright suites
against this development API. Use separate freshly seeded fixtures for each
suite and the MySQL comparison. Local tests include JSON serialization and
storage routing. They omit Lambda invocation latency.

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

New worker builds read STORE_LAYOUT once at startup. Package a fresh layout
from the migrated source schema and restart on each release. On first open,
the worker verifies the manifest, saves the previous file and applies supported
additions transactionally. Removing or changing columns or indexes and changes
that need data conversion require an explicit migration. Provisioning rejects
a layout that is inconsistent with the configured target.

One worker owns the directory. The worker snapshots committed data including
WAL changes at startup and checks for changes hourly. It keeps three periodic
snapshots per church by default. STORE_BACKUP_INTERVAL_MS and STORE_BACKUP_KEEP
control these settings. Pre-upgrade and pre-restore copies require separate
retention review. The default backup directory is on the same volume. Keep a
separate protected copy off the host before relying on this for disk failure.
A church file excludes credentials, directory records, shared permissions and
external uploads. Recover those dependencies separately.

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
Refreshing an older file can also require reconciling public form and signage routes.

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

Run **Roll out demo worker and confirm S3 backups** from main. It provisions a
dedicated versioned, encrypted S3 bucket with 30-day expiration and attaches a
conditional PutObject-only profile to the demo worker. The installer prepares
an encrypted clone of the OS disk. It stops demo SQLite briefly, snapshots
the retained data volume and swaps only the OS disk. If the new worker fails
its boot checks the cleanup step reinstalls the original boot disk. Keep the
old disk and data snapshot until recovery has been verified. Record their IDs
and review retention after each rollout. A failed API smoke test after a
successful boot needs operator review. Do not restore an older data disk over
newer writes.

The worker uploads verified standalone snapshots at startup and after changes
on hourly scans, and refreshes idle copies at least weekly when healthy.
A failed upload keeps the local copy for retry. Monitor for missing off-host
copies and disk pressure. Back up the directory, shared routes, and uploads
separately. The worker cannot list, read or delete objects in S3.

## Live migration drill

After rollout, dispatch **Move a demo fixture to SQLite and back via S3**.
The workflow accepts no target ID. It creates a random synthetic MySQL
church with a campus, service and scheduled time, exports and checks its
tenant tables, and loads the running worker. It reads the worker's backup
from S3 and compares it before moving the registry and clearing the three
original rows in one transaction. It then writes a change on SQLite, fences
this fixture, restores the second S3 snapshot to MySQL and removes the
assignment in one transaction. The public demo endpoint checks each state.
The synthetic church is archived at the end.

This verifies a single controlled writer. The in-process fence ends on a
worker restart. Real active churches still need durable write fencing across
all request handlers and background jobs, draining in-flight work, and
public route reconciliation. Do not adapt this drill by substituting a live ID.


## Pause new registrations on SQLite

Use **Select storage for new demo churches**, selecting `mysql` to pause
SQLite admissions. Set `sqlite` to resume. Both options keep existing
assignments and public routing intact. The registration transaction checks
the setting again before publishing the directory entry, owner roles, and
assignment. A concurrent policy change fails registration and requires a
retry. A failed attempt can leave an unreferenced file. Never disable routing
to pause admissions.

**Audit demo SQLite backups and preserve routing** exports a consistent
snapshot of the assignment and public owner tables to the private demo
bucket. It verifies checksums and opens the latest periodic snapshots for
active churches read-only. It allows 90 minutes for the first scheduled
backup and flags snapshots older than eight days, including idle tenants.
It cannot detect every missed hourly write. Keep separate MySQL recovery for
the directory, accounts and roles. Neither the routing snapshot nor SQLite
contains external uploads.

Demo timers run tenant-scoped work against MySQL once and against active
SQLite assignments with at most three churches at a time. The shared queue
and administration jobs stay global. The per-church sweep still needs
realistic timeout and throughput measurements before use at scale. Failed
account-link lookups are logged and must be retried after service recovery.
