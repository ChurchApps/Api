# Production shared SQLite

The one-time **Production shared directory** workflow from the December 2026 move to SQLite has been removed. A merge by itself cannot change which database production uses. The public API, church storage workers and client URLs keep their existing addresses. The shared worker runs separately in the production storage VPC. An outage on this one worker can interrupt sign-in and church routing.

[Production switched to SQLite](https://github.com/ChurchApps/Api/actions/runs/49721940175) on December 15, 2026 (Central time). At the switch, the directory held 14,463 church assignments and 30,657 accounts. The former MySQL source is stale. Do not run a legacy MySQL registration, migration or rollback workflow against this directory.

## Routine checks

* The **Check church upgrades and scheduled jobs** workflow fails when a scheduled job is overdue, when a daily job's last run failed, or when a more frequent job keeps failing. It names the jobs; the error text is in `jobRuns`. [job_health.py](job_health.py) holds the limits.
* **Verify production SQLite backup coverage** checks the age and privacy of the backups. The weekly restore test in `deploy/restore-test` opens the shared directory and a sample of churches from them. For worker disk space, run **SQLite operations** with **Prod** and **retention-audit**, which covers the church worker.
* The private, unversioned production bucket holds `production/shared.sqlite`, `production/verses.sqlite` and their `production/weekly/` counterparts. The worker checks for changes every 15 minutes. Each file has its own change counter. The worker also saves on startup and refreshes the weekly copy every seven days. Before each refresh it copies the old weekly object to `production/biweekly/`, so that slot is absent until the first rotation and then 7 to 14 days old. If the copy fails, the weekly object stays in place, the log reports `Two-week copy failed` and the next checkpoint retries. An unchanged file can have an older timestamp. Use the per-object times to verify a changed file reached S3.
* Keep stack termination protection enabled. The worker uses a retained, encrypted 32 GiB volume and mutual TLS. Rotate both certificates before their one-year expiry. Follow [the SQLite signing runbook](../sqlite/README.md#production-relay-signing) before rotating credentials. Never include database exports, signing material or signed URLs in logs, repositories or issues.

## Schema changes and deployment

Production stores the directory in `shared.sqlite` and attaches `verses.sqlite` for Bible verse text. A transaction can read both files and may write to just one. Church files remain separate. Directory upgrades use [schema.mjs](../../tools/shared-trial/schema.mjs) and the SQLite schema version. Review directory changes separately from church file migrations.

The API deployer reads the live backend before rendering the template. It rejects a release targeting a different backend. The [storage release workflow](../../.github/workflows/storage-release.yml) compares the directory package sources with the last verified release and deploys changed worker code before the API. Startup applies the versioned schema ledger. The operating system, Lessons service, church data and hosted Bible files stay separate.

## Recovery

MySQL is stale as soon as SQLite accepts writes. Prefer recovery from the retained volume. If the volume is lost, restore a verified generation of both files and reconcile it with church storage. S3 recovery can miss commits since the last upload.

The former MySQL transfer utilities survive in [the pre-cleanup revision](https://github.com/ChurchApps/Api/tree/d633372897c903cccf63d27b562cf00bfd0c6039/deploy/prod-directory). Restoring an old database would lose post-cutover writes.