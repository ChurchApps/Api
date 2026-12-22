# SQLite church storage

All API environments use SQLite for the shared directory and individual churches. Each new church receives an assignment to its own database file. Missing or unsupported assignments stop access. The shared directory stores lookup keys for public routes. A role lookup is a discovery hint, and the API checks the actual grant in the church database.

Run `yarn test:sqlite` with Node 24 for a disposable local registration, login and client contract check. Use `node --test deploy/church-store/*test.cjs` to check the worker, schema changes and recovery. See [SQLite operations](../sqlite/README.md) for hosted procedures and [index rollout](INDEXES.md) for deployment gates.

## Worker upgrades and recovery

See the [v3 index rollout and benchmark](INDEXES.md) for staged promotion, backup verification and pause procedures.

New worker builds read STORE_LAYOUT once at startup. Package a fresh layout
from the versioned SQLite definitions and restart on each release. On first open,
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
can verify a version 1 snapshot. Use the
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
time each baseline or conversion was recorded. A new file starts at the current baseline. Earlier unmarked files used a local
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

New registrations use 2,048-byte SQLite pages.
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
Before replacing the weekly copy, the worker moves it to
`demo/biweekly/<id>.sqlite` with a copy inside S3. That two-week copy is absent
until a church's first weekly rotation and is then 7 to 14 days old. If the move
fails, the weekly copy stays in place and the next sweep tries again. All three
objects restore the same way.
Unchanged files can keep their existing S3 timestamps. Monitor for missing
off-host copies and disk pressure. Back up the directory, shared routes, and
uploads separately.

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
