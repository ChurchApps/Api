# Church schema v3

Every church table has a binary equality check on its required churchId column. A non-unique index on that column alone cannot narrow a search. Version 3 removes those 43 physical indexes and adds four lookup indexes for active people by name, messages by conversation and time, plans by type and date, and service times by plan. The checked-in 134-table baseline goes from 233 explicit indexes to 194. Unique constraints, tenant checks, ownership routing, columns, and the original logical layout remain intact. Keep published directory and church manifests unchanged. The versioned physical index map is used by provisioning, migration, verification, and additive layout changes.

A successful direct church query queues missing optional indexes in the background. This includes public requests to active churches. Timers, cross-church scans, health checks, backups and public views of cold archives cannot queue them. Explicit restore and reactivation also schedule a check of the restored file. The server selects the migration version and verifies each physical schema.

Explicit index maintenance takes a verified local pre-upgrade snapshot and confirms the off-host copy when configured. A byte-identical rolling upload receipt can substitute for a new operational upload during a pure v2 index conversion. The transaction updates indexes and migration history together and verifies the result before commit. Freed pages can be reused. An existing file may retain its size. Avoid running VACUUM across the fleet.

## Measurements

Run `node tools/church-store/index-audit.mjs` under Node 24. It tests fresh v2, fresh v3 and upgraded databases at 0, 25, 1,000 and 10,000 rows per workload table. It compares result hashes and prints query plans. Six representative directory lookups already used indexes, including email, public church and site domains, user memberships, roles and church placement. The shared directory schema stays unchanged.

One local run at 10,000 rows in each of four tables measured 50 warm queries per case.

| Query | v2 p95, µs | v3 p95, µs |
| --- | ---: | ---: |
| First 25 active people by name | 958 | 67 |
| Latest 25 messages in one conversation | 495 | 31 |
| Latest 25 plans of a given type | 648 | 54 |
| Times for one plan | 340 | 6 |

The empty database shrank by 84 KiB with 2 KiB pages. Populating just these four indexed tables cost 72 ms on v2 and 91 ms on v3. The synthetic 40,000-row database grew from 5.79 MB to 6.83 MB. The local upgrade took 139 ms including the local snapshot. These timings exclude network, Lambda and S3 costs. They are workload examples. Review p95 endpoint timing, write latency, disk headroom and backup activity in each environment.

## Automatic rollout

Church owners and operators have no schema commands to run. Developers ship [versioned steps](MIGRATIONS.md) with the worker. On main, **Deploy Demo** compares the worker and directory sources to their last verified delivery. When needed, the demo installer exercises an older file, concurrent activity and restore on its disposable EC2 instance. The application deployment waits for the worker checks. **Deploy Prod** requires a successful demo push of the same commit for a storage change. It checks each dedicated worker, then runs a synthetic registration and archive cycle with shared background upgrades paused. The same binary must pass the capacity and idle checks before automatic maintenance starts.

Each deployment records a verified Git revision under the stage's existing application deployment prefix. A failed delivery leaves the prior receipt in place. A later release compares against the receipt, covering all skipped commits. API-only releases skip worker replacement. Plans and Lambda rollbacks do not change storage. Ship compatible changes across the old and new API versions, including old clients, timers and hooks. Use additive steps and backfills before removing an old name or enforcing a new type if both API versions need concurrent access.

Each worker keeps a queue keyed by church ID. It never enumerates the volume for index upgrades. Repeated requests coalesce. A worker restart discards pending work until the next access. Hosted workers normally wait for two minutes of inactivity and space attempts by 30 seconds. One background task at a time prepares a private upgrade, verifies a backup and checks the source generation before committing. Requests against other churches continue. A concurrent write invalidates the candidate. A pending transaction, backup, archive or restore defers optional maintenance. Required steps use the schema ledger and take priority when an old file becomes active. A cold archive can remain at its stored version until read or restored. Reading an archived public page must leave the stored digest and archive claim unchanged. Self-hosted installations use the same access policy with a two-second idle interval.

The hourly **Check church upgrades and scheduled jobs** workflow probes the three production workers over signed routes. It reports aggregate counts and fails on a persistent error. Counts reset at worker restart. The remaining count includes queued and in-progress churches. A pass counts a drained queue. Schema history inside the files is authoritative. **SQLite operations** can suspend the registration worker's optional maintenance with **index-pause** during an incident. Take a new signed canary through the same gates to resume. Required steps and both physical index layouts remain supported. Never replace a new database with a stale snapshot without reconciling later writes.

