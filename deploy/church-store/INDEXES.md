# Church schema v3

Every church table has a binary equality check on its required churchId column. A non-unique index on that column alone cannot narrow a search. Version 3 removes those 43 physical indexes and adds four lookup indexes for active people by name, messages by conversation and time, plans by type and date, and service times by plan. The checked-in 134-table baseline goes from 233 explicit indexes to 194. Unique constraints, tenant checks, ownership routing, columns, and the original logical layout remain intact. Keep published directory and church manifests unchanged. The versioned physical index map is used by provisioning, migration, verification, and additive layout changes.

On first active access the worker verifies the existing SQLite schema and history, makes a verified local pre-upgrade snapshot, and confirms the off-host copy when configured. Only a byte-identical rolling upload receipt can substitute for a new operational upload during a pure v2 index conversion. Changes to the data, missing receipts, stale checksums or additional schema changes require a fresh upload. The worker updates indexes and the migration receipt together, with selective SQLite planner maintenance after the DDL. It verifies the result before committing. Freed pages can be reused. An existing file may retain its size. Avoid running VACUUM across the fleet.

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
3. Run **SQLite operations** on Prod with **index-canary**. This installs a reader supporting both versions on the registration worker, after checking pinned prior files, exercising v2 migration and new creation in scratch space, and waiting for a quiet interval. The synthetic canary provisions an IDX16-prefixed file, exercises an S3 archive, a public read and reactivation, without adding a directory assignment. Existing churches remain at v2 in this phase. The two dedicated production workers are independent releases and keep their installed schema.
4. After verification run **index-enable**. It rechecks the canary before promotion, requires identical deployed binaries, and checks free space for two additional copies of live data plus 4 GiB. It restarts the worker during a quiet interval. Existing v2 files upgrade lazily. Public reads of archived churches remain read-only. Restoration to active storage applies pending migrations. Monitor the first requests to large churches, job durations, rolling backup receipts and disk usage. The first use may require an additional S3 upload.
5. Use **index-pause** on the same worker revision to stop new v3 conversions. A paused worker keeps already upgraded files readable and creates ordinary files at v2. To resume, repeat the canary first. Never roll a v3 file back to a v2-only worker. Restoring pre-upgrade files to recover an older release requires reconciliation of later writes.

A self-hosted worker without a backup stage defaults to all. Hosted workers without an explicit phase default to pause. The deployment operations are separate from archive enable and pause.
