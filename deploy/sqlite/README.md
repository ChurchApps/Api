# Hosted SQLite operations

Production and demo each use a shared SQLite directory and separate church files. API Gateway and Lambda still handle HTTP. A private worker owns the files. There is no MySQL fallback for a missing church assignment. The old directory and transfer scripts are historical. Never use the old MySQL snapshot to roll back a release.

## Release and verify

Use the **SQLite operations** workflow on main. Choose the stage explicitly. Check **inventory** for non-SQLite assignments, archive counts, pending operations and job index coverage. The inventory checks for churches missing an assignment as well as assignments using an unexpected engine. Compare the latest nonzero RDS connection sample with the cutover time. CloudWatch can lag, and Lambda environment checks cannot detect a connection string fetched at runtime. An empty sample or a quiet week alone cannot rule out other clients.

The **role** operation provisions the stage's API execution role. The API deployment adopts it with the dedicated role option and retains it on subsequent releases. The workers have their own permissions. Use **Roll out demo worker and confirm S3 backups** for demo and **worker** for production. Both require the expected previous deployment. Verify demo before rolling out production.

Run **canary** to exercise a synthetic SQLite file, S3 readback, a public read and restoration without assigning a church or creating a login. **Enable** repeats the test, checks the API role, tries one eligible file, then sets a limit of two churches per half hour on demo or ten on production. **Pause** stops new evictions. It leaves restoration available and does not cancel a transfer already in progress.

## Cold storage

Only the untouched migration cohort is eligible. A church must be older than 180 days and have no recent recorded login or membership access. Missing activity dates, integrations, scheduled work, forms, sites and special workers have additional exclusions. New and subsequently modified churches stay online. Registration checks the chosen church only. No process searches other churches for matching accounts.

The directory records the claim before the worker takes a snapshot. The worker holds off writes, uploads to the stage rolling bucket under `production/archive/<churchId>.sqlite` or `demo/archive/<churchId>.sqlite`, downloads it and verifies its checksum, schema, integrity and identity before removing the local database. Current and weekly backup keys remain independent. Public reads use temporary read-only copies. An authenticated selection restores the file and clears the claim. A pending claim is retried using the same token.

If pending counts persist, pause new archives and check worker health, available disk and S3 access. Preserve the marker, claim and backup objects. A missing active file requires recovery from a current backup. Never replace it with an older archive. Roll back only to a release that supports cold reads and restoration while any files are archived.

## Compatibility

The physical directory names `demoChurchStorage`, `demoOwnedRoutes`, `demoPublicOwners` and `demoStorageSettings` occur in both stages. They are retained for compatibility with deployed workers, old backups and signed schema migrations. They do not indicate which environment is running.
