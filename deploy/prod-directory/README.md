# Production shared SQLite

Use [Production shared directory](../../.github/workflows/prod-directory.yml) on main for operations. A merge by itself cannot change which database production uses. The public API, church storage workers and client URLs keep their existing addresses. The shared worker runs separately in the production storage VPC. An outage on this one worker can interrupt sign-in and church routing.

[Production switched to SQLite](https://github.com/ChurchApps/Api/actions/runs/49721940175) on December 15, 2026 (Central time). At the switch, the directory held 14,463 church assignments and 30,657 accounts. The former MySQL source is stale. Do not run a legacy MySQL registration, migration or rollback workflow against this directory.

## Routine checks

* Run `status` for handler settings, disk space, worker health background scan sizes and recent job outcomes. The job counts cover 30 minutes of completed activity. A handler can finish while a job inside it fails. Check all nine API functions. Each should use the SQLite directory, have zero MySQL connection strings and have its normal concurrency settings.
* Run `verify` for signed directory lookups and the encryption, checksums and timestamps of all four S3 objects. Run `restore` for a full download to disposable storage, SHA-256 comparison, SQLite integrity checks, church assignment validation and a rolled back write. Identical latest and weekly copies share the same restore test.
* Run `metrics` for aggregate Lambda invocations, errors, throttles, maximum timer durations and API Gateway 5xx counts. CloudWatch data arrives late. A missing minute does not establish zero errors. Check a complete interval after any maintenance window.
* The private, unversioned production bucket holds `production/shared.sqlite`, `production/verses.sqlite` and their `production/weekly/` counterparts. The worker checks for changes every 15 minutes. Each file has its own change counter. The worker also saves on startup and refreshes the weekly copy every seven days. An unchanged file can have an older timestamp. Use the per-object times to verify a changed file reached S3.
* Keep stack termination protection enabled. The worker uses a retained, encrypted 32 GiB volume and mutual TLS. Rotate both certificates before their one-year expiry. Keep the production JWT signing secret and the relay's derived signing key in sync. Never include database exports, signing material or signed URLs in logs, repositories or issues.

## Schema changes and deployment

Production stores the directory in `shared.sqlite` and attaches `verses.sqlite` for Bible verse text. A transaction can read both files and may write to just one. Church files remain separate. Directory upgrades use [schema.mjs](../../tools/shared-trial/schema.mjs) and the SQLite schema version. Review directory changes separately from church file migrations.

The API deployer reads the live backend before rendering the template. It rejects a release targeting a different backend. The normal deployment skips MySQL migrations on SQLite. Updating API code does not update the private worker. The `refresh` workflow is limited to an unpromoted rehearsal worker. Schedule a separate worker rollout for changes to its code or schema.

## One-time transition from MySQL

These operations require a live MySQL directory. Do not repeat them against a stale source.

1. Use `inventory` for source sizes, handler counts and assignment checks. Use `rehearse` to copy the shared tables except verse text to temporary storage. This checks digest, identity, assignment and routing invariants. Concurrent writes can cause later comparisons to differ. The final transfer rejects any difference.
2. Run `stage` once for a new private worker. Provisioning incurs AWS charges. It exports Bible text and the remaining directory separately. The worker waits up to 24 hours for final promotion. Short-lived bootstrap objects expire. Run `status`, `probe` and `restore` before promotion. The probe checks signed lookups at three concurrency levels and a rolled back assignment lease.
3. Deploy the compatible API while still using MySQL. Use `plan` to preview the nine environment changes. References to unchanged function and timer ARNs are verified separately. The preview change set is discarded.
4. Run `activate` only during an authorized outage. It repeats the staged probe and restore, tests a fresh verse export on disposable storage and validates the release and proposed changes. Scheduled handlers drain first. Web, socket, authorizer and feedback traffic pauses later. Existing Lambda reservations must be absent before entry.
5. With all API writers paused the workflow exports both verse text and shared data again. It compares the verse file against an ordered read from MySQL. It verifies the reverse transfer in dry-run mode against the source, without modifying MySQL. The worker consumes the final seed once. The workflow checks counts and both backup generations before changing the handler environments. A failure before executing the change set reopens MySQL. Once the update starts, the job waits for a consistent backend before resuming. If a runner is forcibly terminated, inspect the actual stack and each function before clearing any reservations. Do not resume with mixed settings.
6. Repeat routine checks and verify live public lookups and tenant reads. Preserve the recovery metadata. If the final seed was consumed but the handlers returned to MySQL, establish a new rehearsal from current data before another attempt.

## Recovery

MySQL is stale as soon as SQLite accepts writes. Prefer recovery from the retained volume. If the volume is lost, restore a verified generation of both files and reconcile it with church storage. S3 recovery can miss commits since the last upload.

A return to MySQL after writes requires a separate, supervised reverse transfer. Freeze all API and external writers. Preserve consistent copies of both authoritative SQLite files and their checksums. Use the original schema credentials privately. The generation in `recovery/active` identifies the baseline for the shared directory. The verse file uses `recovery/verses.json`. Keep these digests as long as MySQL is available for recovery.

Use [reverseShared](../../tools/shared-trial/reverse.mjs) on each file with its matching baseline, `perSchema: true` and the module connection map. Dry runs are the default. DML requires explicit `dryRun: false`. Check trigger and foreign key visibility and validate every schema before changing handler configuration. Each schema has its own transaction. If a connection fails during commit, keep writers paused and retry with the same frozen files. Each schema must match either the baseline or the complete restored state. Investigate any other result. There is no automatic rollback after SQLite accepts production writes.