## Recovery after an idle timeout

If a canary cannot find a quiet interval, dispatch **SQLite operations** on Prod with **index-recover**. If the verified canary is running but **index-enable** times out, choose **index-enable-recover**. This repeats the signed canary test and checks identical worker binaries, the canary phase, disposable v2 reads, v3 creation and available disk. Both recovery operations recheck active SQLite locks and HTTPS connections before restarting. Existing church schema versions stay unchanged.

After 30 seconds with no idle interval, only the initial timeout may trigger a retry. The runner verifies the active signed registration relay and temporarily asks its worker to close HTTPS connections after responses. It waits up to 100 seconds for a quiet interval and restores the exact Lambda package on success or failure. An interrupted runner leaves the close directive in effect for at most 180 seconds. Only an exact, expired temporary package is eligible for automatic recovery on a later fallback. Check the restoration message and final signed canary result. If either fails, inspect the last completed phase, current worker phase and backup receipts before retrying. Never force a restart.

## Optional offline conversion of existing v2 churches

Leaving existing v2 files alone is supported. Only use `index-maintenance.cjs` during an approved offline window or on a disposable local rehearsal. Both modes take the same exclusive store lock as the worker and restore command. Stop the owner and all independent writers before using the command. Running it against a live store should fail at `store-lock`. Never remove the lock file.

Use Node 24 with this release’s lifecycle and backup modules under the worker’s OS account. Set `STORE_DIR` and `STORE_LAYOUT` to the actual absolute paths, and preserve `STORE_BACKUPS` if customized. Hosted runs require the worker’s own `STORE_BACKUP_STAGE`, `STORE_S3_BUCKET`, `STORE_ROLLING_BUCKET` and production-only `STORE_CANONICAL_CREATE=true`. Verify these against the installed service. For an isolated self-hosted store without cloud backup settings, insert `--local-only` immediately after the mode in each command.

```sh
node deploy/church-store/index-maintenance.cjs --check "$churchId"
node deploy/church-store/index-maintenance.cjs --apply "$churchId"
node deploy/church-store/index-maintenance.cjs --check "$churchId"
```

Specify one to eight distinct IDs. There is no automatic discovery. The tool checks integrity, church identity, migration history, physical indexes, layout compatibility and estimated free space for the entire selection before applying changes. Check mode can create SQLite lock and WAL sidecars. It leaves church contents unchanged. Frozen, cold, dedicated and pre-v2 churches cannot be upgraded here.

Apply mode works sequentially with one transaction per file. It skips current v3 files. Failure stops the batch and returns counts and the failing phase. Earlier commits remain valid. Recheck all selected files after any interruption or failure before resuming. Restart a compatible worker, check health and verify refreshed rolling backups. The command is never launched by the worker or by index phase changes.

## Dedicated workers

Both dedicated installations run automatic maintenance only for the configured tenant. Before and after a release the installer checks signed access, a rejected wrong-tenant request, a scoped read and the current and weekly receipts. Ironwood retains its original inode to preserve its import identity. The historical v1 pilot transfer and the one-time v3 conversion jobs are outside the current release process.

## Retention and capacity

The demo and production registration installers set `STORE_BACKUP_KEEP=1`. After a successful rolling backup the worker keeps the newest local periodic snapshot. It removes older periodic snapshots only if they match a confirmed current or weekly digest, or the current digest that a successful upload just replaced. A failed S3 confirmation leaves the local files intact. The S3 schedule remains one current object checked every 15 minutes for changes, one weekly object and the previous weekly object in the two-week slot. The two-week copy never makes additional local files eligible for removal. The two dedicated workers keep their own configuration.

If space is tight, run **SQLite operations** with **Prod** and **retention-audit**. Review the reported eligible MiB, errors and actual free capacity. Then **retention-prune** repeats the checks and removes eligible copies. These operations use the private worker channel, do not restart the worker, and report only aggregate counts. Both use a fresh inventory of the two S3 prefixes with SHA-256 checksums, paired upload receipts and a fresh hash of the newest local periodic snapshot. The inventory confirms object presence and checksum type. The receipts record the original upload confirmations. Neither operation downloads S3 objects.

The standalone cleanup only accepts old periodic copies whose bytes match a current or weekly receipt. It skips unpaired keys, expired weekly receipts, divergent copies, inactive files and dedicated workers. Pre-upgrade, pre-restore and legacy snapshots with individual receipts stay in place. Check the reported free space after pruning. If the threshold is still missed, leave the worker in canary until capacity increases.
