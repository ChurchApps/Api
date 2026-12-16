# Production church storage

Production uses SQLite for both the [shared directory](../../prod-directory/README.md) and the individual church files. New churches use the registrations worker. Ironwood and the internal pilot retain their dedicated workers. A missing assignment blocks access.

The [operations guide](../../sqlite/README.md) covers worker status, access and relay signing. For deployment gates and index changes use the [index rollout guide](../INDEXES.md). Validate the compatibility checks and rehearsal on a private copy before modifying a dedicated worker.

## Worker maintenance

The registrations worker serves ordinary churches. Its capacity checks, service updates and retention checks live under `inactive/`. The pilot and Ironwood workers have separate access stacks, relay credentials and data volumes. Keep all three `relay.cjs` files with their corresponding `check.mjs` and `worker.sh`. The signing rotation packages these sources directly from the release.

Provisioning uses the checked-in SQLite tenant schema. The worker validates the manifest and schema history before serving an existing database. Its owner must stop writes before an offline restore. Keep the original data and related key material until the replacement passes verification.

## Scheduled SQLite backups

Use the Bucket output of `api-prod-church-rolling` in us-east-2.
Each SQLite church has two encrypted, unversioned S3 objects.

| Key | Contents |
| --- | --- |
| `production/churches/<churchId>.sqlite` | Latest committed snapshot, checked every 15 minutes and uploaded when changed |
| `production/weekly/<churchId>.sqlite` | A single recovery point replaced seven days after the previous successful weekly upload |

Both keys store gzip objects with a `.sqlite.gz` download filename. Verify
the S3 SHA-256 on the compressed bytes, then decompress before opening the
SQLite file. The local receipt tracks the original SQLite digest to avoid
uploading unchanged files. New registrations create 2,048-byte
pages. Restoring a backup preserves the source database's page size.

Both copies are seeded on the first sweep. Subsequent sweeps include committed
WAL data. The worker verifies the SHA-256 returned by S3 and persists independent
upload receipts in the church's local backup directory. Restarting a worker
does not reset the weekly schedule. An idle church may have an old current
object. Neither key expires while idle. Include both keys when intentionally
retiring a church under the data retention policy.

The worker can replace its two objects. Its role does not grant reads, lists
or deletes. These copies do not protect against compromise of the worker's
write credentials. Preserve protected recovery points separately for transfers.
The prior timestamped uploads in `api-prod-church-storage`, synthetic tests,
and operation-specific migration and rollback snapshots keep their 30-day
expiration. Do not disable versioning on that bucket.
