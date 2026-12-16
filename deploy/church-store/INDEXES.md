# Church schema v3

Every church table has a binary equality check on its required churchId column. A non-unique index on that column alone cannot narrow a search. Version 3 removes those 43 physical indexes and adds four lookup indexes for active people by name, messages by conversation and time, plans by type and date, and service times by plan. The checked-in 134-table baseline goes from 233 explicit indexes to 194. Unique constraints, tenant checks, ownership routing, columns, and the original logical layout remain intact. Keep published directory and church manifests unchanged. The versioned physical index map is used by provisioning, migration, verification, and additive layout changes.

A validated v2 church stays on v2 through reads, writes, timers, periodic backups, archive reactivation and ordinary snapshot restores. The worker verifies both versions against their own physical schema. It still applies required layout changes and validates migration history. This exception covers only the index-only v2 to v3 step. No public request can select a migration version.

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

## Rollout

1. Run `node --test deploy/church-store/*test.cjs tools/shared-trial/{schema,language}.test.mjs`. Keep the tested worker binaries together with the recovery tools. Confirm production volume space with the capacity workflow.
2. Run **Roll out demo worker and confirm S3 backups** from main. The demo worker uses `STORE_INDEX_PHASE=all`. Check registration, schema v3 archive and recovery, privacy, backup health and normal demo reads. Legacy unprefixed v1 demo files retain their current names and behavior.
3. Run **SQLite operations** on Prod with **index-canary**. This installs a reader supporting both versions on the registration worker, after checking pinned prior files, exercising a v2 open and new creation in scratch space, and waiting for a quiet interval. The synthetic canary provisions an IDX16-prefixed file, exercises an S3 archive, a public read and reactivation, without adding a directory assignment. Existing churches remain at v2 in this phase. The two dedicated production workers are independent releases and keep their installed schema.
4. After verification run **index-enable** only with a release that preserves the v2 scratch file. This selects v3 for new registrations. No existing files are scheduled for conversion. Monitor request durations, job outcomes, backup receipts and available space.
5. Use **index-pause** to create ordinary new files at v2 again. All three phases can read and write both v2 and v3. Never roll a v3 file back to a v2-only worker. Restoring a pre-upgrade file requires reconciliation of later writes.

A self-hosted worker without a backup stage defaults to all. Hosted workers without an explicit phase default to pause. The deployment operations are separate from archive enable and pause.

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

## Dedicated worker release

The two single-church hosts use **Dedicated SQLite worker indexes** separately. Start with **pilot**, then **ironwood**. For each run **dedicated-audit**, then **dedicated-upgrade**. The first step checks the signed relay, wrong-tenant rejection, both rolling S3 keys and the encrypted retained disk. It rehearses migration on a private disposable copy and checks every logical table. The release repeats the checks, waits for idle TCP connections, stops only that worker, takes a confirmed S3 pre-upgrade snapshot, and applies the schema steps in one transaction. The upgrade verifies all rows inside the transaction and preserves the original file inode. Ironwood keeps its existing import identity. Each release also selects one verified local periodic copy.

The original pilot uses v1. Its rehearsal and migration fetch the exact SHA-256-pinned v2 prefix migration from commit `74e9f52d`. Only the pilot staging directory receives this historical module. The installed runtime and Ironwood have no rename code. A failed transaction can restart the prior binaries while the database still has the prior version. After a v3 commit keep the new reader installed. Check the signed relay and refreshed rolling backup if the post-release checks fail.

## Retention and capacity

The demo and production registration installers set `STORE_BACKUP_KEEP=1`. After a successful rolling backup the worker keeps the newest local periodic snapshot. It removes older periodic snapshots only if they match a confirmed current or weekly digest, or the current digest that a successful upload just replaced. A failed S3 confirmation leaves the local files intact. The S3 schedule remains one current object checked every 15 minutes for changes and one weekly object. The two dedicated workers keep their own configuration.

If space is tight, run **SQLite operations** with **Prod** and **retention-audit**. Review the reported eligible MiB, errors and actual free capacity. Then **retention-prune** repeats the checks and removes eligible copies. These operations use the private worker channel, do not restart the worker, and report only aggregate counts. Both use a fresh inventory of the two S3 prefixes with SHA-256 checksums, paired upload receipts and a fresh hash of the newest local periodic snapshot. The inventory confirms object presence and checksum type. The receipts record the original upload confirmations. Neither operation downloads S3 objects.

The standalone cleanup only accepts old periodic copies whose bytes match a current or weekly receipt. It skips unpaired keys, expired weekly receipts, divergent copies, inactive files and dedicated workers. Pre-upgrade, pre-restore and legacy snapshots with individual receipts stay in place. Check the reported free space after pruning. If the threshold is still missed, leave the worker in canary until capacity increases.
