# Shared SQLite directory

The directory and tenant baselines are versioned data. Keep the published v1 files unchanged. See the [worker documentation](../../deploy/church-store/README.md) for migrations and recovery.

## Local tests

Use Node 24 from the API root, without AWS or database variables.

```sh
node --import tsx --test tools/shared-trial/{schema,language,reader}.test.mjs
node --import tsx tools/shared-trial/offline.mjs offline
yarn test:sqlite
```

Use `node --import tsx tools/shared-trial/fixture-server.mjs 4511` for browser tests. Each process loads its own seed directly into an isolated SQLite directory.

Run `node tools/shared-trial/search-pressure.mjs` with Node 24 to run 1, 4, 8 and 16 concurrent searches against a disposable 15,000-church directory while checking account reads and log writes. This measures the worker on the local machine and excludes network and Lambda overhead.

## Demo measurements

The database comparison uses 15,000 synthetic directory entries and 16,000 operations including 3,600 writes per configuration. MySQL has four connections. Separate SQLite WAL files use four competing writers or three readers and one writer with FULL synchronization. Compare only within the same machine. The test checks acknowledged writes in both restored SQLite files and flags every rejected operation.

The HTTP trial creates an IAM-authorized API Gateway, a Lambda relay and a private t3.medium with encrypted gp3 storage. No church data or instance role is supplied. Only fixed synthetic operations are allowed. The worker runs the API locally for login and lookup and the access log repository for writes. The driver checks anonymous rejection, sends a bounded 75% lookup, 20% write, 5% login mix, verifies the write counts and removes the temporary infrastructure. This topology runs the application on EC2 behind a thin Lambda. The current production Lambda executes application code itself.

The replacement drill waits for the original synthetic EC2 instance to terminate and its encrypted data disk to detach. It boots a fresh machine in the same availability zone, mounts the original disk, validates its SQLite schema, signs in as the previous test user, resolves the original tenant person, reconciles access log counts through the same endpoint and checks a new write. Recovery time includes instance provisioning and Lambda reconfiguration. This is a controlled replacement. There is no automatic outage detector or cross-zone replica.

[Earlier trial results](baseline.md)

## Production demand and growth checks

Before the production switch, **Measure shared directory demand** read aggregate production counts from MySQL. Use the production runbook for current data. The temporary VPC reader checks normalized identities and compares the non-archived routing namespace to site owners. It returns counts only. The job reads eight days of per-minute web and church worker Lambda metrics. Counts of invocations are not SQL query counts. The window includes the recent tenant rollout.

Use `node tools/shared-trial/growth.mjs 14459 30648 197` on a disk-backed checkout for the December 15 trial. The arguments are church count, user count and concurrent clients. The script measures 10%, 100% and 200% of the input population at 1, 8, 197 and 394 concurrent directory calls. Each 2,000-operation run includes 50% assignment probes, 10% each of email, membership, subdomain and ID lookups, and 10% access log inserts. Each user has a link. The final row count must match acknowledged inserts. A separate search test uses the reader pool. Input is synthetic. No network connection or production configuration is required.

The [read-only inventory](https://github.com/ChurchApps/Api/actions/runs/49704197601) found 30,648 accounts and 14,459 churches. Among 13,964 non-archived churches, 208 shared 93 exact subdomains. Two groups had more than one church with a user link accessed in the preceding 180 days. All 18 invalid subdomain values were on archived records. Five stored email addresses failed validation and none of these accounts had a recent lastLogin. No normalized email duplicates or overlapping site owners were reported. A unique subdomain index cannot be installed on that population. Avoid renaming churches or selecting an arbitrary owner. Before activation, verify the current public destination by ID for every duplicate, resolve ambiguous owners, and check affected accounts and archive restores.

Peak web traffic was 3,632 invocations per minute and peak concurrency was 197. The church relay peaked at 11,347 invocations per minute and 866 concurrent invocations. The measurements do not establish the production mix of directory and tenant SQL operations.

| Local mixed workload | Current rows | Twice the rows |
|---|---:|---:|
| 197 concurrent calls, p95 before placement index | 335 ms | 360 ms |
| 197 concurrent calls, p95 with placement index | 368 ms | 337 ms |
| 394 concurrent calls, p95 with placement index | 566 ms | 779 ms |
| One caller, placement p95 with index | 0.13 ms | 0.13 ms |

The two sweeps verified 48,000 mixed operations including 4,800 writes. At twice the rows a burst of 16 church searches finished within 3.4 s locally. Full scans increased with data size. The directory has 16 outstanding search slots, and a slow search can exceed the bridge's seven-second timeout. These short local tests exclude remote calls, backup activity and multi-statement transaction contention. The measurement with the placement index preceded the additional role lookup index in the same unpublished migration.
